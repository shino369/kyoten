import { isoCBOR } from '@simplewebauthn/server/helpers';
import {
  TIMEOUT,
  makeBareVault,
  makeWorkspace,
  useVaultTmp,
} from './support/vault.js';
import { initSync, syncStatus, pushSync } from '../vault.js';
import {
  memoryDir,
  addNote,
  loadNotes,
  updateNote,
} from '../../memory/store.js';
import { createController } from '../pair/controller.js';
import { join } from '../pair/client.js';
import { joinByQR } from '../pair/qr.js';
import { runPair, startOwner } from '../pair/cli.js';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { generateDeviceIdentity } from '../crypto.js';
import { clearCredential, getCredential } from '../pair/owner.js';
import {
  generateKeyPairSync,
  sign,
  createHash,
  randomBytes,
} from 'node:crypto';
import {
  approvalOrigin,
  registration,
  verifyRegistration,
  authentication,
  verifyApproval,
} from '../pair/passkey.js';
vi.mock('node:readline/promises', { spy: true });
const origin = 'https://main.example.ts.net:9443';
const rp = 'main.example.ts.net';
const id = randomBytes(32).toString('base64url');
const { publicKey, privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
});
const jwk = publicKey.export({ format: 'jwk' });
// A test authenticator's ES256 COSE key (EC2 / P-256).
const key = Buffer.concat([
  Buffer.from('a5010203262001215820', 'hex'),
  Buffer.from(String(jwk.x), 'base64url'),
  Buffer.from('225820', 'hex'),
  Buffer.from(String(jwk.y), 'base64url'),
]);
const credential = { id, publicKey: key.toString('base64url'), counter: 0 };
const hash = (/** @type {string|Buffer} */ value) =>
  createHash('sha256').update(value).digest();
/** @param {string} challenge @param {object} [override] */
function assertion(challenge, override = {}, flags = 5) {
  const json = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      origin,
      challenge,
      crossOrigin: false,
      ...override,
    })
  );
  const data = Buffer.concat([hash(rp), Buffer.from([flags, 0, 0, 0, 1])]);
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: json.toString('base64url'),
      authenticatorData: data.toString('base64url'),
      signature: sign(
        'sha256',
        Buffer.concat([data, hash(json)]),
        privateKey
      ).toString('base64url'),
    },
  };
}
test('binds the relying party to the canonical owner origin and requires user verification', async () => {
  expect(approvalOrigin(origin)).toBe(origin);
  expect(approvalOrigin('http://localhost:8000')).toBe('http://localhost:8000');
  for (const bad of [
    'http://main.example.ts.net',
    'http://localhost.evil:8000',
    'https://evil@main.example.ts.net',
    'https://main.example.ts.net/path',
    'https://example.com',
    'https://main.example.ts.net#key',
    'bad',
  ])
    expect(() => approvalOrigin(bad)).toThrow();
  const initial = await registration(origin, 'test vault');
  expect(initial.rp.id).toBe(rp);
  expect(initial.authenticatorSelection?.userVerification).toBe('required');
  await expect(
    verifyRegistration(origin, initial.challenge, {})
  ).rejects.toThrow();
  const options = await authentication(origin, credential);
  expect(options.userVerification).toBe('required');
  expect(options.allowCredentials?.[0].id).toBe(id);
  const response = assertion(options.challenge);
  expect(
    await verifyApproval(origin, credential, options.challenge, response)
  ).toBe(1);
  await expect(
    verifyApproval(
      origin,
      { ...credential, counter: 1 },
      options.challenge,
      response
    )
  ).rejects.toThrow();
  await expect(
    verifyApproval(origin, credential, options.challenge, {
      ...response,
      id: 'other',
    })
  ).rejects.toThrow();
  await expect(
    verifyApproval(origin, credential, options.challenge, {
      ...response,
      response: { ...response.response, signature: 'AAAA' },
    })
  ).rejects.toThrow();
});
test('rejects different challenge, RP, port, framing and missing UV or UP', async () => {
  const { challenge } = await authentication(origin, credential);
  const check = (/** @type {object} */ args, flags = 5) =>
    verifyApproval(
      origin,
      credential,
      challenge,
      assertion(challenge, args, flags)
    );
  for (const bad of [
    { challenge: 'other' },
    { origin: 'https://main.example.ts.net' },
    { type: 'webauthn.create' },
    { crossOrigin: true },
    { topOrigin: origin },
  ])
    await expect(check(bad)).rejects.toThrow();
  for (const flags of [1, 4]) await expect(check({}, flags)).rejects.toThrow();
  const wrong = 'https://another.example.ts.net';
  await expect(
    verifyApproval(
      wrong,
      credential,
      challenge,
      assertion(challenge, { origin: wrong })
    )
  ).rejects.toThrow();
});

