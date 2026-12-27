/** WebAuthn ceremonies run in the owner process. No private credential leaves the authenticator. */
import {
  generateRegistrationOptions,
  generateAuthenticationOptions,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

/** @typedef {{id:string, publicKey:string, counter:number}} Credential */

/** @param {string} input */
export function approvalOrigin(input) {
  const url = new URL(input);
  const local =
    url.protocol === 'http:' && url.hostname === 'localhost' && url.port;
  if (
    (url.origin !== input && url.origin + '/' !== input) ||
    !(
      local ||
      (url.protocol === 'https:' &&
        /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname))
    )
  ) {
    throw new Error(
      'Use the exact HTTPS origin of your Tailscale Serve host, or http://localhost:<port> for local tests.'
    );
  }
  return url.origin;
}

/** @param {string} origin @param {string} label */
export function registration(origin, label) {
  return generateRegistrationOptions({
    rpName: 'Kyoten Memory Sync',
    rpID: new URL(origin).hostname,
    userName: label,
    attestationType: 'none',
    timeout: 120000,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'required',
    },
  });
}

/** @param {string} origin @param {Credential} credential */
export function authentication(origin, credential) {
  return generateAuthenticationOptions({
    rpID: new URL(origin).hostname,
    allowCredentials: [{ id: credential.id }],
    userVerification: 'required',
    timeout: 120000,
  });
}

/** A top-level page only. Check the same client data verified by the library.
 * @param {string} origin @param {string} challenge @param {any} response */
function expected(origin, challenge, response) {
  const data = JSON.parse(
    Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8')
  );
  if (data.crossOrigin || Object.hasOwn(data, 'topOrigin'))
    throw new Error('Embedded passkey request refused.');
  return {
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: new URL(origin).hostname,
    requireUserVerification: true,
  };
}

/** @param {string} origin @param {string} challenge @param {any} response @returns {Promise<Credential>} */
export async function verifyRegistration(origin, challenge, response) {
  const result = await verifyRegistrationResponse({
    ...expected(origin, challenge, response),
    response,
    requireUserPresence: true,
  });
  if (!result.verified) throw new Error('Passkey registration failed.');
  const { id, publicKey, counter } = result.registrationInfo.credential;
  if (response.id !== id) throw new Error('Credential mismatch.');
  return {
    id,
    publicKey: Buffer.from(publicKey).toString('base64url'),
    counter,
  };
}

/** @param {string} origin @param {Credential} saved @param {string} challenge @param {any} response */
export async function verifyApproval(origin, saved, challenge, response) {
  if (response.id !== saved.id) throw new Error('Unregistered passkey.');
  const result = await verifyAuthenticationResponse({
    ...expected(origin, challenge, response),
    response,
    credential: {
      ...saved,
      publicKey: Buffer.from(saved.publicKey, 'base64url'),
    },
  });
  if (!result.verified) throw new Error('Invalid passkey assertion.');
  return result.authenticationInfo.newCounter;
}
