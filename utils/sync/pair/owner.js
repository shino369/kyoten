import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writePrivate } from '../../kyoten/dscc.js';
import { withLock } from '../../task/store.js';
import { canonicalJson } from '../crypto.js';
import { enrollDevice, pairingOwnerState, syncDir } from '../vault.js';

/** @typedef {import('./proof.js').Owner} Owner
 * @typedef {import('./passkey.js').Credential} Credential
 * @typedef {{origin:string,rootPublicKey:string,ownerId:string,generation:string,credential:Credential}} Registration */

export const ownerState = pairingOwnerState;
/** @param {string} rootDir */
const file = (rootDir) => path.join(syncDir(rootDir), 'approver.json');
/** @param {string} rootDir */
export const hasCredential = (rootDir) => fs.existsSync(file(rootDir));
/** @param {string} rootDir @template T @param {()=>T} fn */
function locked(rootDir, fn) {
  const dir = path.join(syncDir(rootDir), 'pair-lock');
  fs.mkdirSync(dir, { recursive: true });
  return withLock(dir, fn, { label: 'Pairing', staleMs: 15 * 60 * 1000 });
}

/** @param {string} rootDir @returns {Registration} */
export function getCredential(rootDir) {
  if (!fs.existsSync(file(rootDir)))
    throw new Error(
      'No passkey registered. Run pair serve with --setup on the owner.'
    );
  return JSON.parse(fs.readFileSync(file(rootDir), 'utf8'));
}

/** @param {string} rootDir @param {Owner} owner @param {string} origin @param {Credential} credential */
export function storeCredential(rootDir, owner, origin, credential) {
  return locked(rootDir, () => {
    if (
      fs.existsSync(file(rootDir)) ||
      canonicalJson(ownerState(rootDir)) !== canonicalJson(owner)
    )
      throw new Error('Owner changed or a passkey is already registered.');
    const saved = {
      origin,
      rootPublicKey: owner.rootPublicKey,
      ownerId: owner.ownerId,
      generation: randomUUID(),
      credential,
    };
    writePrivate(file(rootDir), JSON.stringify(saved));
    return saved;
  });
}

/** @param {string} rootDir */
export function clearCredential(rootDir) {
  if (!hasCredential(rootDir)) throw new Error('No local approval passkey.');
  locked(rootDir, () => fs.rmSync(file(rootDir), { force: true }));
}

/** Verify the local enrollment is unchanged after asynchronous authentication.
 * The vault lock then protects the fresh remote registry check through publication.
 * @param {string} rootDir @param {Owner} owner @param {Registration} saved
 * @param {import('./proof.js').Proposal} request @param {number} counter @param {number} expires */
export function publish(rootDir, owner, saved, request, counter, expires) {
  return locked(rootDir, () => {
    if (
      canonicalJson(getCredential(rootDir)) !== canonicalJson(saved) ||
      saved.rootPublicKey !== owner.rootPublicKey ||
      saved.ownerId !== owner.ownerId ||
      saved.origin !== request.origin ||
      canonicalJson(owner) !== canonicalJson(request.owner)
    )
      throw new Error('Pairing authorization changed.');
    return enrollDevice(rootDir, {
      pubkey: request.device,
      mode: request.device.mode,
      withCurrent: request.withCurrent,
      pairing: {
        owner,
        authorize() {
          if (Date.now() >= expires) throw new Error('Pairing expired.');
          writePrivate(
            file(rootDir),
            JSON.stringify({
              ...saved,
              credential: { ...saved.credential, counter },
            })
          );
        },
      },
    });
  });
}
