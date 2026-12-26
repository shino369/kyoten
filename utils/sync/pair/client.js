import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  initSync,
  matchesDeviceIdentity,
  provePairing,
  completePairing,
  syncDir,
  syncStatus,
} from '../vault.js';
import { approvalOrigin } from './passkey.js';
import { checkedOwner, proposal, summary } from './proof.js';

/** @param {string} rootDir @param {ReturnType<typeof syncStatus>} status */
function checkExisting(rootDir, status) {
  const existing = status.devices?.find(
    (d) => d.deviceId === status.config?.deviceId
  );
  if (!existing) return;
  if (existing.revokedAt || !matchesDeviceIdentity(rootDir, existing))
    throw new Error(
      'Revoked or conflicting device. Check pnpm sync device list with the owner.'
    );
  throw new Error(
    `Device ${existing.deviceId} is already registered. Check pnpm sync device list with the owner. Verify both keys and the granted ${existing.mode} access before enabling sync and running pnpm sync pull.`
  );
}

/** @param {string} rootDir @param {{vault:string,name?:string,mode:string,rootPublicKey?:string,rootFingerprint?:string,reservation?:import('../vault.js').DeviceReservation}} input */
export function prepareDevice(
  rootDir,
  { vault, name, mode, rootPublicKey, rootFingerprint, reservation }
) {
  if (!vault || !['full', 'receive'].includes(mode))
    throw new Error('Invalid vault or mode.');
  const prior = syncStatus(rootDir);
  if (
    prior.initialized &&
    (prior.config?.mode !== 'off' ||
      prior.isOwner ||
      (rootPublicKey
        ? prior.rootPublicKey !== rootPublicKey
        : prior.rootFingerprint !== rootFingerprint))
  )
    throw new Error('Refusing to replace a configured device.');
  checkExisting(rootDir, prior);
  if (
    !prior.initialized &&
    fs.existsSync(path.join(syncDir(rootDir), 'identity.json'))
  )
    throw new Error('Existing device identity. Check sync status.');
  const options = {
    name,
    mode: 'off',
    vault,
    rootPublicKey,
    rootFingerprint,
  };
  const init = reservation
    ? reservation.init(options)
    : initSync(rootDir, options);
  // Approval may have reached Git after a cancelled client last polled.
  checkExisting(rootDir, syncStatus(rootDir));
  return init;
}

/** @param {string} origin @param {AbortSignal} [signal] */
export function remoteAPI(origin, signal) {
  const trusted = approvalOrigin(origin);
  return async (/** @type {string} */ route, /** @type {object} */ body) => {
    const response = await fetch(trusted + '/api/' + route, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kyoten-pair': 'device',
      },
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw new Error(
        'Pairing request unavailable. Check the main PC and request expiry.'
      );
    return response.json();
  };
}

/** @typedef {{origin:string,vault:string,name?:string,mode?:string,withCurrent?:boolean,
 * reservation?:import('../vault.js').DeviceReservation,signal?:AbortSignal,
 * call?:(route:string,body:object)=>Promise<any>,ready?:(details:{code:string,summary:ReturnType<typeof summary>})=>Promise<void>|void}} JoinOptions */

/** @param {string} rootDir @param {JoinOptions} input */
export async function join(
  rootDir,
  {
    origin,
    reservation,
    vault,
    name,
    mode = 'receive',
    withCurrent = false,
    signal,
    call = remoteAPI(origin, signal),
    ready,
  }
) {
  origin = approvalOrigin(origin);
  const owner = checkedOwner(await call('info', {}));
  signal?.throwIfAborted();
  if (!vault || !['full', 'receive'].includes(mode))
    throw new Error('Missing vault or invalid pairing request.');
  // An interrupted enrollment leaves the same identity available for retry,
  // but never activates automatic pulls or pushes without a signed grant.
  const init = prepareDevice(rootDir, {
    reservation,
    name,
    mode,
    vault,
    rootPublicKey: owner.rootPublicKey,
  });
  const request = proposal(
    owner,
    { ...init.publicDevice, mode },
    withCurrent,
    origin
  );
  const { id, envelope, issuer } = await call('request', {
    device: request.device,
    withCurrent,
  });
  const proof = provePairing(rootDir, request, envelope, issuer);
  const { code, expires } = await call('prove', {
    id,
    signature: proof.signature,
  });
  if (!/^[A-F0-9]{8}$/.test(code)) throw new Error('Invalid pairing code.');
  await ready?.({ code, summary: summary(request) });
  const deadline = Math.min(expires, Date.now() + 300000);
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const { state } = await call('status', { id, secret: proof.secret });
    signal?.throwIfAborted();
    if (state === 'approved') {
      const config = completePairing(rootDir, request);
      if (!config) throw new Error('Missing signed enrollment.');
      return config;
    }
    if (!['pending', 'reviewing', 'verifying'].includes(state))
      throw new Error(
        state === 'denied'
          ? 'Pairing denied.'
          : 'Pairing failed. Check the owner registry before retrying.'
      );
    await delay(2000, undefined, { signal });
  }
  throw new Error('Pairing expired.');
}
