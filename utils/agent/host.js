/** One detached worker per live conversation. */
import net from 'node:net';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runIfMain } from '../module-runner.js';
import { register, endpoint, readFrame } from './ipc.js';
import { createSession } from './session.js';
import { openTransport } from './transport.js';
import { scrubSecrets, envSecrets } from '../loop/dscc.js';

/** @typedef {import('./session.js').SessionConfig & {cwd:string,dir:string,bin?:string,attached:boolean}} Config */

/** @param {Config} options @param {(options:Parameters<typeof openTransport>[0])=>Promise<import('./session.js').Transport>} connect
 * @param {AbortSignal} [startup] */
export async function serve(options, connect = openTransport, startup) {
  const { dir, name, owner } = options;
  const address = randomUUID();
  const abort = new AbortController();
  /** @type {Awaited<ReturnType<typeof register>> | undefined} */
  let entry;
  /** @type {Promise<import('./session.js').Transport> | undefined} */
  let opening;
  /** @type {ReturnType<typeof createSession> | undefined} */
  let session;
  /** @type {Promise<void> | undefined} */
  let closing;
  const server = net.createServer(async (socket) => {
    const frame = await readFrame(socket, 512 * 1024).catch(() => null);
    if (!entry || frame?.key !== entry.key) return socket.destroy();
    // Bound writes as well. A stalled reader can prevent finish from firing.
    socket.setTimeout(8000, () => socket.destroy());
    socket.once('finish', () => socket.destroy());
    try {
      const command = frame.request;
      let value;
      if (command.op === 'stop') {
        await close();
        value = { stopped: [name] };
      } else if (session && !closing) value = session.handle(command);
      else if (command.op === 'status')
        value = {
          name,
          agent: options.agent,
          mode: options.attached ? 'attached' : 'managed',
          status: closing ? 'stopping' : 'starting',
          turns: 0,
          pending: 0,
          limit: options.limit,
        };
      else
        throw new Error(
          closing ? 'Session is stopping.' : 'Session is still starting.'
        );
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (error) {
      socket.end(
        JSON.stringify({
          error: String(/** @type {Error} */ (error).message),
        }) + '\n'
      );
    }
  });
  server.maxConnections = 32;
  // Keep listening until the provider has exited. An absent endpoint
  // signals a stale lease to a concurrent start of the same name.
  const close = () => (closing ??= shutdown());
  async function shutdown() {
    try {
      if (session) await session.close();
      else if (opening) {
        abort.abort();
        await opening.then(
          (t) => t.stop(),
          () => {}
        );
      }
    } finally {
      if (server.listening) server.close();
      entry?.release();
    }
  }
  try {
    server.listen(endpoint(dir, address));
    await once(server, 'listening');
    server.on('error', () => void close());
    entry = await register(dir, name, address);
    startup?.throwIfAborted();
    opening = options.attached
      ? undefined
      : connect({
          ...options,
          signal: startup
            ? AbortSignal.any([abort.signal, startup])
            : abort.signal,
          env: process.env,
          onExit: () => session?.fail(),
        });
    const transport = await opening;
    if (closing) throw new Error('Session stopped during startup.');
    session = createSession({
      ...options,
      transport,
      expire: () => void close(),
    });
    return { close, status: session.handle({ op: 'status', caller: owner }) };
  } catch (error) {
    await close();
    throw error;
  }
}

/** @param {Config} options @param {NodeJS.ProcessEnv} env @returns {Promise<any>} */
export function launch(options, env) {
  return new Promise((resolve, reject) => {
    const child = fork(new URL('./host.js', import.meta.url), [], {
      cwd: options.cwd,
      detached: true,
      windowsHide: true,
      env,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timeout = setTimeout(() => {
      if (child.connected) child.disconnect();
      child.unref();
      reject(new Error('Session startup timed out.'));
    }, 40000);
    const done = () => clearTimeout(timeout);
    child.once('error', (error) => {
      done();
      reject(error);
    });
    child.once('exit', () => {
      done();
      reject(new Error('Session worker exited before startup.'));
    });
    child.once('message', (/** @type {any} */ frame) => {
      done();
      if (child.connected) child.disconnect();
      child.unref();
      if (frame.error) reject(new Error(frame.error));
      else resolve(frame.status);
    });
    child.send(options);
  });
}

runIfMain(import.meta.url, () => {
  process.once('message', async (/** @type {Config} */ config) => {
    const startup = new AbortController();
    const cancel = () => startup.abort();
    process.once('disconnect', cancel);
    try {
      const host = await serve(config, undefined, startup.signal);
      if (!process.connected) return host.close();
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.once(signal, () => void host.close());
      process.send?.({ status: host.status });
    } catch (error) {
      const message = scrubSecrets(String(error), envSecrets(process.env));
      if (process.connected) process.send?.({ error: message });
    } finally {
      process.off('disconnect', cancel);
    }
  });
});
