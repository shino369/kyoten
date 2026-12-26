import { generateDeviceIdentity } from '../crypto.js';
import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { mutateBareVault } from './support/vault.js';
import { addNote, loadNotes, memoryDir } from '../../memory/store.js';
import {
  initSync,
  enrollDevice,
  syncStatus,
  setSyncMode,
  revokeDevice,
  completePairing,
  provePairing,
  pushSync,
} from '../vault.js';
import {
  TIMEOUT,
  makeBareVault,
  makeWorkspace,
  useVaultTmp,
} from './support/vault.js';
import {
  ownerState,
  storeCredential,
  getCredential,
  clearCredential,
  publish,
} from '../pair/owner.js';
import { proposal, challenge, checkProof } from '../pair/proof.js';
import { prepareDevice } from '../pair/client.js';
useVaultTmp();
const origin = 'https://main.example.ts.net';
const key = { id: 'test', counter: 0, publicKey: 'example' };
function setup() {
  const vault = makeBareVault();
  const home = makeWorkspace('main'),
    remote = makeWorkspace('remote');
  const owner = initSync(home, {
    vault,
    bootstrap: true,
    mode: 'full',
    name: 'Main',
  });
  const init = initSync(remote, {
    vault,
    rootPublicKey: owner.rootPublicKey,
    mode: 'off',
    name: 'Laptop',
  });
  const state = ownerState(home);
  const request = proposal(state, init.publicDevice, false, origin);
  const saved = storeCredential(home, state, origin, key);
  return { vault, home, remote, init, state, request, saved };
}
describe('passkey owner boundary', { timeout: TIMEOUT }, () => {
  test('a conflicting encryption key is rejected on both fresh and cached retries', () => {
    const { home, remote, request, state, vault } = setup();
    const other = generateDeviceIdentity({ name: 'different' }).publicDevice;
    enrollDevice(home, {
      pubkey: { ...request.device, x25519PublicKey: other.x25519PublicKey },
    });
    for (let i = 0; i < 2; i++) {
      expect(() =>
        prepareDevice(remote, {
          vault,
          mode: 'receive',
          rootPublicKey: state.rootPublicKey,
        })
      ).toThrow(/conflicting/);
      expect(syncStatus(remote).config?.mode).toBe('off');
    }
  });
  test('interrupted approval is recognized after refreshing either pairing route', () => {
    const { home, remote, request, state, saved, vault } = setup();
    publish(home, state, saved, request, 1, Date.now() + 60000);
    expect(syncStatus(remote).devices).toHaveLength(1);
    for (const pin of [
      { rootPublicKey: state.rootPublicKey },
      { rootFingerprint: syncStatus(home).rootFingerprint },
    ]) {
      expect(() =>
        prepareDevice(remote, {
          ...pin,
          mode: 'receive',
          name: 'Laptop',
          vault,
        })
      ).toThrow(/already.*sync device list.*sync pull/i);
      expect(syncStatus(remote).config?.mode).toBe('off');
    }
  });
  test('applies the first pull inside completion and never imports a revoked enrollment', () => {
    const { home, remote, request, state, saved } = setup();
    addNote(memoryDir(home), {
      text: 'Published content.',
      scope: 'user',
      type: 'fact',
    });
    pushSync(home);
    const current = { ...request, withCurrent: true };
    publish(home, state, saved, current, 1, Date.now() + 60000);
    revokeDevice(home, request.device.deviceId);
    expect(() => completePairing(remote, current)).toThrow(/registration/);
    expect(loadNotes(memoryDir(remote)).notes).toEqual([]);
    expect(syncStatus(remote).config?.mode).toBe('off');
  });
  test('activation itself consumes the validated enrollment snapshot', () => {
    const { home, remote, request, state, saved } = setup();
    addNote(memoryDir(home), {
      text: 'Published content.',
      scope: 'user',
      type: 'fact',
    });
    pushSync(home);
    const current = { ...request, withCurrent: true };
    publish(home, state, saved, current, 1, Date.now() + 60000);
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      expect(completePairing(remote, current)).toMatchObject({
        mode: 'receive',
        pull: { applied: 1, missing: 0 },
      });
      expect(
        read.mock.calls.filter(
          ([file]) => path.basename(String(file)) === 'devices.json'
        )
      ).toHaveLength(1);
    } finally {
      read.mockRestore();
    }
    expect(loadNotes(memoryDir(remote)).notes[0].text).toBe(
      'Published content.'
    );
  });
  test('a missing promised batch leaves the signed device off with recovery guidance', () => {
    const { vault, home, remote, request, state, saved } = setup();
    const current = { ...request, withCurrent: true };
    const { device } = publish(
      home,
      state,
      saved,
      current,
      1,
      Date.now() + 60000
    );
    const { issuer, seq } = /** @type {{issuer:string,seq:number}} */ (
      device.initialSnapshot
    );
    mutateBareVault(vault, (clone) =>
      fs.renameSync(
        path.join(
          clone,
          'ops',
          issuer,
          String(seq).padStart(6, '0') + '.enc.json'
        ),
        path.join(clone, 'omitted')
      )
    );
    expect(() => completePairing(remote, current)).toThrow(
      /enrolled.*off[\s\S]*pnpm sync pull/i
    );
    expect(syncStatus(remote).config?.mode).toBe('off');
    expect(syncStatus(home).devices).toHaveLength(2);
  });
  test('an owner can disable phone approvals while sync is off', () => {
    const { home } = setup();
    setSyncMode(home, 'off');
    clearCredential(home);
    expect(() => getCredential(home)).toThrow(/No passkey/);
  });
  test('proves possession of both keys and binds the exact requested permission and scope', () => {
    const { request, remote } = setup();
    const { envelope, issuer, secret } = challenge(request);
    const reply = provePairing(remote, request, envelope, issuer);
    expect(checkProof(request, secret, reply.signature)).toBe(true);
    expect(
      checkProof({ ...request, withCurrent: true }, secret, reply.signature)
    ).toBe(false);
    expect(checkProof(request, 'other', reply.signature)).toBe(false);
    expect(() =>
      provePairing(remote, { ...request, withCurrent: true }, envelope, issuer)
    ).toThrow();
    expect(() =>
      provePairing(makeWorkspace('other'), request, envelope, issuer)
    ).toThrow();
  });
  test('accepts a new device once, verifies signed enrollment before turning on sync and refuses a revoked ID', () => {
    const { home, remote, request, state, saved } = setup();
    const approve = () =>
      publish(home, state, saved, request, 1, Date.now() + 60000);
    expect(() => completePairing(remote, request)).toThrow();
    expect(completePairing(remote, request, true)).toBeNull();
    expect(syncStatus(remote).config?.mode).toBe('off');
    const result = approve();
    expect(result.device.mode).toBe('receive');
    expect(getCredential(home)?.credential.counter).toBe(1);
    expect(() =>
      completePairing(remote, { ...request, withCurrent: true })
    ).toThrow();
    completePairing(remote, request);
    expect(syncStatus(remote).config?.mode).toBe('receive');
    expect(() => approve()).toThrow();
    revokeDevice(home, request.device.deviceId);
    const after = ownerState(home);
    expect(() =>
      publish(
        home,
        after,
        getCredential(home),
        proposal(after, request.device, false, origin),
        2,
        Date.now() + 60000
      )
    ).toThrow(/already|registered|revoked/);
  });
  test('refuses expiry, replaced passkey, wrong owner and stale registry without publishing', () => {
    const { home, remote, state, request, saved } = setup();
    expect(() => ownerState(remote)).toThrow();
    expect(() => storeCredential(home, state, origin, key)).toThrow();
    expect(() => publish(home, state, saved, request, 1, 0)).toThrow();
    enrollDevice(home, {
      pubkey: generateDeviceIdentity({ name: 'other' }).publicDevice,
    });
    expect(() =>
      publish(home, state, saved, request, 1, Date.now() + 60000)
    ).toThrow();
    expect(syncStatus(home).devices).toHaveLength(2);
    clearCredential(home);
    expect(() => getCredential(home)).toThrow();
    storeCredential(home, ownerState(home), origin, key);
    expect(() =>
      publish(home, state, saved, request, 1, Date.now() + 60000)
    ).toThrow();
    setSyncMode(home, 'off');
    expect(() => ownerState(home)).toThrow();
  });
});
test('normalizes new requests without accepting unknown device keys, display spoofing or mode changes', () => {
  const d = generateDeviceIdentity({ name: 'test' }).publicDevice;
  const state = {
    rootPublicKey: d.ed25519PublicKey,
    ownerId: 'abcd0123',
    epoch: 1,
    hash: 'a'.repeat(64),
  };
  for (const change of [
    { epoch: undefined },
    { epoch: 0 },
    { epoch: '1' },
    { ownerId: 'bad' },
    { hash: 'bad' },
    { rootPublicKey: d.x25519PublicKey },
  ])
    expect(() =>
      proposal(/** @type {any} */ ({ ...state, ...change }), d, false, origin)
    ).toThrow();
  const extended = { ...state, ignored: true };
  expect(proposal(extended, d, false, origin).owner).toEqual(state);
  for (const patch of [
    { mode: 'admin' },
    { name: 'A\u202e.' },
    { name: '' },
    { deviceId: 'abcdef' },
    { x25519PublicKey: d.ed25519PublicKey },
    { ed25519PublicKey: 'bad' },
    { revokedAt: 'yesterday' },
  ])
    expect(() => proposal(state, { ...d, ...patch }, false, origin)).toThrow();
  expect(() => proposal(state, d, 'true', origin)).toThrow();
});