/** @param {string} challenge */
function attestation(challenge, site = origin) {
  const json = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      origin: site,
      challenge,
      crossOrigin: false,
    })
  );
  const authData = Buffer.concat([
    hash(new URL(site).hostname),
    Buffer.from([69, 0, 0, 0, 0]),
    Buffer.alloc(16),
    Buffer.from([0, 32]),
    Buffer.from(id, 'base64url'),
    key,
  ]);
  const attestationObject = Buffer.from(
    isoCBOR.encode(
      new Map(
        /** @type {any} */ ([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', new Uint8Array(authData)],
        ])
      )
    )
  ).toString('base64url');
  return {
    id,
    rawId: id,
    type: 'public-key',
    clientExtensionResults: {},
    response: { clientDataJSON: json.toString('base64url'), attestationObject },
  };
}
describe('passkey approval round trip', { timeout: TIMEOUT }, () => {
  useVaultTmp();
  function fixture(confirm = true) {
    const vault = makeBareVault(),
      home = makeWorkspace('home'),
      remote = makeWorkspace('remote');
    initSync(home, { vault, bootstrap: true, name: 'Main', mode: 'full' });
    const controller = createController(home, {
      origin,
      setup: true,
      confirm: async () => confirm,
    });
    const { call, setupCode } = controller;
    async function register() {
      const options = await call('register', { code: setupCode });
      return call('finish', {
        code: setupCode,
        response: attestation(options.challenge),
      });
    }
    return { home, vault, remote, controller, register, call, setupCode };
  }
  test('rejects swapped QR fields and expired requests, with no usable grant or automatic activation', async () => {
    const { remote, home, vault, register, call } = fixture();
    await register();
    const { vault: pin, ownerId } = await call('page', {});
    for (const qr of [null, 'wrong', 'KYT1.invalid'])
      await expect(call('review', { qr })).rejects.toThrow();
    const rootFingerprint = pin.toUpperCase();
    await expect(
      joinByQR(remote, {
        vault,
        rootFingerprint,
        ownerId: 'missing',
        ready: vi.fn(),
      })
    ).rejects.toThrow(/owner/);
    await expect(
      joinByQR(remote, {
        vault,
        rootFingerprint,
        ownerId,
        ready: async ({ qr }) => {
          const data = JSON.parse(
            Buffer.from(qr.slice(5), 'base64url').toString()
          );
          for (const [index, value] of [
            [1, 'full'],
            [2, true],
            [
              5,
              generateDeviceIdentity({ name: 'other' }).publicDevice
                .x25519PublicKey,
            ],
            [6, 0],
            [6, Date.now() + 900000],
            [8, null],
          ]) {
            const altered = data.slice();
            altered[Number(index)] = value;
            const bad =
              'KYT1.' +
              Buffer.from(JSON.stringify(altered)).toString('base64url');
            await expect(call('review', { qr: bad })).rejects.toThrow();
          }
          vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 400000);
        },
      })
    ).rejects.toThrow(/expired/);
    vi.restoreAllMocks();
    expect(syncStatus(remote).config?.mode).toBe('off');
    expect(syncStatus(home).devices).toHaveLength(1);
  });
  test.each(['interrupt', 'shutdown'])(
    'owner confirmation stops with its listener on %s',
    async (action) => {
      const { home } = fixture();
      const probe = createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const port = /** @type {import('node:net').AddressInfo} */ (
        probe.address()
      ).port;
      probe.close();
      await once(probe, 'close');
      const site = 'http://localhost:' + port;
      let code = '';
      const service = await startOwner(home, {
        origin: site,
        setup: true,
        out: (line) => {
          if (line.startsWith('Setup code ')) code = line.slice(11);
        },
      });
      const cli = vi.mocked(createInterface);
      const input = new PassThrough();
      const stdin = vi
        .spyOn(process, 'stdin', 'get')
        .mockReturnValue(
          /** @type {typeof process.stdin} */ (/** @type {unknown} */ (input))
        );
      const post = async (
        /** @type {string} */ route,
        /** @type {object} */ body
      ) =>
        fetch(site + '/api/' + route, {
          method: 'POST',
          headers: {
            'x-kyoten-pair': 'phone',
            origin: site,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      try {
        const opts = /** @type {{challenge:string}} */ (
          await (await post('register', { code })).json()
        );
        const finish = post('finish', {
          code,
          response: attestation(opts.challenge, site),
        }).catch(() => undefined);
        await vi.waitFor(() => expect(cli).toHaveBeenCalled(), {
          timeout: 3000,
        });
        const io = cli.mock.results[0].value;
        const closed = vi.fn();
        io.once('close', closed);
        if (action === 'interrupt') io.emit('SIGINT');
        else await service.close();
        const stopped = vi.fn();
        void service.ended.then(stopped);
        try {
          await vi.waitFor(
            () => {
              expect(stopped).toHaveBeenCalled();
              expect(closed).toHaveBeenCalled();
            },
            { timeout: 2000 }
          );
          expect(() => getCredential(home)).toThrow();
        } finally {
          if (!closed.mock.calls.length) io.emit('SIGINT');
        }
        await finish;
      } finally {
        cli.mockClear();
        stdin.mockRestore();
        input.destroy();
        await service.close();
      }
    }
  );

  test('a finish without the setup code cannot consume the registration', async () => {
    const { call, setupCode } = fixture();
    const options = await call('register', { code: setupCode });
    await expect(call('finish', {})).rejects.toThrow();
    await expect(call('finish', { code: 'incorrect' })).rejects.toThrow();
    await expect(
      call('finish', {
        code: setupCode,
        response: attestation(options.challenge),
      })
    ).resolves.toEqual({ state: 'registered' });
  });

  test('owner confirmation gets only the time left for setup and cannot register late', async () => {
    const { home } = fixture();
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { call, setupCode } = createController(home, {
        origin,
        setup: true,
        confirm: async (_label, signal) => {
          expect(signal.aborted).toBe(false);
          clock.mockReturnValue(start + 301000);
          return true;
        },
      });
      const options = await call('register', { code: setupCode });
      clock.mockReturnValue(start + 180000);
      await expect(
        call('finish', {
          code: setupCode,
          response: attestation(options.challenge),
        })
      ).rejects.toThrow(/confirmation/);
      expect(timeout.mock.calls.at(-1)?.[0]).toBeLessThan(125000);
      expect(() => getCredential(home)).toThrow();
    } finally {
      timeout.mockRestore();
      clock.mockRestore();
    }
  });

  test('caps setup attempts, expires setup, rejects proof guesses and limits outstanding requests', async () => {
    const { register, call, setupCode } = fixture();
    for (let i = 0; i < 10; i++)
      await expect(call('register', { code: 'no' })).rejects.toThrow();
    await expect(call('register', { code: setupCode })).rejects.toThrow(
      /attempts/
    );
    const clock = vi.spyOn(Date, 'now');
    try {
      const now = Date.now();
      clock.mockReturnValue(now + 400000);
      await expect(call('register', { code: setupCode })).rejects.toThrow(
        /expired/
      );
      clock.mockReturnValue(now + 100000);
      await register();
    } finally {
      clock.mockRestore();
    }
    await expect(call('other', {})).rejects.toThrow();
    const device = generateDeviceIdentity({ name: 'New device' }).publicDevice;
    for (let i = 0; i < 8; i++) {
      const { id } = await call('request', { device, withCurrent: false });
      await expect(call('prove', { id, signature: 'wrong' })).rejects.toThrow();
    }
    await expect(
      call('request', { device, withCurrent: false })
    ).rejects.toThrow(/full/);
    for (let i = 0; i < 7; i++)
      await expect(
        call('request', { device, withCurrent: false })
      ).rejects.toThrow(/full/);
    await expect(
      call('request', { device, withCurrent: false })
    ).rejects.toThrow(/Too many/);
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try {
      await expect(
        call('request', { device, withCurrent: false })
      ).resolves.toHaveProperty('id');
    } finally {
      later.mockRestore();
    }
  });
  test('CLI direct mode verifies the enrollment after polling through a pending response', async () => {
    const { home, remote, vault, register, call } = fixture();
    await register();
    const note = addNote(memoryDir(home), {
      scope: 'user',
      type: 'fact',
      text: 'Earlier fact.',
    }).note;
    pushSync(home);
    /** @type {string[]} */
    const lines = [];
    let code = '';
    const network = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, options) => {
        expect(options?.redirect).toBe('error');
        const route = String(url).split('/').at(-1) ?? '';
        const result = await call(route, JSON.parse(String(options?.body)));
        if (route === 'status' && result.state === 'pending') {
          const review = await call('review', { code });
          await call('decide', {
            id: review.id,
            action: 'approve',
            response: assertion(review.options.challenge),
          });
          updateNote(memoryDir(home), note.id, {
            text: 'Updated on a different device.',
          });
          pushSync(home);
        }
        return Response.json(result);
      });
    try {
      expect(
        await runPair(['--via', origin, '--vault', vault, '--name', 'Direct'], {
          rootDir: remote,
          out: (line) => {
            lines.push(line);
            if (line.startsWith('Enter ')) code = line.split(' ')[1];
          },
        })
      ).toBe(0);
      expect(syncStatus(home).devices).toHaveLength(2);
      expect(lines.join(' ')).toContain('missing=1, quarantined=0, refused=0');
      expect(lines.join(' ')).toContain(
        'pnpm sync device seed ' + syncStatus(remote).config?.deviceId
      );
    } finally {
      network.mockRestore();
    }
  });
  test('CLI QR rendering carries no secret and is removed on failure', async () => {
    const { remote, vault, call, register } = fixture();
    await register();
    const svg = path.join(memoryDir(remote), 'sync', 'pair.svg');
    const { vault: pin } = await call('page', {});
    await expect(
      runPair(['--vault', vault, '--with-current', '--root-fingerprint', pin], {
        rootDir: remote,
        out: (line) => {
          if (line.startsWith('file:')) {
            expect(fs.readFileSync(svg, 'utf8')).toContain('<svg');
            throw new Error('cancelled by test');
          }
        },
      })
    ).rejects.toThrow(/cancelled by test/);
    expect(fs.existsSync(svg)).toBe(false);
  });
  test.each(['receive', 'full'])(
    'QR relay requires only Git read access regardless of mode (%s)',
    async (mode) => {
      const { home, remote, vault, call, register } = fixture();
      await register();
      const page = await call('page', {});
      if (mode === 'receive') {
        const device = generateDeviceIdentity({ name: 'Other' }).publicDevice;
        for (let i = 0; i < 8; i++)
          await call('request', { device, withCurrent: false });
        await expect(
          call('request', { device, withCurrent: false })
        ).rejects.toThrow(/full/);
      }
      const network = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('No tailnet from remote'));
      addNote(memoryDir(home), {
        scope: 'user',
        type: 'fact',
        text: 'Only shared notes.',
      });
      pushSync(home);
      const gitBefore = syncStatus(home).epoch;
      try {
        const result = await joinByQR(remote, {
          vault,
          name: 'Company laptop',
          mode,
          rootFingerprint: page.vault,
          withCurrent: true,
          async ready({ qr, summary: details }) {
            expect(syncStatus(home).epoch).toBe(gitBefore);
            expect(qr).not.toContain(vault);
            await expect(
              call('review', { qr: qr.slice(0, -9) + 'ABC' })
            ).rejects.toThrow();
            const review = await call('review', { qr });
            expect(review.summary).toEqual(details);
            expect(review.summary.mode).toBe(mode);
            await expect(call('review', { qr })).rejects.toThrow();
            await call('decide', {
              id: review.id,
              action: 'approve',
              confirmFull: mode === 'full',
              response: assertion(review.options.challenge),
            });
          },
        });
        expect(result.mode).toBe(mode);
        expect(loadNotes(memoryDir(remote)).notes[0].text).toBe(
          'Only shared notes.'
        );
        expect(network).not.toHaveBeenCalled();
      } finally {
        network.mockRestore();
      }
    }
  );
  test('requires local setup consent and refuses wrong code, replay, or registration via the network alone', async () => {
    const { register, call, home, setupCode } = fixture(false);
    await expect(call('register', { code: 'wrong' })).rejects.toThrow();
    await expect(call('info', {})).rejects.toThrow();
    await expect(register()).rejects.toThrow(/confirm/i);
    expect(() => getCredential(home)).toThrow();
    await expect(call('register', { code: setupCode })).rejects.toThrow();
    await expect(call('finish', {})).rejects.toThrow();
  });
  test.each([false, true])(
    'proves the new device, grants once and pulls only the selected scope (current=%s)',
    async (withCurrent) => {
      const { home, remote, vault, call, register } = fixture();
      addNote(memoryDir(home), {
        text: 'Shared today.',
        type: 'fact',
        scope: 'user',
      });
      addNote(memoryDir(home), {
        text: 'Machine only.',
        type: 'fact',
        scope: 'machine',
      });
      pushSync(home);
      await register();
      expect(getCredential(home).credential.id).toBe(id);
      expect(() => createController(home, { origin, setup: true })).toThrow();
      expect(() =>
        createController(home, { origin: 'https://other.example.ts.net' })
      ).toThrow();
      const mode = withCurrent ? 'full' : 'receive';
      const result = await join(remote, {
        origin,
        vault,
        mode,
        withCurrent,
        name: 'Laptop',
        call,
        async ready(details) {
          expect(syncStatus(home).devices).toHaveLength(1);
          await expect(
            call('review', { code: '0000-wrong' })
          ).rejects.toThrow();
          const review = await call('review', { code: details.code });
          expect(review.summary).toEqual(details.summary);
          await expect(
            call('review', { code: details.code })
          ).rejects.toThrow();
          const body = {
            id: review.id,
            action: 'approve',
            confirmFull: withCurrent,
            response: assertion(review.options.challenge),
          };
          if (withCurrent)
            await expect(
              call('decide', { ...body, confirmFull: false })
            ).rejects.toThrow();
          const decisions = await Promise.allSettled([
            call('decide', body),
            call('decide', body),
          ]);
          expect(decisions.map((d) => d.status)).toEqual([
            'fulfilled',
            'rejected',
          ]);
          await expect(call('decide', body)).rejects.toThrow();
        },
      });
      expect(result.mode).toBe(mode);
      expect(syncStatus(home).devices).toHaveLength(2);
      expect(loadNotes(memoryDir(remote)).notes.map((n) => n.text)).toEqual(
        withCurrent ? ['Shared today.'] : []
      );
      await expect(join(remote, { origin, vault, call })).rejects.toThrow();
    }
  );
  test.each(['deny', 'expired', 'reset', 'wrong-passkey', 'restart'])(
    'never enrolls after %s',
    async (scenario) => {
      const { remote, home, vault, call, register } = fixture();
      await register();
      await expect(
        join(remote, {
          origin,
          vault,
          name: 'Laptop',
          call,
          async ready({ code }) {
            const { id: ticket, options } = await call('review', { code });
            await expect(
              call('status', { id: ticket, secret: code })
            ).rejects.toThrow();
            if (scenario === 'deny')
              return call('decide', { id: ticket, action: 'deny' });
            const body = {
              id: ticket,
              action: 'approve',
              response: assertion(options.challenge),
            };
            if (scenario === 'reset') clearCredential(home);
            if (scenario === 'wrong-passkey') body.response.id = 'different';
            if (scenario === 'restart')
              return createController(home, { origin }).call('decide', body);
            if (scenario === 'expired')
              vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600000);
            try {
              await call('decide', body);
            } finally {
              vi.restoreAllMocks();
            }
          },
        })
      ).rejects.toThrow();
      expect(syncStatus(home).devices).toHaveLength(1);
      expect(syncStatus(remote).config?.mode).toBe('off');
    }
  );
});
