import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { keyFingerprint } from '../crypto.js';
import {
  approvalOrigin,
  registration,
  authentication,
  verifyRegistration,
  verifyApproval,
} from './passkey.js';
import {
  hasCredential,
  getCredential,
  ownerState,
  publish,
  storeCredential,
} from './owner.js';
import { proposal, challenge, checkProof, summary } from './proof.js';
import { readQR } from './qr.js';

export const LIFETIME = 5 * 60_000;
const PROOF_WINDOW = 60_000;
/** @param {string|undefined} expected @param {unknown} supplied */
function matches(expected, supplied) {
  if (!expected || typeof supplied !== 'string') return false;
  const value = Buffer.from(supplied);
  const target = Buffer.from(expected);
  return value.length === target.length && timingSafeEqual(value, target);
}
const code = (size = 4) => randomBytes(size).toString('hex').toUpperCase();
/** @param {string} input */
const normalize = (input) => String(input).toUpperCase().replace(/[ -]/g, '');
/** @typedef {{request:import('./proof.js').Proposal,secret:string,expires:number,code:string,state:string,
 * ticket?:string, challenge?:string,saved?:import('./owner.js').Registration}} Pending */

/** No root material or raw vault URLs cross the HTTP boundary.
 * @param {string} rootDir
 * @param {{origin:string,setup?:boolean,confirm?:(fingerprint:string,signal:AbortSignal)=>Promise<boolean>}} options */
