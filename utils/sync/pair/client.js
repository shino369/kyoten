import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  initSync,
  provePairing,
  completePairing,
  syncDir,
  syncStatus,
} from '../vault.js';
import { approvalOrigin } from './passkey.js';
import { proposal, summary } from './proof.js';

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
        : prior.rootFingerprint !== rootFingerprint) ||
      prior.devices?.some((d) => d.deviceId === prior.config?.deviceId))
  )
    throw new Error('Refusing to replace a configured device.');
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
  return reservation ? reservation.init(options) : initSync(rootDir, options);
}

/** @param {string} origin */
export function remoteAPI(origin) {
  const trusted = approvalOrigin(origin);
  return async (/** @type {string} */ route, /** @type {object} */ body) => {
    const response = await fetch(trusted + '/api/' + route, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-kyoten-pair': 'device',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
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
 * reservation?:import('../vault.js').DeviceReservation,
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
    call = remoteAPI(origin),
    ready,
  }
) {
  origin = approvalOrigin(origin);
  const owner = await call('info', {});
  if (!owner?.rootPublicKey || !vault || !['full', 'receive'].includes(mode))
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
    const { state } = await call('status', { id, secret: proof.secret });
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
    await delay(2000);
  }
  throw new Error('Pairing expired.');
}
