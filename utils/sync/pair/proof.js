import { createPublicKey, randomBytes } from 'node:crypto';
import {
  canonicalJson,
  sha256Hex,
  keyFingerprint,
  encryptBatch,
  generateDeviceIdentity,
  GENESIS_HASH,
  verifyObject,
} from '../crypto.js';

/** @typedef {{rootPublicKey:string,ownerId:string,epoch:number,hash:string}} Owner
 * @typedef {ReturnType<typeof proposal>} Proposal */

/** @param {string} encoded @param {string} type */
function publicKey(encoded, type) {
  const key = createPublicKey({
    key: Buffer.from(encoded, 'base64url'),
    format: 'der',
    type: 'spki',
  });
  if (
    key.asymmetricKeyType !== type ||
    key.export({ format: 'der', type: 'spki' }).toString('base64url') !==
      encoded
  )
    throw new Error('Invalid device key.');
  return encoded;
}

/** @param {Owner} owner */
export function checkedOwner(owner) {
  if (
    !Number.isSafeInteger(owner?.epoch) ||
    owner.epoch < 1 ||
    typeof owner.ownerId !== 'string' ||
    !/^[a-f0-9]{8}$/.test(owner.ownerId) ||
    typeof owner.hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(owner.hash) ||
    typeof owner.rootPublicKey !== 'string'
  )
    throw new Error('Invalid pairing owner.');
  const { ownerId, epoch, hash } = owner;
  const rootPublicKey = publicKey(owner.rootPublicKey, 'ed25519');
  return { ownerId, epoch, hash, rootPublicKey };
}

/** Project only fields the owner will actually sign.
 * @param {Owner} owner @param {any} raw @param {unknown} withCurrent @param {string} origin */
export function proposal(owner, raw, withCurrent, origin) {
  if (
    typeof raw?.name !== 'string' ||
    !raw.name.trim() ||
    raw.name.length > 64 ||
    /[\p{C}\p{Zl}\p{Zp}]/u.test(raw.name) ||
    raw.revokedAt !== null ||
    (raw.mode !== 'full' && raw.mode !== 'receive') ||
    typeof withCurrent !== 'boolean'
  )
    throw new Error('Invalid device details.');
  const ed = publicKey(raw.ed25519PublicKey, 'ed25519');
  const x = publicKey(raw.x25519PublicKey, 'x25519');
  const fingerprint = keyFingerprint(ed);
  if (raw.deviceId !== fingerprint.slice(0, 8))
    throw new Error('Invalid device ID.');
  /** @type {import('../crypto.js').PublicDevice} */
  const device = {
    deviceId: raw.deviceId,
    name: raw.name.trim(),
    mode: raw.mode,
    ed25519PublicKey: ed,
    x25519PublicKey: x,
    fingerprint,
    createdAt: new Date(raw.createdAt).toISOString(),
    revokedAt: null,
  };
  return {
    owner: checkedOwner(owner),
    origin,
    device,
    withCurrent,
  };
}

/** @param {Proposal} request */
export function summary(request) {
  const { device, owner, withCurrent } = request;
  return {
    name: device.name,
    mode: device.mode,
    withCurrent,
    deviceId: device.deviceId,
    fingerprint: sha256Hex(
      canonicalJson([device.ed25519PublicKey, device.x25519PublicKey])
    ).slice(0, 24),
    vault: keyFingerprint(owner.rootPublicKey),
    epoch: owner.epoch,
  };
}

/** Send a fresh challenge to the encryption key. An ephemeral author
 * keeps this proof separate from every enrolled device's vault stream.
 * @param {Proposal} request */
export function challenge(request) {
  const { publicDevice, privateKeys } = generateDeviceIdentity({
    name: 'pair',
  });
  const secret = randomBytes(32).toString('base64url');
  const envelope = encryptBatch({
    header: {
      version: 1,
      deviceId: publicDevice.deviceId,
      epoch: request.owner.epoch,
      seq: 1,
      prevHash: GENESIS_HASH,
      createdAt: new Date().toISOString(),
    },
    payload: {
      kind: 'kyoten-pair-v1',
      request: sha256Hex(canonicalJson(request)),
      secret,
    },
    recipients: [request.device],
    authorPrivateKey: privateKeys.ed25519PrivateKey,
  });
  return { secret, envelope, issuer: publicDevice.ed25519PublicKey };
}

/** @param {Proposal} request @param {string} secret @param {string} signature */
export function checkProof(request, secret, signature) {
  return verifyObject(
    {
      kind: 'kyoten-pair-v1',
      request: sha256Hex(canonicalJson(request)),
      secret,
    },
    signature,
    request.device.ed25519PublicKey
  );
}
