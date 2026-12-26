import { vi } from 'vitest';
import { runCli, HELP } from '../cli.js';
import { initSync, syncStatus } from '../vault.js';
import { startOwner, runPair } from '../pair/cli.js';
import { storeCredential, ownerState, getCredential } from '../pair/owner.js';
import { remoteAPI, join, prepareDevice } from '../pair/client.js';
import { createController } from '../pair/controller.js';
import { syncDir } from '../vault.js';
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
