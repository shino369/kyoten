import { vi } from 'vitest';
import { runCli, HELP } from '../cli.js';
import { initSync, syncStatus } from '../vault.js';
import { startOwner, runPair } from '../pair/cli.js';
import { storeCredential, ownerState, getCredential } from '../pair/owner.js';
import { remoteAPI, join, prepareDevice } from '../pair/client.js';
import { createController } from '../pair/controller.js';
import { syncDir, reserveDevice } from '../vault.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  useVaultTmp,
  makeBareVault,
  makeWorkspace,
  TIMEOUT,
} from './support/vault.js';
import { once } from 'node:events';
import { createServer } from 'node:net';
useVaultTmp();
async function local() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    probe.address()
  );
  probe.close();
  return 'http://localhost:' + port;
}
function owner() {
  const home = makeWorkspace('pc');
  const vault = makeBareVault();
  initSync(home, { vault, name: 'Main', mode: 'full', bootstrap: true });
  return { home, vault };
}
test(
  'only one join can reserve an existing workspace and interrupting removes the QR',
  async () => {
    const { home, vault } = owner();
    const rootDir = makeWorkspace('office');
    const args = [
      '--vault',
      vault,
      '--root-fingerprint',
      String(syncStatus(home).rootFingerprint),
    ];
    const file = path.join(syncDir(rootDir), 'pair.svg');
    let cancel = false;
    const first = runPair(args, {
      rootDir,
      out: (line) => {
        if (line.startsWith('file:')) cancel = true;
      },
    });
    await vi.waitFor(() => expect(cancel).toBe(true), { timeout: 10000 });
    const before = fs.readFileSync(file, 'utf8');
    try {
      await expect(
        runPair(args, {
          rootDir,
          out: () => {
            throw new Error('second join started');
          },
        })
      ).rejects.toThrow(/already in progress/);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(() =>
        initSync(rootDir, {
          vault: makeBareVault('fresh.git'),
          name: 'Another',
          mode: 'full',
          bootstrap: true,
          force: true,
        })
      ).toThrow(/already in progress/);
      expect(syncStatus(rootDir).isOwner).toBe(false);
    } finally {
      const cancelPairing = process
        .listeners('SIGINT')
        .find((fn) => fn.name === 'cancelPairing');
      expect(cancelPairing).toBeDefined();
      cancelPairing?.('SIGINT');
      await expect(first).rejects.toThrow(/abort|cancel/i);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(path.join(syncDir(rootDir), 'joining', 'pid'))).toBe(
        false
      );
    }
  },
  TIMEOUT
);
test(
  'serves the mobile page only at the configured origin and resets locally',
  async () => {
    const { home } = owner(),
      origin = await local();
    const out = vi.fn();
    const server = await startOwner(home, {
      origin,
      setup: true,
      out,
      confirm: async () => false,
      port: Number(new URL(origin).port),
    });
    try {
      const response = await fetch(origin);
      expect(response.headers.get('content-security-policy')).toContain(
        "frame-ancestors 'none'"
      );
      expect(await response.text()).toContain('Kyoten');
      expect((await fetch(origin + '/scanner.js')).status).toBe(200);
      await expect(remoteAPI(origin)('info', {})).rejects.toThrow();
    } finally {
      await server.close();
    }
    storeCredential(home, ownerState(home), origin, {
      id: 'id',
      publicKey: 'pub',
      counter: 0,
    });
    await expect(runPair(['reset'], { rootDir: home, out })).rejects.toThrow();
    expect(
      await runCli(['pair', 'reset', '--yes'], { rootDir: home, out })
    ).toBe(0);
    expect(() => getCredential(home)).toThrow();
    expect(HELP).toContain('pair serve');
  },
  TIMEOUT
);
test(
  'direct HTTP client checks the origin and obtains only public registration data',
  async () => {
    const { home, vault } = owner(),
      origin = await local();
    storeCredential(home, ownerState(home), origin, {
      id: 'id',
      publicKey: 'pub',
      counter: 0,
    });
    const server = await startOwner(home, { origin, out: vi.fn() });
    try {
      const response = await remoteAPI(origin)('info', {});
      expect(response).toEqual(ownerState(home));
      expect(JSON.stringify(response)).not.toContain(vault);
      const remote = makeWorkspace('laptop');
      const body = { rootDir: remote, out: vi.fn() };
      await expect(
        runPair(
          ['--vault', vault, '--root-fingerprint', 'deadbeefdeadbeef'],
          body
        )
      ).rejects.toThrow();
      expect(syncStatus(remote).initialized).toBe(false);
    } finally {
      await server.close();
    }
  },
  TIMEOUT
);
test(
  'an invalid owner response and interrupted direct join never replace an existing identity',
  async () => {
    const { home, vault } = owner();
    const remote = makeWorkspace('direct');
    const origin = 'https://main.example.ts.net';
    const state = ownerState(home);
    const key = { id: 'id', publicKey: 'unused', counter: 0 };
    storeCredential(home, state, origin, key);
    const { call } = createController(home, { origin });
    await expect(
      join(remote, {
        vault,
        origin,
        call: async () => ({ ...state, epoch: 0 }),
      })
    ).rejects.toThrow(/owner/);
    expect(syncStatus(remote).initialized).toBe(false);
    await expect(
      join(remote, { vault, origin, call: async () => ({}) })
    ).rejects.toThrow();
    expect(() =>
      prepareDevice(remote, { vault, name: 'bad', mode: 'admin' })
    ).toThrow();
    for (const bad of ['invalid-code', 'disconnected', 'expired']) {
      await expect(
        join(remote, {
          vault,
          origin,
          call: async (route, body) => {
            const result = await call(route, body);
            if (route === 'prove') {
              if (bad === 'invalid-code') return { ...result, code: 'A' };
              if (bad === 'expired') return { ...result, expires: 0 };
            }
            if (route === 'status') return { state: 'unexpected' };
            return result;
          },
        })
      ).rejects.toThrow(/invalid pairing code|expired|failed/i);
    }
    expect(syncStatus(remote).config?.mode).toBe('off');
    expect(() =>
      prepareDevice(remote, { vault, mode: 'receive', rootPublicKey: 'wrong' })
    ).toThrow(/replace/);
    const damaged = makeWorkspace('damaged');
    fs.mkdirSync(syncDir(damaged), { recursive: true });
    fs.writeFileSync(path.join(syncDir(damaged), 'identity.json'), '{}');
    expect(() =>
      prepareDevice(damaged, {
        vault,
        mode: 'receive',
        rootPublicKey: state.rootPublicKey,
      })
    ).toThrow(/identity/);
  },
  TIMEOUT
);

