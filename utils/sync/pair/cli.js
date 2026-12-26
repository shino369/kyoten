import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { renderSVG, renderUnicodeCompact } from 'uqr';
import { writePrivate } from '../../kyoten/dscc.js';
import { syncDir, reserveDevice } from '../vault.js';
import { createController } from './controller.js';
import { clearCredential } from './owner.js';
import { approvalOrigin } from './passkey.js';
import { startListener } from './listener.js';
import { join } from './client.js';
import { joinByQR } from './qr.js';

/** @typedef {(line:string)=>void} Out */
/** @param {string} prompt @param {AbortSignal} signal */
async function ask(prompt, signal) {
  const io = createInterface({ input: process.stdin, output: process.stdout });
  const cancel = new AbortController();
  const interrupt = () => cancel.abort();
  io.once('SIGINT', interrupt);
  io.once('close', interrupt);
  try {
    return (
      await io.question(prompt, {
        signal: AbortSignal.any([signal, cancel.signal]),
      })
    ).trim();
  } finally {
    io.off('close', interrupt);
    io.close();
  }
}

/** @param {string} rootDir
 * @param {{origin:string,port?:number,setup?:boolean,terminal?:boolean,out:Out,confirm?:(label:string,signal:AbortSignal)=>Promise<boolean>}} options */
export async function startOwner(
  rootDir,
  { origin, port, setup = false, terminal = process.stdout.isTTY, out, confirm }
) {
  origin = approvalOrigin(origin);
  const url = new URL(origin);
  const local = url.protocol === 'http:';
  const bind = port ?? (local ? Number(url.port) : 8734);
  if (
    !Number.isInteger(bind) ||
    bind < 1024 ||
    bind > 65535 ||
    (local && bind !== Number(url.port))
  )
    throw new Error('Expected a matching loopback port from 1024 to 65535.');
  const stopped = new AbortController();
  const { call, setupCode } = createController(rootDir, {
    origin,
    setup,
    confirm: async (label, deadline) => {
      const signal = AbortSignal.any([deadline, stopped.signal]);
      if (confirm) return (await confirm(label, signal)) && !signal.aborted;
      try {
        out(
          'Check your own phone. Its credential ID must end in ' + label + '.'
        );
        return (
          (await ask(
            'Type YES to register this passkey on the owner PC: ',
            signal
          )) === 'YES'
        );
      } catch (error) {
        // Readline receives Ctrl+C itself while a question is active.
        if (!signal.aborted) await close();
        throw error;
      }
    },
  });
  const server = await startListener({
    origin,
    port: bind,
    async call(route, body) {
      const response = await call(route, body);
      if (route === 'finish') out('Passkey registered.');
      return response;
    },
    html: fs.readFileSync(new URL('./phone.html', import.meta.url), 'utf8'),
    scanner: fs.readFileSync(new URL(import.meta.resolve('jsqr')), 'utf8'),
  });
  out('Approval page ' + origin + '   (listener 127.0.0.1:' + bind + ')');
  if (setupCode) {
    out(
      terminal
        ? 'Scan with your phone camera within five minutes. Keep this QR and code private.'
        : 'Enter this code on your own phone within five minutes. Do not share or log it.'
    );
    out('Setup code ' + setupCode);
    if (terminal) {
      out(
        renderUnicodeCompact(origin + '/#setup=' + setupCode, {
          border: 4,
          ecc: 'M',
        })
      );
    }
  }
  async function close() {
    stopped.abort();
    await server.close();
  }
  const cancelPrompt = () => stopped.abort();
  void server.ended.then(cancelPrompt, cancelPrompt);
  return { ...server, close };
}

/** @param {ReturnType<typeof import('./proof.js').summary>} info @param {Out} out */
function describe(info, out) {
  out('Vault ' + info.vault + '   Device ' + info.deviceId + '   ' + info.name);
  out('Both-key fingerprint ' + info.fingerprint);
  out(
    'Mode ' +
      info.mode +
      '   ' +
      (info.withCurrent
        ? 'Current shared notes and settings, plus future changes'
        : 'Future changes only')
  );
}