export function createController(rootDir, { origin, setup = false, confirm }) {
  origin = approvalOrigin(origin);
  const initial = ownerState(rootDir);
  const setupCode = setup ? code(10) : '';
  const deadline = Date.now() + LIFETIME;
  let registering = setup;
  let started = false;
  let registrationChallenge = '';
  function credential() {
    const saved = getCredential(rootDir);
    if (
      saved.origin !== origin ||
      saved.ownerId !== initial.ownerId ||
      saved.rootPublicKey !== initial.rootPublicKey
    )
      throw new Error('Passkey does not match this origin or vault.');
    return saved;
  }
  if (setup) {
    if (hasCredential(rootDir))
      throw new Error(
        'Passkey already registered. Reset it locally before replacing it.'
      );
  } else credential();
  /** @type {Map<string,Pending>} */
  const pending = new Map();
  let windowEnd = 0,
    attempts = 0;
  let requestWindow = 0,
    requests = 0;
  /** @param {string} route @param {any} body @returns {Promise<any>} */
  async function call(route, body) {
    const now = Date.now();
    for (const [id, item] of pending)
      if (now >= item.expires) pending.delete(id);
    if (route === 'page')
      return {
        setup: registering,
        vault: keyFingerprint(initial.rootPublicKey),
        ownerId: initial.ownerId,
      };
    if (route === 'register' || route === 'review') {
      if (now >= windowEnd) {
        windowEnd = now + 60000;
        attempts = 0;
      }
      if (++attempts > 10) throw new Error('Too many attempts.');
    }
    if (registering) {
      if (now >= deadline) throw new Error('Setup expired.');
      if (
        route === 'register' &&
        !started &&
        matches(setupCode, normalize(body.code))
      ) {
        started = true;
        const options = await registration(
          origin,
          'Kyoten ' + keyFingerprint(initial.rootPublicKey)
        );
        registrationChallenge = options.challenge;
        return options;
      }
      if (
        route === 'finish' &&
        registrationChallenge &&
        matches(setupCode, normalize(body.code))
      ) {
        const step = registrationChallenge;
        registrationChallenge = '';
        const key = await verifyRegistration(origin, step, body.response);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Setup expired.');
        if (
          !(await confirm?.(
            key.id.slice(-10),
            AbortSignal.timeout(remaining)
          )) ||
          Date.now() >= deadline
        )
          throw new Error('Owner confirmation required.');
        storeCredential(rootDir, initial, origin, key);
        registering = false;
        return { state: 'registered' };
      }
      throw new Error('Passkey setup required.');
    }
    if (route === 'status') {
      const item = pending.get(body.id);
      if (!item || !matches(item.secret, body.secret))
        throw new Error('Unknown pairing request.');
      return { state: item.state };
    }
    if (route === 'info' || route === 'request') {
      if (route === 'request') {
        if (now >= requestWindow) {
          requests = 0;
          requestWindow = now + PROOF_WINDOW;
        }
        if (++requests > 16) throw new Error('Too many requests.');
        // Reserve capacity for scanned QR codes even if all direct clients
        // finish their key proofs. Never evict a previously reviewed QR.
        const items = [...pending.values()];
        if (
          items.length >= 16 ||
          items.filter((p) => p.state === 'unproven').length >= 8 ||
          items.filter((p) => p.state === 'unproven' || p.code).length >= 12
        )
          throw new Error('Pairing inbox full.');
      }
      credential();
      const owner = ownerState(rootDir);
      if (route === 'info') return owner;
      const request = proposal(owner, body.device, body.withCurrent, origin);
      const { envelope, issuer, secret } = challenge(request);
      const id = randomUUID();
      pending.set(id, {
        request,
        secret,
        state: 'unproven',
        expires: now + PROOF_WINDOW,
        code: '',
      });
      return { id, envelope, issuer };
    }
    if (route === 'prove') {
      const item = pending.get(body.id);
      if (
        !item ||
        item.state !== 'unproven' ||
        !checkProof(item.request, item.secret, body.signature)
      )
        throw new Error('Device proof rejected.');
      item.state = 'pending';
      item.expires = now + LIFETIME;
      do {
        item.code = code();
      } while (
        [...pending.values()].some((p) => p !== item && p.code === item.code)
      );
      return { code: item.code, expires: item.expires };
    }
    if (route === 'review') {
      let item;
      if (body.qr !== undefined) {
        const { request, digest, expires } = readQR(
          rootDir,
          ownerState(rootDir),
          origin,
          body.qr
        );
        if (pending.has(digest) || pending.size >= 16)
          throw new Error('Already processed or busy.');
        item = /** @type {Pending} */ ({
          request,
          secret: randomUUID(),
          expires,
          state: 'pending',
          code: '',
        });
        pending.set(digest, item);
      } else
        item = [...pending.values()].find(
          (p) => p.state === 'pending' && p.code === normalize(body.code)
        );
      if (!item) throw new Error('Unknown or expired code.');
      item.state = 'reviewing';
      item.saved = credential();
      const options = await authentication(origin, item.saved.credential);
      item.ticket = randomUUID();
      item.challenge = options.challenge;
      return {
        id: item.ticket,
        summary: summary(item.request),
        expires: item.expires,
        options,
      };
    }
    if (route === 'decide') {
      const item = [...pending.values()].find(
        (p) => p.state === 'reviewing' && matches(p.ticket, body.id)
      );
      if (!item?.challenge || !item.saved) throw new Error('Approval expired.');
      if (body.action === 'deny') {
        item.state = 'denied';
        return { state: item.state };
      }
      if (
        body.action !== 'approve' ||
        (item.request.device.mode === 'full' && body.confirmFull !== true)
      )
        throw new Error('Confirm full access.');
      // Consume before async verification. Only the stored proposal can be signed.
      item.state = 'verifying';
      try {
        const counter = await verifyApproval(
          origin,
          item.saved.credential,
          item.challenge,
          body.response
        );
        publish(
          rootDir,
          item.request.owner,
          item.saved,
          item.request,
          counter,
          item.expires
        );
        item.state = 'approved';
        return { state: item.state };
      } catch {
        item.state = 'failed';
        throw new Error(
          'Approval failed. Check the signed registry before retrying.'
        );
      }
    }
    throw new Error('Unknown pairing operation.');
  }
  return { setupCode, call };
}