test.each([
  ['reset', '--origin', 'https://x.ts.net'],
  ['serve'],
  ['serve', '--origin', 'http://wrong:8000'],
  ['serve', '--origin', 'http://localhost:8010', '--port', '65536'],
  ['--mode', 'full'],
  ['--vault', 'x', '--via', 'https://a.b.ts.net', '--root-fingerprint', 'bad'],
  ['--vault', 'x', '--root-fingerprint', 'bad'],
  ['other'],
])('rejects incomplete or conflicting flags %s', async (...args) => {
  await expect(
    runPair(args, { rootDir: makeWorkspace('invalid'), out: vi.fn() })
  ).rejects.toThrow();
});

test('EOF at the fingerprint prompt releases the workspace', async () => {
  const rootDir = makeWorkspace('eof');
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const stdin = vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(
      /** @type {typeof process.stdin} */ (/** @type {unknown} */ (input))
    );
  const stop = new AbortController();
  const ended = runPair(['--vault', 'local'], {
    rootDir,
    out: vi.fn(),
    signal: stop.signal,
  });
  const deadline = setTimeout(() => stop.abort(), 500);
  try {
    input.end();
    await expect(ended).rejects.toThrow(/abort|closed/i);
    expect(stop.signal.aborted).toBe(false);
    expect(fs.existsSync(path.join(syncDir(rootDir), 'joining', 'pid'))).toBe(
      false
    );
  } finally {
    clearTimeout(deadline);
    stdin.mockRestore();
  }
});

test('direct pairing interrupt aborts pending HTTP and releases the workspace', async () => {
  const rootDir = makeWorkspace('direct-interrupt');
  const file = path.join(syncDir(rootDir), 'joining', 'pid');
  const network = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (_url, init) => {
      expect(fs.existsSync(file)).toBe(true);
      const cancel = process
        .listeners('SIGTERM')
        .find((fn) => fn.name === 'cancelPairing');
      cancel?.('SIGTERM');
      expect(init?.signal?.aborted).toBe(true);
      throw new Error('cancelled by test');
    });
  try {
    await expect(
      runPair(['--via', 'https://main.example.ts.net', '--vault', 'example'], {
        rootDir,
        out: vi.fn(),
      })
    ).rejects.toThrow(/cancelled/);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    network.mockRestore();
  }
});

test('a stale releaser never removes a replacement reservation', () => {
  const rootDir = makeWorkspace('replacement');
  const reservation = reserveDevice(rootDir);
  const file = path.join(syncDir(rootDir), 'joining', 'pid');
  fs.writeFileSync(file, '91001');
  reservation.release();
  reservation.release();
  expect(fs.readFileSync(file, 'utf8')).toBe('91001');
});

test('a dead reservation can be recovered but an invalid PID is never signalled', async () => {
  const rootDir = makeWorkspace('locks');
  const dir = path.join(syncDir(rootDir), 'joining');
  const file = path.join(dir, 'pid');
  fs.mkdirSync(dir, { recursive: true });
  const args = ['--vault', 'x', '--root-fingerprint', 'invalid'];
  const deps = { rootDir, out: vi.fn() };
  const signal = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  try {
    fs.writeFileSync(file, '-1');
    await expect(runPair(args, deps)).rejects.toThrow(/reservation/);
    expect(signal).not.toHaveBeenCalled();
    fs.writeFileSync(file, '999999');
    signal.mockImplementationOnce(() => {
      throw Object.assign(new Error('private pid'), { code: 'EPERM' });
    });
    await expect(runPair(args, deps)).rejects.toThrow(/already in progress/);
    expect(fs.readFileSync(file, 'utf8')).toBe('999999');
    await expect(runPair(args, deps)).rejects.toThrow(/fingerprint/);
    expect(signal).toHaveBeenCalledWith(999999, 0);
    expect(fs.existsSync(file)).toBe(false);
  } finally {
    signal.mockRestore();
  }
});
test(
  'foreground owner command can stop and restart on the same port',
  async () => {
    const { home } = owner(),
      origin = await local();
    const before = process.listeners('SIGTERM');
    const out = (/** @type {string} */ line) => {
      if (line.startsWith('Setup code'))
        setImmediate(() => {
          const stop = process
            .listeners('SIGTERM')
            .find((f) => !before.includes(f));
          stop?.('SIGTERM');
        });
    };
    expect(
      await runPair(['serve', '--origin', origin, '--setup'], {
        rootDir: home,
        out,
      })
    ).toBe(0);
    expect(process.listeners('SIGTERM')).toEqual(before);
    const server = await startOwner(home, {
      origin,
      setup: true,
      out: vi.fn(),
    });
    await server.close();
    await server.close();
  },
  TIMEOUT
);