/** @param {string[]} args @param {{rootDir:string,out:Out,signal?:AbortSignal}} deps @returns {Promise<number>} */
export async function runPair(args, { rootDir, out, signal }) {
  if (args[0] === 'reset') {
    if (args.length !== 2 || args[1] !== '--yes')
      throw new Error(
        'Run pnpm sync pair reset --yes locally to forget the registered passkey.'
      );
    clearCredential(rootDir);
    out('Passkey disabled on this owner. Enrolled devices are unchanged.');
    return 0;
  }
  if (args[0] === 'serve') {
    const { values } = parseArgs({
      args: args.slice(1),
      options: {
        origin: { type: 'string' },
        port: { type: 'string' },
        setup: { type: 'boolean' },
      },
    });
    if (!values.origin)
      throw new Error('Provide --origin https://<main>.<tailnet>.ts.net');
    const server = await startOwner(rootDir, {
      origin: values.origin,
      port: values.port === undefined ? undefined : Number(values.port),
      setup: values.setup,
      out,
    });
    const stop = () => void server.close();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const [exit] = await server.ended;
      if (exit !== 0) throw new Error('Pairing listener stopped unexpectedly.');
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return 0;
  }
  const { values: v } = parseArgs({
    args,
    options: {
      via: { type: 'string' },
      vault: { type: 'string' },
      name: { type: 'string' },
      mode: { type: 'string', default: 'receive' },
      'root-fingerprint': { type: 'string' },
      'owner-id': { type: 'string' },
      'with-current': { type: 'boolean' },
    },
  });
  if (
    !v.vault ||
    (v.via !== undefined &&
      (v['root-fingerprint'] !== undefined || v['owner-id'] !== undefined))
  )
    throw new Error(
      'Use pair --vault <url> with the fingerprint on your phone, or add --via <trusted HTTPS origin>.'
    );
  const reservation = reserveDevice(rootDir);
  const interrupt = new AbortController();
  function cancelPairing() {
    interrupt.abort();
  }
  process.once('SIGINT', cancelPairing);
  process.once('SIGTERM', cancelPairing);
  const common = {
    signal: signal
      ? AbortSignal.any([signal, interrupt.signal])
      : interrupt.signal,
    reservation,
    vault: v.vault,
    mode: v.mode,
    name: v.name,
    withCurrent: v['with-current'],
  };
  try {
    common.signal.throwIfAborted();
    let result;
    if (v.via !== undefined) {
      result = await join(rootDir, {
        ...common,
        origin: v.via,
        ready: ({ code, summary }) => {
          describe(summary, out);
          out(
            'Enter ' +
              code +
              ' on the trusted phone page. Compare both fingerprints before approving.'
          );
        },
      });
    } else {
      const rootFingerprint =
        v['root-fingerprint'] ??
        (await ask(
          'Vault fingerprint from your trusted phone page (16 hex digits): ',
          common.signal
        ));
      const file = path.join(syncDir(rootDir), 'pair.svg');
      let written = false;
      try {
        result = await joinByQR(rootDir, {
          ...common,
          ownerId: v['owner-id'],
          rootFingerprint,
          ready: ({ qr, summary }) => {
            describe(summary, out);
            writePrivate(
              file,
              renderSVG(qr, { border: 4, pixelSize: 7, ecc: 'M' })
            );
            written = true;
            out(
              'Open this local QR on this PC and scan it from the approval page on your phone.'
            );
            out(pathToFileURL(file).href);
            out(
              'Waiting for the signed Git enrollment for up to five minutes. If denied, press Ctrl+C.'
            );
          },
        });
      } finally {
        if (written) fs.rmSync(file, { force: true });
      }
    }
    const { applied, missing, refused, quarantined } = result.pull;
    out(
      `Paired ${result.deviceId} (${result.mode}). First pull applied=${applied}, missing=${missing}, quarantined=${quarantined}, refused=${refused}.`
    );
    if (missing)
      out(
        `Missing original notes. Ask the vault owner to run pnpm sync device seed ${result.deviceId}.`
      );
    return 0;
  } finally {
    process.off('SIGINT', cancelPairing);
    process.off('SIGTERM', cancelPairing);
    reservation.release();
  }
}
