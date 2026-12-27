import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { completePairing, pairingQRProof, syncStatus } from '../vault.js';
import { keyFingerprint } from '../crypto.js';
import { prepareDevice } from './client.js';
import { proposal, summary } from './proof.js';

const PREFIX = 'KYT1.';
const TTL = 300000;

/** No network route to the main PC is required. The new PC only reads
 * the vault. It cannot learn a rejection until the user sees it on the phone.
 * @param {string} rootDir
 * @param {{vault:string,name?:string,mode?:string,withCurrent?:boolean,ownerId?:string,rootFingerprint:string,signal?:AbortSignal,
 * reservation?:import('../vault.js').DeviceReservation,
 * ready:(details:{qr:string,summary:ReturnType<typeof summary>})=>void|Promise<void>}} options */
export async function joinByQR(
  rootDir,
  {
    vault,
    name,
    mode = 'receive',
    withCurrent = false,
    ownerId,
    rootFingerprint,
    signal,
    reservation,
    ready,
  }
) {
  const pin = rootFingerprint.replace(/[ -]/g, '').toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(pin))
    throw new Error(
      'Enter the vault fingerprint from the trusted approval page.'
    );
  const init = prepareDevice(rootDir, {
    reservation,
    vault,
    name,
    mode,
    rootFingerprint: pin,
  });
  const { cursors, devices } = syncStatus(rootDir);
  const primary = devices?.find(
    (d) =>
      d.mode === 'full' && !d.revokedAt && (!ownerId || d.deviceId === ownerId)
  );
  if (!primary || !cursors?.registry)
    throw new Error('No matching full owner in the signed registry.');
  const owner = {
    ownerId: primary.deviceId,
    rootPublicKey: init.rootPublicKey,
    ...cursors.registry,
  };
  const request = proposal(
    owner,
    { ...init.publicDevice, mode },
    withCurrent,
    ''
  );
  const { device } = request;
  const expires = Date.now() + TTL;
  const nonce = randomBytes(16).toString('base64url');
  const signature = pairingQRProof(rootDir, request, expires, nonce);
  const data = [
    device.name,
    mode,
    withCurrent,
    device.createdAt,
    device.ed25519PublicKey,
    device.x25519PublicKey,
    expires,
    nonce,
    signature,
  ];
  const qr = PREFIX + Buffer.from(JSON.stringify(data)).toString('base64url');
  await ready({ qr, summary: summary(request) });
  while (Date.now() < expires) {
    signal?.throwIfAborted();
    const config = completePairing(rootDir, request, true);
    if (config) return config;
    await delay(5000, undefined, { signal });
  }
  throw new Error(
    'Pairing expired without a matching signed enrollment. Check the phone and owner registry.'
  );
}

/** Reconstruct the signed content from the owner's verified registry, so a
 * code for a different vault, owner, permission or registry revision fails.
 * @param {string} rootDir @param {import('./proof.js').Owner} owner
 * @param {string} origin @param {string} qr */
export function readQR(rootDir, owner, origin, qr) {
  if (typeof qr !== 'string' || qr.length > 1600 || !qr.startsWith(PREFIX))
    throw new Error('Invalid pairing QR.');
  const data = JSON.parse(
    Buffer.from(qr.slice(PREFIX.length), 'base64url').toString('utf8')
  );
  const [
    name,
    mode,
    withCurrent,
    createdAt,
    ed25519PublicKey,
    x25519PublicKey,
    expires,
    nonce,
    signature,
  ] = data;
  if (
    data.length !== 9 ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now() ||
    expires > Date.now() + TTL + 30000 ||
    typeof signature !== 'string' ||
    typeof nonce !== 'string' ||
    !/^[-\w]{22}$/.test(nonce)
  )
    throw new Error('Invalid or expired pairing QR.');
  const deviceId = keyFingerprint(ed25519PublicKey).slice(0, 8);
  const request = proposal(
    owner,
    {
      name,
      mode,
      deviceId,
      ed25519PublicKey,
      x25519PublicKey,
      createdAt,
      revokedAt: null,
    },
    withCurrent,
    origin
  );
  const digest = pairingQRProof(rootDir, request, expires, nonce, signature);
  return { request, digest, expires };
}
