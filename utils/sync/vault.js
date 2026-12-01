/**
 * Track 1 (`pnpm sync`): Zero-Trust E2EE Git Vault.
 *
 * Enforces the three-plane separation:
 * - Plane 1 (Code/Harness): never synced here (Git + signed commits only).
 * - Plane 2 (Memory & Persona): per-device signed, compartmentalized E2EE
 *   op-logs (`personal`, `home-private`, `work`) with secret refusal and
 *   receive-side instruction quarantine (`memory/inbox.jsonl`).
 * - Plane 3 (Machine-local): `machine` notes, API keys, `memory/config.json`,
 *   extraction state, and `memory/sync/identity.json` never leave the host.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshAfterWrite } from '../memory/context.js';
import { injectionsIn, looksLikeInstruction } from '../memory/instructions.js';
import {
  PERSONA_KEYS,
  agentPersonaFile,
  normalizePersonalization,
  personaFromMarkdown,
  readPersonalization,
  storedPersona,
  syncPersonaFile,
  writePersonalization,
} from '../memory/personalize.js';
import { appendInbox } from '../memory/queue.js';
import { repoIdentity } from '../memory/repo.js';
import { takeSnapshot } from '../memory/snapshot.js';
import {
  MemoryError,
  assertNoSecrets,
  compareHlc,
  formatHlc,
  loadNotes,
  maxHlcFromOps,
  memoryDir,
  mergeSyncedOps,
  nextHlc,
  normalizeInput,
  parseHlc,
  readJsonOrNull,
  readLog,
} from '../memory/store.js';
import { findSecrets } from '../redact.js';
import { crossSpawn } from '../spawn.js';
import { readIfExists, writeFileAtomic } from '../task/store.js';
import {
  GENESIS_HASH,
  canonicalJson,
  createRootRotation,
  decryptBatch,
  decryptRootKeyBackup,
  deriveEd25519PublicKey,
  deriveX25519PublicKey,
  encryptBatch,
  encryptRootKeyBackup,
  generateDeviceIdentity,
  generateRootKeyPair,
  keyFingerprint,
  sha256Hex,
  signRegistry,
  verifyBatchEnvelope,
  verifyRegistry,
  verifyRegistryChain,
} from './crypto.js';

export const SYNC_SUBDIR = 'sync';
export const SYNC_MODES = /** @type {const} */ (['full', 'receive', 'off']);
export const ENROLLED_MODES = /** @type {const} */ (['full', 'receive']);
export const COMPARTMENTS = /** @type {const} */ ([
  'personal',
  'home-private',
  'work',
]);
export const ZONES = /** @type {const} */ (['personal', 'work']);
/** Maximum future wall-clock skew accepted from a remote peer's HLC (24h). */
export const MAX_HLC_SKEW_MS = 24 * 60 * 60 * 1000;

const DEVICES_FILE = 'devices.json';
const DEVICES_SIG_FILE = 'devices.json.sig';
const OPS_DIR = 'ops';
const BATCH_FILE_RE = /^(\d+)-([a-z-]+)\.enc\.json$/;
const LEGACY_ID_RE = /^([mt])([1-9]\d*)$/;
const V2_ID_RE = /^([mt])-([0-9a-f]{4,8})-([1-9]\d*)$/;

/**
 * @typedef {typeof SYNC_MODES[number]} SyncMode
 * @typedef {typeof ENROLLED_MODES[number]} EnrolledMode
 * @typedef {typeof COMPARTMENTS[number]} Compartment
 * @typedef {typeof ZONES[number]} DeviceZone
 * @typedef {import('./crypto.js').PublicDevice} PublicDevice
 * @typedef {import('./crypto.js').DevicePrivateKeys} DevicePrivateKeys
 * @typedef {import('../memory/store.js').Op} Op
 * @typedef {import('../spawn.js').Spawn} Spawn
 *
 * @typedef {object} SyncConfig
 * @property {number} version
 * @property {string} deviceId
 * @property {string} name
 * @property {DeviceZone} zone
 * @property {SyncMode} mode
 * @property {string} vault
 * @property {string[]} compartments
 * @property {string[]} repoAllowlist
 * @property {string} rootPublicKey
 *
 * @typedef {object} SyncIdentity
 * @property {string} deviceId
 * @property {string} ed25519PrivateKey
 * @property {string} x25519PrivateKey
 * @property {string | null} rootPrivateKey
 *
 * @typedef {{ seq: number, lastHash: string }} StreamCursor
 * @typedef {{ epoch: number, hash: string }} RegistryWatermark
 *
 * @typedef {object} SyncCursors
 * @property {number} pushedLogOps
 * @property {string[]} [pushedOpIds]
 * @property {string | null} lastHlc
 * @property {RegistryWatermark | null} [registry]
 * @property {Record<string, string>} pushedArtifacts
 * @property {Record<string, StreamCursor>} pushed
 * @property {Record<string, StreamCursor>} pulled
 *
 * @typedef {{ version: number, epoch: number, updatedAt: string, rootHistory?: import('./crypto.js').RootRotation[], devices: PublicDevice[] }} DeviceRegistry
 */

export class SyncError extends Error {
  /**
   * @param {string} message
   * @param {string} [fix]
   */
  constructor(message, fix) {
    super(fix ? `${message}\nFix: ${fix}` : message);
    this.name = 'SyncError';
    this.fix = fix;
  }
}

/** @param {string} rootDir */
export const syncDir = (rootDir) => path.join(memoryDir(rootDir), SYNC_SUBDIR);
/** @param {string} rootDir */
const vaultDir = (rootDir) => path.join(syncDir(rootDir), 'vault');
/** @param {string} rootDir */
const configFile = (rootDir) => path.join(syncDir(rootDir), 'config.json');
/** @param {string} rootDir */
const identityFile = (rootDir) => path.join(syncDir(rootDir), 'identity.json');
/** @param {string} rootDir */
const cursorsFile = (rootDir) => path.join(syncDir(rootDir), 'cursors.json');
/** @param {string} rootDir */
const pubFile = (rootDir) => path.join(syncDir(rootDir), 'device-pub.json');
/** @param {string} rootDir */
const pendingRotationFile = (rootDir) =>
  path.join(syncDir(rootDir), 'pending-root-rotation.json');

/** @param {DeviceRegistry} registry */
const computeRegistryHash = (registry) => sha256Hex(canonicalJson(registry));

/**
 * Best-effort read-only MDM presence hint (suggests `receive` mode on managed machines).
 *
 * @param {{ platform?: NodeJS.Platform, existsSync?: (p: string) => boolean, env?: NodeJS.ProcessEnv }} [deps]
 * @returns {boolean}
 */
export function detectMdmHint({
  platform = process.platform,
  existsSync = fs.existsSync,
  env = process.env,
} = {}) {
  if (env.KYOTEN_MDM_HINT === '1') return true;
  if (env.KYOTEN_MDM_HINT === '0') return false;
  if (platform === 'darwin') {
    return (
      existsSync('/Library/Application Support/Jamf') ||
      existsSync('/Library/Application Support/Netskope') ||
      existsSync('/Library/Managed Preferences')
    );
  }
  if (platform === 'win32') {
    const programData = env.ProgramData ?? 'C:\\ProgramData';
    return (
      existsSync(path.join(programData, 'CrowdStrike')) ||
      existsSync(path.join(programData, 'Netskope'))
    );
  }
  return false;
}

/**
 * @param {string[]} values
 * @returns {string[]}
 */
function normalizeCompartments(values) {
  const unique = [...new Set(values.map((v) => v.trim()).filter(Boolean))];
  if (unique.length === 0) {
    throw new SyncError(
      'At least one compartment is required.',
      `Specify --compartments ${COMPARTMENTS.join(',')}`
    );
  }
  for (const c of unique) {
    if (!COMPARTMENTS.includes(/** @type {any} */ (c))) {
      throw new SyncError(
        `Unknown compartment "${c}".`,
        `Use a comma-separated subset of: ${COMPARTMENTS.join(', ')}`
      );
    }
  }
  return unique;
}

/**
 * @param {string} mode
 * @returns {SyncMode}
 */
function assertMode(mode) {
  if (!SYNC_MODES.includes(/** @type {any} */ (mode))) {
    throw new SyncError(
      `Unknown sync mode "${mode}".`,
      `Use one of: ${SYNC_MODES.join(', ')}`
    );
  }
  return /** @type {SyncMode} */ (mode);
}

/**
 * @param {string} mode
 * @returns {EnrolledMode}
 */
function assertEnrolledMode(mode) {
  if (!ENROLLED_MODES.includes(/** @type {any} */ (mode))) {
    throw new SyncError(
      `Unknown enrolled device mode "${mode}".`,
      `Use one of: ${ENROLLED_MODES.join(', ')}`
    );
  }
  return /** @type {EnrolledMode} */ (mode);
}

/**
 * @param {string} zone
 * @returns {DeviceZone}
 */
function assertZone(zone) {
  if (!ZONES.includes(/** @type {any} */ (zone))) {
    throw new SyncError(
      `Unknown device zone "${zone}".`,
      `Use one of: ${ZONES.join(', ')}`
    );
  }
  return /** @type {DeviceZone} */ (zone);
}

/**
 * Zone-to-compartment policy: work-zone devices may never hold or receive
 * the `home-private` compartment.
 *
 * @param {string} zone
 * @param {string} compartment
 * @returns {boolean}
 */
function isCompartmentAllowedForZone(zone, compartment) {
  if (zone === 'work' && compartment === 'home-private') return false;
  return COMPARTMENTS.includes(/** @type {any} */ (compartment));
}

/**
 * @param {DeviceZone} zone
 * @param {string[]} compartments
 */
function assertZoneCompartments(zone, compartments) {
  for (const comp of compartments) {
    if (!isCompartmentAllowedForZone(zone, comp)) {
      throw new SyncError(
        `Compartment "${comp}" is not allowed for devices in the "${zone}" zone.`,
        'Grant "home-private" only to devices in the "personal" zone.'
      );
    }
  }
}

/**
 * Scopes allowed inside each compartment.
 *
 * @param {string} compartment
 * @returns {Set<string>}
 */
function allowedScopesForCompartment(compartment) {
  if (compartment === 'personal') return new Set(['user']);
  if (compartment === 'home-private') return new Set(['repo']);
  if (compartment === 'work') return new Set(['user', 'repo']);
  return new Set();
}

/**
 * Check that a created note id (`add` op) is a v2 id bound to `peerId`.
 *
 * @param {unknown} id
 * @param {string} peerId
 * @returns {boolean}
 */
function isNoteIdOwnedByPeer(id, peerId) {
  if (typeof id !== 'string') return false;
  const m = V2_ID_RE.exec(id);
  if (!m) return false;
  return peerId.startsWith(m[2]);
}

/**
 * Clamp a remote op's HLC to `now + MAX_HLC_SKEW_MS` and bind its node id to `peerId`
 * so a malicious or broken peer cannot inject an eternally-winning future timestamp.
 *
 * @param {unknown} rawHlc
 * @param {unknown} rawAt
 * @param {string} peerId
 * @param {Date} now
 * @returns {string}
 */
function clampRemoteHlc(rawHlc, rawAt, peerId, now) {
  const maxMs = now.getTime() + MAX_HLC_SKEW_MS;
  const parsed = parseHlc(rawHlc);
  if (parsed) {
    if (parsed.ms > maxMs) {
      return formatHlc(maxMs, 0, peerId);
    }
    return formatHlc(parsed.ms, parsed.counter, peerId);
  }
  const atMs = typeof rawAt === 'string' ? Date.parse(rawAt) : NaN;
  const ms = Number.isFinite(atMs)
    ? Math.min(Math.max(0, atMs), maxMs)
    : now.getTime();
  return formatHlc(ms, 0, peerId);
}

/**
 * Run a git command against the vault repo (or target path), failing clearly on error.
 *
 * @param {Spawn} run
 * @param {string[]} args
 * @param {{ cwd?: string, allowFail?: boolean }} [options]
 */
function git(run, args, { cwd, allowFail = false } = {}) {
  const res = run('git', args, {
    cwd,
    encoding: 'utf-8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new SyncError(`Failed to run git: ${res.error.message}`);
  }
  if (!allowFail && res.status !== 0) {
    const stderr = String(res.stderr ?? '').trim();
    const stdout = String(res.stdout ?? '').trim();
    throw new SyncError(
      `git ${args.join(' ')} failed (${res.status}): ${stderr || stdout}`
    );
  }
  return {
    status: res.status ?? 0,
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  };
}

const GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=kyoten-sync',
  '-c',
  'user.email=sync@kyoten.local',
  '-c',
  'commit.gpgsign=false',
];

/**
 * @param {Spawn} run
 * @param {string} vDir
 * @param {string} message
 * @param {{ pushIfClean?: boolean, maxRetries?: number }} [options]
 */
function gitCommitAndPush(
  run,
  vDir,
  message,
  { pushIfClean = false, maxRetries = 3 } = {}
) {
  git(run, ['-C', vDir, 'add', '-A']);
  const diff = git(run, ['-C', vDir, 'status', '--porcelain']);
  const hasChanges = Boolean(diff.stdout.trim());
  if (!hasChanges && !pushIfClean) return false;
  if (hasChanges) {
    git(run, [
      '-C',
      vDir,
      ...GIT_IDENTITY_ARGS,
      'commit',
      '-q',
      '--no-gpg-sign',
      '-m',
      message,
    ]);
  }
  const remotes = git(run, ['-C', vDir, 'remote']).stdout.trim();
  if (!remotes) return true;
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const pushRes = git(run, ['-C', vDir, 'push', '-q', 'origin', 'HEAD'], {
      allowFail: true,
    });
    if (pushRes.status === 0) return true;
    const msg = pushRes.stderr.trim() || pushRes.stdout.trim();
    const isNonFastForward = /rejected|non-fast-forward|fetch first/i.test(msg);
    if (!isNonFastForward || attempt === maxRetries) {
      throw new SyncError(
        `git -C ${vDir} push -q origin HEAD failed (${pushRes.status}): ${msg}`
      );
    }
    git(run, ['-C', vDir, 'fetch', '-q', 'origin']);
    const rebaseRes = git(
      run,
      ['-C', vDir, ...GIT_IDENTITY_ARGS, 'rebase', '-q', 'FETCH_HEAD'],
      { allowFail: true }
    );
    if (rebaseRes.status !== 0) {
      git(run, ['-C', vDir, 'rebase', '--abort'], { allowFail: true });
      throw new SyncError(
        `Concurrent push conflict in vault: ${rebaseRes.stderr.trim() || rebaseRes.stdout.trim()}`
      );
    }
  }
  /* c8 ignore next - loop either returns or throws on final attempt */
  return true;
}

/**
 * Pull latest commits if `origin` has an upstream branch (empty remote repos stay clean).
 * Uses `--rebase` so an interrupted local commit on a per-device path never wedges sync.
 *
 * @param {Spawn} run
 * @param {string} vDir
 */
function gitPullIfReady(run, vDir) {
  const remotes = git(run, ['-C', vDir, 'remote']).stdout.trim();
  if (!remotes) return;
  const ls = git(run, ['-C', vDir, 'ls-remote', '--heads', 'origin'], {
    allowFail: true,
  });
  if (ls.status !== 0 || !ls.stdout.trim()) return;
  const pullRes = git(
    run,
    [
      '-C',
      vDir,
      ...GIT_IDENTITY_ARGS,
      'pull',
      '-q',
      '--rebase',
      'origin',
      'HEAD',
    ],
    { allowFail: true }
  );
  if (pullRes.status !== 0) {
    git(run, ['-C', vDir, 'rebase', '--abort'], { allowFail: true });
    throw new SyncError(
      `git -C ${vDir} pull -q --rebase origin HEAD failed (${pullRes.status}): ${pullRes.stderr.trim() || pullRes.stdout.trim()}`
    );
  }
}

/** @param {string} rootDir @returns {SyncConfig} */
export function readSyncConfig(rootDir) {
  const cfg = /** @type {SyncConfig | null} */ (
    readJsonOrNull(configFile(rootDir))
  );
  if (!cfg || typeof cfg.deviceId !== 'string') {
    throw new SyncError(
      'Sync is not initialized in this workspace.',
      'Run pnpm sync init --vault <git-url-or-path>'
    );
  }
  return cfg;
}

/** @param {string} rootDir @returns {SyncIdentity} */
function readIdentity(rootDir) {
  const id = /** @type {SyncIdentity | null} */ (
    readJsonOrNull(identityFile(rootDir))
  );
  if (!id || typeof id.ed25519PrivateKey !== 'string') {
    throw new SyncError(
      'Sync device identity is missing.',
      'Run pnpm sync init --vault <git-url-or-path>'
    );
  }
  return id;
}

/** @param {string} rootDir @returns {SyncCursors} */
function readCursors(rootDir) {
  const data = /** @type {SyncCursors | null} */ (
    readJsonOrNull(cursorsFile(rootDir))
  );
  if (data && typeof data === 'object') {
    const reg =
      data.registry &&
      Number.isInteger(data.registry.epoch) &&
      data.registry.epoch >= 1 &&
      typeof data.registry.hash === 'string' &&
      data.registry.hash.length === 64
        ? { epoch: data.registry.epoch, hash: data.registry.hash }
        : null;
    return {
      pushedLogOps: Number.isInteger(data.pushedLogOps) ? data.pushedLogOps : 0,
      pushedOpIds: Array.isArray(data.pushedOpIds)
        ? data.pushedOpIds.filter((id) => typeof id === 'string')
        : undefined,
      lastHlc:
        typeof data.lastHlc === 'string' && parseHlc(data.lastHlc)
          ? data.lastHlc
          : null,
      registry: reg,
      pushedArtifacts: data.pushedArtifacts ?? {},
      pushed: data.pushed ?? {},
      pulled: data.pulled ?? {},
    };
  }
  return {
    pushedLogOps: 0,
    pushedOpIds: [],
    lastHlc: null,
    registry: null,
    pushedArtifacts: {},
    pushed: {},
    pulled: {},
  };
}

/**
 * Load and verify `devices.json` + `devices.json.sig`, enforcing monotonic
 * registry epoch/hash anti-rollback, following any dual-signed `rootHistory`
 * key rotations, and preserving pending local root rotation keys.
 *
 * @param {string} rootDir
 * @param {string} vDir
 * @param {SyncConfig} config
 * @returns {{ registry: DeviceRegistry, rootPublicKey: string, rotated: boolean, registryState: RegistryWatermark }}
 */
function loadVerifiedRegistry(rootDir, vDir, config) {
  const registry = /** @type {DeviceRegistry | null} */ (
    readJsonOrNull(path.join(vDir, DEVICES_FILE))
  );
  const sig = readJsonOrNull(path.join(vDir, DEVICES_SIG_FILE));
  if (
    !registry ||
    !Array.isArray(registry.devices) ||
    !Number.isInteger(registry.epoch) ||
    registry.epoch < 1
  ) {
    throw new SyncError('Vault registry devices.json is missing or invalid.');
  }
  const verified = verifyRegistryChain(registry, sig, config.rootPublicKey);
  if (!verified.valid || !verified.currentRootPublicKey) {
    throw new SyncError(
      'Vault registry signature check failed (devices.json.sig does not match pinned root key or valid rotation chain).'
    );
  }
  const hash = computeRegistryHash(registry);
  const cursors = readCursors(rootDir);
  if (cursors.registry) {
    if (registry.epoch < cursors.registry.epoch) {
      throw new SyncError(
        `Vault registry rollback detected: epoch ${registry.epoch} is lower than last seen epoch ${cursors.registry.epoch}.`
      );
    }
    if (
      registry.epoch === cursors.registry.epoch &&
      hash !== cursors.registry.hash
    ) {
      throw new SyncError(
        `Vault registry equivocation detected at epoch ${registry.epoch}: digest mismatch.`
      );
    }
  }
  const registryState = { epoch: registry.epoch, hash };
  if (!cursors.registry || registry.epoch > cursors.registry.epoch) {
    writeJson(cursorsFile(rootDir), { ...cursors, registry: registryState });
  }
  if (verified.rotated) {
    config.rootPublicKey = verified.currentRootPublicKey;
    writeJson(configFile(rootDir), config);
    const id = /** @type {SyncIdentity | null} */ (
      readJsonOrNull(identityFile(rootDir))
    );
    if (id && id.rootPrivateKey) {
      let matches = false;
      try {
        matches =
          deriveEd25519PublicKey(id.rootPrivateKey) ===
          verified.currentRootPublicKey;
      } catch {
        matches = false;
      }
      if (!matches) {
        const pending = /** @type {any} */ (
          readJsonOrNull(pendingRotationFile(rootDir))
        );
        let pendingMatches = false;
        if (
          pending &&
          typeof pending.newRootPrivateKey === 'string' &&
          pending.newRootPublicKey === verified.currentRootPublicKey
        ) {
          try {
            pendingMatches =
              deriveEd25519PublicKey(pending.newRootPrivateKey) ===
              verified.currentRootPublicKey;
          } catch {
            pendingMatches = false;
          }
        }
        if (pendingMatches) {
          writeJson(
            identityFile(rootDir),
            { ...id, rootPrivateKey: pending.newRootPrivateKey },
            true
          );
        } else {
          writeJson(
            identityFile(rootDir),
            { ...id, rootPrivateKey: null },
            true
          );
        }
      }
    }
  }
  return {
    registry,
    rootPublicKey: verified.currentRootPublicKey,
    rotated: verified.rotated,
    registryState,
  };
}

/**
 * Remove `pending-root-rotation.json` once its rotation has been adopted and
 * pushed to the vault (or superseded by a higher registry epoch), so a later
 * `rotateRootKey` cannot replay a stale registry.
 *
 * @param {string} rootDir
 * @param {string} currentRootPublicKey
 * @param {number} currentEpoch
 */
function clearSupersededPendingRotation(
  rootDir,
  currentRootPublicKey,
  currentEpoch
) {
  const pendingPath = pendingRotationFile(rootDir);
  const pending = /** @type {any} */ (readJsonOrNull(pendingPath));
  if (!pending) return;
  const pendingEpoch = Number(pending.epoch ?? pending.registry?.epoch ?? 0);
  if (
    (pendingEpoch > 0 && currentEpoch > pendingEpoch) ||
    (pendingEpoch > 0 &&
      currentEpoch === pendingEpoch &&
      pending.newRootPublicKey === currentRootPublicKey)
  ) {
    fs.rmSync(pendingPath, { force: true });
  }
}

/**
 * Write JSON atomically. When `restrictMode` is true, creates the temp file
 * directly with mode `0600` BEFORE writing key material so secrets are never
 * exposed with default umask permissions.
 *
 * @param {string} file
 * @param {unknown} data
 * @param {boolean} [restrictMode]
 */
function writeJson(file, data, restrictMode = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  if (!restrictMode) {
    writeFileAtomic(file, content);
    return;
  }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf-8', mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmp, 0o600);
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Initialize `pnpm sync` for this workspace: generates Ed25519/X25519 device
 * keys (or preserves an existing local device identity and root key on re-init),
 * clones/opens the E2EE Git vault, and either creates a dedicated root-signed
 * `devices.json` (first owner machine with `--bootstrap`) or verifies an
 * existing vault against `--root-key` / `--root-fingerprint` (or the already
 * pinned local root key on re-init; TOFU only with explicit `--trust-vault-root`).
 *
 * @param {string} rootDir
 * @param {{
 *   vault: string,
 *   name?: string,
 *   zone?: string,
 *   mode?: string,
 *   compartments?: string[],
 *   repoAllowlist?: string[],
 *   rootPublicKey?: string,
 *   rootFingerprint?: string,
 *   trustVaultRoot?: boolean,
 *   bootstrap?: boolean,
 *   newDevice?: boolean,
 *   force?: boolean,
 *   now?: Date,
 *   run?: Spawn,
 *   mdmHint?: boolean,
 * }} options
 */
export function initSync(
  rootDir,
  {
    vault,
    name,
    zone,
    mode,
    compartments,
    repoAllowlist,
    rootPublicKey,
    rootFingerprint,
    trustVaultRoot = false,
    bootstrap = false,
    newDevice = false,
    force = false,
    now = new Date(),
    run = crossSpawn(),
    mdmHint = detectMdmHint(),
  }
) {
  if (typeof vault !== 'string' || !vault.trim()) {
    throw new SyncError(
      'Vault repository URL or path is required.',
      'Pass --vault <git-url-or-path>'
    );
  }

  const rawExistingIdentity = /** @type {SyncIdentity | null} */ (
    readJsonOrNull(identityFile(rootDir))
  );
  const existingIdentity =
    rawExistingIdentity &&
    typeof rawExistingIdentity.deviceId === 'string' &&
    typeof rawExistingIdentity.ed25519PrivateKey === 'string' &&
    typeof rawExistingIdentity.x25519PrivateKey === 'string'
      ? rawExistingIdentity
      : null;
  const rawExistingConfig = /** @type {SyncConfig | null} */ (
    readJsonOrNull(configFile(rootDir))
  );
  const existingConfig =
    rawExistingConfig && typeof rawExistingConfig.deviceId === 'string'
      ? rawExistingConfig
      : null;
  const existingPub = /** @type {PublicDevice | null} */ (
    readJsonOrNull(pubFile(rootDir))
  );
  const existingCursors = existingIdentity ? readCursors(rootDir) : null;

  if (existingIdentity && (newDevice || bootstrap) && !force) {
    throw new SyncError(
      'Sync is already initialized on this machine. Re-run with --force to create a new device identity.',
      'Omit --new-device/--bootstrap to update the vault config while preserving your device identity and root key, or pass --force after backing up the root key.'
    );
  }
  const replacingIdentity =
    !existingIdentity || Boolean(force && (newDevice || bootstrap));

  const effectiveName =
    name ??
    (!replacingIdentity && existingConfig?.name
      ? existingConfig.name
      : os.hostname() || 'kyoten-host');
  const validZone = assertZone(
    zone ??
      (!replacingIdentity && existingConfig?.zone
        ? existingConfig.zone
        : 'personal')
  );
  const resolvedMode = assertMode(
    mode ??
      (!replacingIdentity && existingConfig?.mode
        ? existingConfig.mode
        : mdmHint
          ? 'receive'
          : validZone === 'work'
            ? 'receive'
            : 'full')
  );
  const resolvedCompartments = normalizeCompartments(
    compartments ??
      (!replacingIdentity && existingConfig?.compartments
        ? existingConfig.compartments
        : validZone === 'work'
          ? ['personal']
          : ['personal', 'home-private'])
  );
  const resolvedRepoAllowlist =
    repoAllowlist ??
    (!replacingIdentity && Array.isArray(existingConfig?.repoAllowlist)
      ? existingConfig.repoAllowlist
      : []);
  assertZoneCompartments(validZone, resolvedCompartments);

  /** @type {PublicDevice} */
  let publicDevice;
  /** @type {DevicePrivateKeys} */
  let privateKeys;
  if (replacingIdentity) {
    const generated = generateDeviceIdentity({
      name: effectiveName,
      zone: validZone,
      mode: resolvedMode === 'full' ? 'full' : 'receive',
      compartments: resolvedCompartments,
      now,
    });
    publicDevice = generated.publicDevice;
    privateKeys = generated.privateKeys;
  } else {
    const ed25519PublicKey = deriveEd25519PublicKey(
      existingIdentity.ed25519PrivateKey
    );
    const x25519PublicKey = deriveX25519PublicKey(
      existingIdentity.x25519PrivateKey
    );
    publicDevice = {
      deviceId: existingIdentity.deviceId,
      name: effectiveName.trim(),
      zone: validZone,
      mode: resolvedMode === 'full' ? 'full' : 'receive',
      compartments: [...resolvedCompartments],
      ed25519PublicKey,
      x25519PublicKey,
      fingerprint: keyFingerprint(ed25519PublicKey),
      createdAt:
        typeof existingPub?.createdAt === 'string' && existingPub.createdAt
          ? existingPub.createdAt
          : now.toISOString(),
      revokedAt: existingPub?.revokedAt ?? null,
    };
    privateKeys = {
      ed25519PrivateKey: existingIdentity.ed25519PrivateKey,
      x25519PrivateKey: existingIdentity.x25519PrivateKey,
    };
  }

  const vDir = vaultDir(rootDir);
  fs.mkdirSync(path.dirname(vDir), { recursive: true });
  const stagingDir = path.join(
    path.dirname(vDir),
    `vault.staging.${process.pid}.${Date.now()}`
  );
  fs.rmSync(stagingDir, { recursive: true, force: true });

  const resolvedVault =
    fs.existsSync(vault) && path.isAbsolute(vault)
      ? vault
      : vault.startsWith('.') || fs.existsSync(path.resolve(rootDir, vault))
        ? path.resolve(rootDir, vault)
        : vault;

  let isOwner = false;
  let trustedOnFirstUse = false;
  let pinnedRootKey = '';
  /** @type {string | null} */
  let rootPrivateKey = null;
  /** @type {RegistryWatermark | null} */
  let initialRegistryState = null;
  let preserveCursors = false;

  try {
    git(run, ['clone', '-q', resolvedVault, stagingDir]);
    // Ensure an unborn remote repository has an initial branch name.
    const hasHead =
      git(run, ['-C', stagingDir, 'rev-parse', '--verify', 'HEAD'], {
        allowFail: true,
      }).status === 0;
    if (!hasHead) {
      git(run, ['-C', stagingDir, 'checkout', '-q', '-b', 'main'], {
        allowFail: true,
      });
    }

    const existingRegPath = path.join(stagingDir, DEVICES_FILE);
    const existingSigPath = path.join(stagingDir, DEVICES_SIG_FILE);
    const trimmedKey =
      typeof rootPublicKey === 'string' ? rootPublicKey.trim() : '';
    const trimmedFp =
      typeof rootFingerprint === 'string'
        ? rootFingerprint.trim().toLowerCase()
        : '';

    if (fs.existsSync(existingRegPath)) {
      if (bootstrap === true) {
        throw new SyncError(
          'Vault already contains devices.json; refusing to bootstrap an existing vault.',
          'Omit --bootstrap and pass --root-key or --root-fingerprint to join.'
        );
      }
      const existingReg = /** @type {DeviceRegistry} */ (
        readJsonOrNull(existingRegPath)
      );
      const existingSig = /** @type {any} */ (readJsonOrNull(existingSigPath));
      if (
        !existingReg ||
        !existingSig?.rootPublicKey ||
        !Number.isInteger(existingReg.epoch) ||
        existingReg.epoch < 1
      ) {
        throw new SyncError('Existing vault has an invalid devices registry.');
      }

      if (trimmedKey) {
        const verified = verifyRegistryChain(
          existingReg,
          existingSig,
          trimmedKey
        );
        if (!verified.valid || !verified.currentRootPublicKey) {
          throw new SyncError(
            'Existing vault devices.json.sig failed signature verification against --root-key.'
          );
        }
        pinnedRootKey = verified.currentRootPublicKey;
      } else if (trimmedFp) {
        if (!/^[0-9a-f]{16}$/.test(trimmedFp)) {
          throw new SyncError(
            `Invalid --root-fingerprint "${rootFingerprint}": expected 16 hex characters.`
          );
        }
        const actualFp = keyFingerprint(String(existingSig.rootPublicKey));
        if (actualFp !== trimmedFp) {
          throw new SyncError(
            `Vault root fingerprint mismatch: expected ${trimmedFp}, found ${actualFp}.`
          );
        }
        if (
          !verifyRegistry(
            existingReg,
            existingSig,
            String(existingSig.rootPublicKey)
          )
        ) {
          throw new SyncError(
            'Existing vault devices.json.sig failed signature verification.'
          );
        }
        pinnedRootKey = String(existingSig.rootPublicKey);
      } else if (trustVaultRoot === true) {
        if (
          !verifyRegistry(
            existingReg,
            existingSig,
            String(existingSig.rootPublicKey)
          )
        ) {
          throw new SyncError(
            'Existing vault devices.json.sig failed self-signed verification.'
          );
        }
        pinnedRootKey = String(existingSig.rootPublicKey);
        trustedOnFirstUse = true;
      } else if (!replacingIdentity && existingConfig?.rootPublicKey) {
        const verified = verifyRegistryChain(
          existingReg,
          existingSig,
          existingConfig.rootPublicKey
        );
        if (!verified.valid || !verified.currentRootPublicKey) {
          throw new SyncError(
            'Existing vault devices.json.sig does not match the locally pinned root key.',
            'Pass --root-key or --root-fingerprint with --force to switch to a different vault.'
          );
        }
        pinnedRootKey = verified.currentRootPublicKey;
      } else {
        throw new SyncError(
          'Joining an existing vault requires --root-key or --root-fingerprint to prevent TOFU attacks.',
          'Run pnpm sync root show on the owner machine, then pass --root-key <b64> or --root-fingerprint <16-hex> (or pass --trust-vault-root to explicitly accept TOFU).'
        );
      }
      initialRegistryState = {
        epoch: existingReg.epoch,
        hash: computeRegistryHash(existingReg),
      };

      // When preserving an existing local identity, keep rootPrivateKey and cursors for the
      // same vault (or a valid root rotation of it), and refuse switching to an unrelated vault
      // without --force so re-running init cannot silently discard root authority.
      if (!replacingIdentity) {
        const priorRootPub = existingConfig?.rootPublicKey ?? '';
        const sameVault =
          Boolean(priorRootPub) &&
          (pinnedRootKey === priorRootPub ||
            verifyRegistryChain(existingReg, existingSig, priorRootPub).valid);
        if (priorRootPub && !sameVault && !force) {
          throw new SyncError(
            'Vault root key does not match the already-initialized vault on this machine. Re-run with --force to switch vaults.',
            'Back up the current root key first if needed, then re-run with --force.'
          );
        }
        if (sameVault) {
          if (existingCursors?.registry) {
            if (existingReg.epoch < existingCursors.registry.epoch) {
              throw new SyncError(
                `Vault registry rollback detected: epoch ${existingReg.epoch} is lower than last seen epoch ${existingCursors.registry.epoch}.`
              );
            }
            if (
              existingReg.epoch === existingCursors.registry.epoch &&
              initialRegistryState.hash !== existingCursors.registry.hash
            ) {
              throw new SyncError(
                `Vault registry equivocation detected at epoch ${existingReg.epoch}: digest mismatch.`
              );
            }
          }
          if (existingIdentity.rootPrivateKey) {
            let matchesCurrent = false;
            try {
              matchesCurrent =
                deriveEd25519PublicKey(existingIdentity.rootPrivateKey) ===
                pinnedRootKey;
            } catch {
              matchesCurrent = false;
            }
            if (matchesCurrent) {
              rootPrivateKey = existingIdentity.rootPrivateKey;
            }
          }
          isOwner = Boolean(rootPrivateKey);
          preserveCursors = true;
        }
      }
    } else {
      if (trimmedKey || trimmedFp || trustVaultRoot === true) {
        throw new SyncError(
          'Vault registry devices.json is missing; refusing to bootstrap while joining an existing vault.',
          'Verify --vault points to the initialized vault repository.'
        );
      }
      if (bootstrap !== true) {
        throw new SyncError(
          'Vault registry devices.json is missing; refusing to create and push a new vault without explicit --bootstrap.',
          'Pass --bootstrap with --mode full to initialize a new vault, or check the --vault URL.'
        );
      }
      if (resolvedMode !== 'full') {
        throw new SyncError(
          `Cannot bootstrap a new vault in "${resolvedMode}" mode (write-capable --mode full is required).`,
          'Run with --bootstrap --mode full on a trusted personal owner machine.'
        );
      }
      isOwner = true;
      const rootKeys = generateRootKeyPair();
      pinnedRootKey = rootKeys.publicKey;
      rootPrivateKey = rootKeys.privateKey;
      /** @type {DeviceRegistry} */
      const registry = {
        version: 1,
        epoch: 1,
        updatedAt: now.toISOString(),
        rootHistory: [],
        devices: [publicDevice],
      };
      const sig = signRegistry(registry, rootPrivateKey, pinnedRootKey, now);
      writeJson(existingRegPath, registry);
      writeJson(existingSigPath, sig);
      gitCommitAndPush(
        run,
        stagingDir,
        `chore(sync): initialize vault (${publicDevice.deviceId})`
      );
      initialRegistryState = {
        epoch: registry.epoch,
        hash: computeRegistryHash(registry),
      };
    }

    // Swap staged checkout into place only after clone and verification succeed.
    const backupDir = path.join(
      path.dirname(vDir),
      `vault.backup.${process.pid}.${Date.now()}`
    );
    const hadExisting = fs.existsSync(vDir);
    if (hadExisting) {
      fs.renameSync(vDir, backupDir);
    }
    try {
      fs.renameSync(stagingDir, vDir);
    } catch (swapError) {
      if (hadExisting && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, vDir);
      }
      throw swapError;
    }
    if (hadExisting) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }

  /** @type {SyncConfig} */
  const config = {
    version: 1,
    deviceId: publicDevice.deviceId,
    name: publicDevice.name,
    zone: validZone,
    mode: resolvedMode,
    vault: resolvedVault,
    compartments: resolvedCompartments,
    repoAllowlist: [...resolvedRepoAllowlist],
    rootPublicKey: pinnedRootKey,
  };
  /** @type {SyncIdentity} */
  const identity = {
    deviceId: publicDevice.deviceId,
    ed25519PrivateKey: privateKeys.ed25519PrivateKey,
    x25519PrivateKey: privateKeys.x25519PrivateKey,
    rootPrivateKey,
  };
  /** @type {SyncCursors} */
  const cursors =
    preserveCursors && existingCursors
      ? {
          ...existingCursors,
          registry: initialRegistryState ?? existingCursors.registry ?? null,
        }
      : {
          pushedLogOps: 0,
          pushedOpIds: [],
          lastHlc: null,
          registry: initialRegistryState,
          pushedArtifacts: {},
          pushed: {},
          pulled: {},
        };

  if (!preserveCursors) {
    fs.rmSync(pendingRotationFile(rootDir), { force: true });
  }
  writeJson(identityFile(rootDir), identity, true);
  writeJson(pubFile(rootDir), publicDevice);
  writeJson(configFile(rootDir), config);
  writeJson(cursorsFile(rootDir), cursors);

  return {
    config,
    publicDevice,
    isOwner,
    trustedOnFirstUse,
    mdmSuggestedReceive: mdmHint && mode === undefined && !existingConfig,
    rootPublicKey: pinnedRootKey,
    rootFingerprint: keyFingerprint(pinnedRootKey),
  };
}

/**
 * Switch the local sync mode (`full` / `receive` / `off`).
 *
 * @param {string} rootDir
 * @param {string} mode
 * @returns {SyncConfig}
 */
export function setSyncMode(rootDir, mode) {
  const config = readSyncConfig(rootDir);
  const next = { ...config, mode: assertMode(mode) };
  writeJson(configFile(rootDir), next);
  return next;
}

/**
 * Read current local sync status and enrolled devices (if vault exists locally).
 *
 * @param {string} rootDir
 */
export function syncStatus(rootDir) {
  if (!fs.existsSync(configFile(rootDir))) {
    return { initialized: false, mdmHint: detectMdmHint() };
  }
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  const cursors = readCursors(rootDir);
  const vDir = vaultDir(rootDir);
  let devices = /** @type {PublicDevice[]} */ ([]);
  let epoch = 0;
  let rootRotations = 0;
  if (fs.existsSync(path.join(vDir, DEVICES_FILE))) {
    const loaded = loadVerifiedRegistry(rootDir, vDir, config);
    devices = loaded.registry.devices;
    epoch = loaded.registry.epoch;
    rootRotations = (loaded.registry.rootHistory ?? []).length;
  }
  return {
    initialized: true,
    isOwner: Boolean(identity.rootPrivateKey),
    mdmHint: detectMdmHint(),
    rootPublicKey: config.rootPublicKey,
    rootFingerprint: keyFingerprint(config.rootPublicKey),
    rootRotations,
    config,
    cursors,
    epoch,
    devices,
  };
}

/**
 * Export an encrypted offline backup of the vault root Ed25519 private key.
 *
 * @param {string} rootDir
 * @param {{ passphrase: string, outFile?: string, kdfParams?: { N: number, r: number, p: number }, now?: Date }} options
 */
export function exportRootKey(
  rootDir,
  { passphrase, outFile, kdfParams, now = new Date() }
) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  if (!identity.rootPrivateKey) {
    throw new SyncError(
      'This machine does not hold the vault root signing key.',
      'Run pnpm sync root export on a machine holding the root key.'
    );
  }
  const backup = encryptRootKeyBackup({
    rootPrivateKey: identity.rootPrivateKey,
    rootPublicKey: config.rootPublicKey,
    passphrase,
    kdfParams,
    now,
  });
  if (outFile) {
    writeJson(outFile, backup, true);
  }
  return {
    backup,
    outFile: outFile ?? null,
    rootPublicKey: backup.rootPublicKey,
    rootFingerprint: backup.rootFingerprint,
  };
}

/**
 * Restore the vault root Ed25519 private key from an encrypted offline backup
 * onto an initialized machine whose pinned root key matches the backup.
 *
 * @param {string} rootDir
 * @param {{ backup: unknown, passphrase: string, run?: Spawn }} options
 */
export function importRootKey(
  rootDir,
  { backup, passphrase, run = crossSpawn() }
) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  const vDir = vaultDir(rootDir);
  gitPullIfReady(run, vDir);
  const loaded = loadVerifiedRegistry(rootDir, vDir, config);
  const decrypted = decryptRootKeyBackup({ backup, passphrase });
  if (decrypted.rootPublicKey !== loaded.rootPublicKey) {
    throw new SyncError(
      `Backup root key (${decrypted.rootFingerprint}) does not match this vault's current root key (${keyFingerprint(loaded.rootPublicKey)}).`
    );
  }
  writeJson(
    identityFile(rootDir),
    { ...identity, rootPrivateKey: decrypted.rootPrivateKey },
    true
  );
  return {
    rootPublicKey: decrypted.rootPublicKey,
    rootFingerprint: decrypted.rootFingerprint,
  };
}

/**
 * Rotate the vault root Ed25519 keypair, publishing a dual-signed `rootHistory`
 * entry in `devices.json` so all enrolled peers verify and follow automatically.
 *
 * @param {string} rootDir
 * @param {{ now?: Date, run?: Spawn }} [options]
 */
export function rotateRootKey(
  rootDir,
  { now = new Date(), run = crossSpawn() } = {}
) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  const vDir = vaultDir(rootDir);
  const pendingPath = pendingRotationFile(rootDir);
  let pending = /** @type {any} */ (readJsonOrNull(pendingPath));
  if (pending && Number.isInteger(pending.registry?.epoch)) {
    const currentReg = /** @type {DeviceRegistry | null} */ (
      readJsonOrNull(path.join(vDir, DEVICES_FILE))
    );
    if (
      currentReg &&
      Number.isInteger(currentReg.epoch) &&
      currentReg.epoch > pending.registry.epoch
    ) {
      fs.rmSync(pendingPath, { force: true });
      pending = null;
    }
  }

  if (
    pending &&
    typeof pending.oldRootPublicKey === 'string' &&
    typeof pending.newRootPublicKey === 'string' &&
    typeof pending.newRootPrivateKey === 'string' &&
    pending.registry &&
    pending.sig
  ) {
    const fingerprint = keyFingerprint(pending.newRootPublicKey);
    writeJson(path.join(vDir, DEVICES_FILE), pending.registry);
    writeJson(path.join(vDir, DEVICES_SIG_FILE), pending.sig);
    gitCommitAndPush(
      run,
      vDir,
      `chore(sync): rotate root key (${fingerprint})`,
      { pushIfClean: true }
    );
    writeJson(configFile(rootDir), {
      ...config,
      rootPublicKey: pending.newRootPublicKey,
    });
    writeJson(
      identityFile(rootDir),
      { ...identity, rootPrivateKey: pending.newRootPrivateKey },
      true
    );
    const cursors = readCursors(rootDir);
    writeJson(cursorsFile(rootDir), {
      ...cursors,
      registry: {
        epoch: pending.registry.epoch,
        hash: computeRegistryHash(pending.registry),
      },
    });
    fs.rmSync(pendingPath, { force: true });
    return {
      previousFingerprint: keyFingerprint(pending.oldRootPublicKey),
      rootPublicKey: pending.newRootPublicKey,
      rootFingerprint: fingerprint,
      epoch: pending.registry.epoch,
    };
  }

  if (!identity.rootPrivateKey) {
    throw new SyncError(
      'This machine does not hold the vault root signing key.',
      'Run pnpm sync root import --in <backup.json> first.'
    );
  }
  gitPullIfReady(run, vDir);
  const loaded = loadVerifiedRegistry(rootDir, vDir, config);
  const oldPub = loaded.rootPublicKey;
  if (deriveEd25519PublicKey(identity.rootPrivateKey) !== oldPub) {
    throw new SyncError(
      'Local rootPrivateKey does not match the current vault root key.'
    );
  }

  const nextRoot = generateRootKeyPair();
  const nextEpoch = loaded.registry.epoch + 1;
  const rotation = createRootRotation({
    oldRootPrivateKey: identity.rootPrivateKey,
    oldRootPublicKey: oldPub,
    newRootPrivateKey: nextRoot.privateKey,
    newRootPublicKey: nextRoot.publicKey,
    epoch: nextEpoch,
    now,
  });
  /** @type {DeviceRegistry} */
  const nextReg = {
    version: 1,
    epoch: nextEpoch,
    updatedAt: now.toISOString(),
    rootHistory: [...(loaded.registry.rootHistory ?? []), rotation],
    devices: loaded.registry.devices,
  };
  const sig = signRegistry(
    nextReg,
    nextRoot.privateKey,
    nextRoot.publicKey,
    now
  );

  // Persist pending rotation with the new root private key BEFORE mutating the vault repo
  // so a failed git commit or push never loses root authority and can be resumed cleanly.
  writeJson(
    pendingPath,
    {
      oldRootPublicKey: oldPub,
      newRootPublicKey: nextRoot.publicKey,
      newRootPrivateKey: nextRoot.privateKey,
      epoch: nextEpoch,
      rotatedAt: now.toISOString(),
      registry: nextReg,
      sig,
    },
    true
  );

  writeJson(path.join(vDir, DEVICES_FILE), nextReg);
  writeJson(path.join(vDir, DEVICES_SIG_FILE), sig);
  gitCommitAndPush(
    run,
    vDir,
    `chore(sync): rotate root key (${nextRoot.fingerprint})`,
    { pushIfClean: true }
  );

  writeJson(configFile(rootDir), {
    ...config,
    rootPublicKey: nextRoot.publicKey,
  });
  writeJson(
    identityFile(rootDir),
    { ...identity, rootPrivateKey: nextRoot.privateKey },
    true
  );
  const cursors = readCursors(rootDir);
  writeJson(cursorsFile(rootDir), {
    ...cursors,
    registry: { epoch: nextEpoch, hash: computeRegistryHash(nextReg) },
  });
  fs.rmSync(pendingPath, { force: true });

  return {
    previousFingerprint: keyFingerprint(oldPub),
    rootPublicKey: nextRoot.publicKey,
    rootFingerprint: nextRoot.fingerprint,
    epoch: nextEpoch,
  };
}

/**
 * Enroll a peer device's public bundle (`device-pub.json`) into the root-signed registry.
 * Bundle zone, mode, and compartments are treated as untrusted requests; by default the
 * owner grants least-privilege access (`zone: 'work'`, `mode: 'receive'`, `compartments: ['personal']`)
 * unless explicitly widened by options.
 *
 * @param {string} rootDir
 * @param {{
 *   pubkey: PublicDevice | string,
 *   name?: string,
 *   zone?: string,
 *   mode?: string,
 *   compartments?: string[],
 *   now?: Date,
 *   run?: Spawn,
 * }} options
 * @returns {{ device: PublicDevice, epoch: number }}
 */
export function enrollDevice(
  rootDir,
  {
    pubkey,
    name,
    zone,
    mode,
    compartments,
    now = new Date(),
    run = crossSpawn(),
  }
) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  if (!identity.rootPrivateKey) {
    throw new SyncError(
      'Only a machine holding the vault root signing key can enroll devices.',
      'Run pnpm sync device add on an owner machine (or import a root backup).'
    );
  }
  const rawPub =
    typeof pubkey === 'string'
      ? /** @type {PublicDevice} */ (JSON.parse(pubkey))
      : pubkey;
  if (
    !rawPub ||
    typeof rawPub.deviceId !== 'string' ||
    typeof rawPub.ed25519PublicKey !== 'string' ||
    typeof rawPub.x25519PublicKey !== 'string'
  ) {
    throw new SyncError('Invalid device public key bundle.');
  }
  const expectedDeviceId = sha256Hex(
    Buffer.from(rawPub.ed25519PublicKey, 'base64url')
  ).slice(0, 8);
  if (rawPub.deviceId !== expectedDeviceId) {
    throw new SyncError(
      `Device id "${rawPub.deviceId}" does not match ed25519PublicKey fingerprint "${expectedDeviceId}".`
    );
  }
  const grantedZone = zone !== undefined ? assertZone(zone) : 'work';
  const grantedMode = mode !== undefined ? assertEnrolledMode(mode) : 'receive';
  const grantedCompartments =
    compartments !== undefined
      ? normalizeCompartments(compartments)
      : ['personal'];
  assertZoneCompartments(grantedZone, grantedCompartments);

  const vDir = vaultDir(rootDir);
  gitPullIfReady(run, vDir);
  const loaded = loadVerifiedRegistry(rootDir, vDir, config);
  const reg = loaded.registry;
  /** @type {PublicDevice} */
  const device = {
    deviceId: rawPub.deviceId,
    name: (name ?? rawPub.name ?? rawPub.deviceId).trim(),
    zone: grantedZone,
    mode: grantedMode,
    compartments: grantedCompartments,
    ed25519PublicKey: rawPub.ed25519PublicKey,
    x25519PublicKey: rawPub.x25519PublicKey,
    fingerprint: keyFingerprint(rawPub.ed25519PublicKey),
    createdAt:
      typeof rawPub.createdAt === 'string' && rawPub.createdAt
        ? rawPub.createdAt
        : now.toISOString(),
    revokedAt: null,
  };
  const newTag = device.deviceId.slice(0, 4);
  const colliding = reg.devices.find(
    (d) => d.deviceId !== device.deviceId && d.deviceId.slice(0, 4) === newTag
  );
  if (colliding) {
    throw new SyncError(
      `Device id "${device.deviceId}" shares 4-hex prefix "${newTag}" with existing device "${colliding.deviceId}" (${colliding.name}).`,
      'Generate a new device identity on the enrolling machine with pnpm sync init --new-device --force.'
    );
  }
  const nextDevices = reg.devices.filter((d) => d.deviceId !== device.deviceId);
  nextDevices.push(device);
  /** @type {DeviceRegistry} */
  const nextReg = {
    version: 1,
    epoch: reg.epoch + 1,
    updatedAt: now.toISOString(),
    rootHistory: reg.rootHistory ?? [],
    devices: nextDevices,
  };
  const sig = signRegistry(
    nextReg,
    identity.rootPrivateKey,
    loaded.rootPublicKey,
    now
  );
  writeJson(path.join(vDir, DEVICES_FILE), nextReg);
  writeJson(path.join(vDir, DEVICES_SIG_FILE), sig);
  gitCommitAndPush(run, vDir, `chore(sync): enroll device ${device.deviceId}`);
  clearSupersededPendingRotation(rootDir, loaded.rootPublicKey, nextReg.epoch);
  const cursors = readCursors(rootDir);
  writeJson(cursorsFile(rootDir), {
    ...cursors,
    registry: { epoch: nextReg.epoch, hash: computeRegistryHash(nextReg) },
  });
  return { device, epoch: nextReg.epoch };
}

/**
 * Revoke a device in the root-signed registry so future encrypted batches
 * exclude its X25519 key and peers reject batches signed after revocation.
 *
 * @param {string} rootDir
 * @param {string} targetDeviceId
 * @param {{ now?: Date, run?: Spawn }} [options]
 */
export function revokeDevice(
  rootDir,
  targetDeviceId,
  { now = new Date(), run = crossSpawn() } = {}
) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  if (!identity.rootPrivateKey) {
    throw new SyncError(
      'Only a machine holding the vault root signing key can revoke devices.',
      'Run pnpm sync device revoke on an owner machine (or import a root backup).'
    );
  }
  const vDir = vaultDir(rootDir);
  gitPullIfReady(run, vDir);
  const loaded = loadVerifiedRegistry(rootDir, vDir, config);
  const reg = loaded.registry;
  const target = reg.devices.find((d) => d.deviceId === targetDeviceId);
  if (!target) {
    throw new SyncError(
      `Unknown device "${targetDeviceId}".`,
      'Run pnpm sync device list'
    );
  }
  const revokedAt = now.toISOString();
  const nextDevices = reg.devices.map((d) =>
    d.deviceId === targetDeviceId ? { ...d, revokedAt } : d
  );
  /** @type {DeviceRegistry} */
  const nextReg = {
    version: 1,
    epoch: reg.epoch + 1,
    updatedAt: revokedAt,
    rootHistory: reg.rootHistory ?? [],
    devices: nextDevices,
  };
  const sig = signRegistry(
    nextReg,
    identity.rootPrivateKey,
    loaded.rootPublicKey,
    now
  );
  writeJson(path.join(vDir, DEVICES_FILE), nextReg);
  writeJson(path.join(vDir, DEVICES_SIG_FILE), sig);
  gitCommitAndPush(run, vDir, `chore(sync): revoke device ${targetDeviceId}`);
  clearSupersededPendingRotation(rootDir, loaded.rootPublicKey, nextReg.epoch);
  const cursors = readCursors(rootDir);
  writeJson(cursorsFile(rootDir), {
    ...cursors,
    registry: { epoch: nextReg.epoch, hash: computeRegistryHash(nextReg) },
  });
  return { deviceId: targetDeviceId, revokedAt, epoch: nextReg.epoch };
}

/**
 * Map a legacy local id (`m1`, `t2`) to a collision-free v2 id (`m-<dev4>-1`)
 * for cross-machine sync while leaving v2 ids untouched.
 *
 * @param {string} id
 * @param {string} dev4
 * @returns {string}
 */
function exportNoteId(id, dev4) {
  const match = LEGACY_ID_RE.exec(id);
  return match ? `${match[1]}-${dev4}-${match[2]}` : id;
}

/**
 * @param {string} rootDir
 * @param {SyncConfig} config
 * @param {SyncCursors} cursors
 * @param {Date} [now]
 */
function collectOutgoing(rootDir, config, cursors, now = new Date()) {
  const memDir = memoryDir(rootDir);
  const { ops } = readLog(memDir);
  const dev4 = config.deviceId.slice(0, 4);
  const repoId = repoIdentity(rootDir);

  let currentHlc = cursors.lastHlc;
  const logMaxHlc = maxHlcFromOps(ops);
  if (logMaxHlc && (!currentHlc || compareHlc(logMaxHlc, currentHlc) > 0)) {
    currentHlc = logMaxHlc;
  }

  /** @type {Map<string, string>} */
  const scopeById = new Map();
  /** @type {Map<string, Compartment>} */
  const syncCompById = new Map();
  /** @type {Map<string, string | null>} */
  const repoById = new Map();
  /** @type {Map<string, string | null>} */
  const repoHashById = new Map();
  /** @type {Set<string>} */
  const exportedIds = new Set();

  // Assign a stable opId to every log op (survives log rewrites from pnpm memory undo).
  /** @type {Map<string, number>} */
  const hashCounts = new Map();
  const opIds = ops.map((op) => {
    if (typeof op.opId === 'string' && op.opId) {
      return op.opId.startsWith(`${config.deviceId}-`)
        ? op.opId
        : `${config.deviceId}-${op.opId}`;
    }
    const base = `${config.deviceId}-h${sha256Hex(canonicalJson(op)).slice(0, 12)}`;
    const count = (hashCounts.get(base) ?? 0) + 1;
    hashCounts.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  });

  // Track already-pushed ops by opId (migrating smoothly from legacy pushedLogOps when absent).
  /** @type {Set<string>} */
  const pushedSet = new Set(
    Array.isArray(cursors.pushedOpIds)
      ? cursors.pushedOpIds
      : opIds.slice(0, cursors.pushedLogOps)
  );
  /** @type {Set<string>} */
  const nextPushedOpIds = new Set(pushedSet);

  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    if (op.op === 'add' && typeof op.note?.id === 'string') {
      const s = String(op.note.scope ?? 'machine');
      scopeById.set(op.note.id, s);
      if (
        typeof op.note.syncComp === 'string' &&
        COMPARTMENTS.includes(/** @type {any} */ (op.note.syncComp))
      ) {
        syncCompById.set(
          op.note.id,
          /** @type {Compartment} */ (op.note.syncComp)
        );
      }
      repoById.set(
        op.note.id,
        typeof op.note.repo === 'string' ? op.note.repo : null
      );
      repoHashById.set(
        op.note.id,
        typeof op.note.repoHash === 'string' ? op.note.repoHash : null
      );
      if (
        s !== 'machine' &&
        (pushedSet.has(opIds[i]) || typeof op.syncedAt === 'string')
      ) {
        exportedIds.add(op.note.id);
      }
    } else if (op.op === 'update' && typeof op.id === 'string' && op.set) {
      if (typeof op.set.scope === 'string') scopeById.set(op.id, op.set.scope);
      if (op.set.repo !== undefined) {
        repoById.set(
          op.id,
          typeof op.set.repo === 'string' ? op.set.repo : null
        );
      }
      if (op.set.repoHash !== undefined) {
        repoHashById.set(
          op.id,
          typeof op.set.repoHash === 'string' ? op.set.repoHash : null
        );
      }
    }
  }
  const activeNoteById = new Map(
    loadNotes(memDir).notes.map((note) => [note.id, note])
  );

  /** @type {Record<Compartment, { ops: Op[], personalization?: unknown, personas?: Record<string, string> }>} */
  const byComp = {
    personal: { ops: [] },
    'home-private': { ops: [] },
    work: { ops: [] },
  };
  ops.forEach((op, idx) => {
    const opId = opIds[idx];
    if (pushedSet.has(opId)) return;
    // Do not re-export ops that arrived via remote sync pull.
    if (typeof op.syncedAt === 'string') {
      nextPushedOpIds.add(opId);
      return;
    }
    const rawId = op.op === 'add' ? /** @type {string} */ (op.note?.id) : op.id;
    if (typeof rawId !== 'string') return;
    const scope = scopeById.get(rawId);
    // Plane 3: machine-scoped notes never leave the machine.
    if (!scope || scope === 'machine') {
      nextPushedOpIds.add(opId);
      return;
    }
    const repo = repoById.get(rawId) ?? null;
    const resolvedRepoHash =
      repoHashById.get(rawId) ??
      (scope === 'repo' && repoId?.name === repo && repoId.hash
        ? repoId.hash
        : null);
    if (scope === 'repo') {
      // Repo notes require explicit opt-in via repoAllowlist (empty list exports no repo notes).
      const allowed =
        config.repoAllowlist.length > 0 &&
        Boolean(repo) &&
        config.repoAllowlist.some(
          (entry) =>
            entry === repo ||
            (resolvedRepoHash !== null &&
              (entry === resolvedRepoHash ||
                entry === `${repo}#${resolvedRepoHash}`))
        );
      if (!allowed) return;
    }

    const pinnedComp =
      syncCompById.get(rawId) ?? activeNoteById.get(rawId)?.syncComp;
    /** @type {Compartment} */
    let targetComp;
    if (pinnedComp && COMPARTMENTS.includes(/** @type {any} */ (pinnedComp))) {
      targetComp = /** @type {Compartment} */ (pinnedComp);
    } else if (scope === 'user') {
      targetComp =
        config.zone === 'work' && config.compartments.includes('work')
          ? 'work'
          : 'personal';
    } else {
      targetComp =
        config.zone === 'work' && config.compartments.includes('work')
          ? 'work'
          : 'home-private';
    }
    if (!config.compartments.includes(targetComp)) return;

    const mappedId = exportNoteId(rawId, dev4);
    nextPushedOpIds.add(opId);
    const parsedOpHlc = parseHlc(op.hlc);
    /** @type {string} */
    let opHlc;
    if (parsedOpHlc) {
      opHlc =
        parsedOpHlc.node === 'local'
          ? formatHlc(parsedOpHlc.ms, parsedOpHlc.counter, config.deviceId)
          : /** @type {string} */ (op.hlc);
      if (!currentHlc || compareHlc(opHlc, currentHlc) > 0) {
        currentHlc = opHlc;
      }
    } else {
      const opMs = Date.parse(op.at);
      currentHlc = nextHlc(
        currentHlc,
        Number.isFinite(opMs) ? opMs : now.getTime(),
        config.deviceId
      );
      opHlc = currentHlc;
    }

    if (op.op === 'add' && op.note) {
      if (op.note.scope === 'machine') return;
      exportedIds.add(rawId);
      const { syncComp: _omitSyncComp, ...wireNote } = op.note;
      byComp[targetComp].ops.push({
        ...op,
        opId,
        device: op.device ?? config.deviceId,
        hlc: opHlc,
        note: {
          ...wireNote,
          id: mappedId,
          ...(scope === 'repo' && resolvedRepoHash
            ? { repoHash: resolvedRepoHash }
            : {}),
        },
      });
      return;
    }

    // If a note was promoted from machine -> user/repo after initial creation,
    // synthesize its full `add` op so peers receive a valid complete note.
    if (!exportedIds.has(rawId)) {
      const current = activeNoteById.get(rawId);
      if (!current || current.status === 'deleted') return;
      exportedIds.add(rawId);
      const synthRepoHash = current.repoHash ?? resolvedRepoHash;
      byComp[targetComp].ops.push({
        op: 'add',
        at: op.at,
        opId,
        device: config.deviceId,
        hlc: opHlc,
        note: {
          id: mappedId,
          text: current.text,
          scope: current.scope,
          repo: current.repo,
          type: current.type,
          tags: current.tags,
          triggers: current.triggers,
          source: current.source,
          pinned: current.pinned,
          supersedes: current.supersedes,
          ...(current.checked === null ? { checked: null } : {}),
          ...(scope === 'repo' && synthRepoHash
            ? { repoHash: synthRepoHash }
            : {}),
        },
      });
      return;
    }

    byComp[targetComp].ops.push({
      ...op,
      opId,
      device: op.device ?? config.deviceId,
      hlc: opHlc,
      id: mappedId,
    });
  });

  /** @type {Record<string, string>} */
  const nextArtifacts = { ...cursors.pushedArtifacts };
  if (config.compartments.includes('personal')) {
    const persFile = path.join(memDir, 'personalization.json');
    const persRaw = readIfExists(persFile);
    if (persRaw !== null) {
      const secrets = findSecrets(persRaw);
      if (secrets.length > 0) {
        throw new SyncError(
          `Refused to sync personalization.json: matches secret rule (${secrets.join(', ')}).`
        );
      }
      const parsed = normalizePersonalization(JSON.parse(persRaw));
      const digest = sha256Hex(persRaw);
      if (nextArtifacts.personalization !== digest) {
        byComp.personal.personalization = parsed;
        nextArtifacts.personalization = digest;
      }
    }
    /** @type {Record<string, string>} */
    const changedPersonas = {};
    for (const key of PERSONA_KEYS) {
      const file = path.join(memDir, agentPersonaFile(key));
      const raw = readIfExists(file);
      if (raw === null || !personaFromMarkdown(raw)) continue;
      const secrets = findSecrets(raw);
      if (secrets.length > 0) {
        throw new SyncError(
          `Refused to sync ${agentPersonaFile(key)}: matches secret rule (${secrets.join(', ')}).`
        );
      }
      const digest = sha256Hex(raw);
      if (nextArtifacts[`persona:${key}`] !== digest) {
        changedPersonas[key] = raw;
        nextArtifacts[`persona:${key}`] = digest;
      }
    }
    if (Object.keys(changedPersonas).length > 0) {
      byComp.personal.personas = changedPersonas;
    }
  }

  return {
    byComp,
    nextLogOps: ops.length,
    nextPushedOpIds: [...nextPushedOpIds],
    nextArtifacts,
    nextLastHlc: currentHlc,
  };
}

/**
 * Encrypt and push Plane 2 memory/persona changes to the E2EE Git vault.
 * Refuses in `off` or `receive` mode.
 *
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn }} [options]
 */
export function pushSync(
  rootDir,
  { dryRun = false, now = new Date(), run = crossSpawn() } = {}
) {
  const config = readSyncConfig(rootDir);
  if (config.mode === 'off') {
    throw new SyncError(
      'Sync is currently off on this machine.',
      'Run pnpm sync mode full'
    );
  }
  if (config.mode === 'receive') {
    throw new SyncError(
      'This machine is in receive-only sync mode and cannot push.',
      'Switch to full mode only on trusted personal machines: pnpm sync mode full'
    );
  }
  const identity = readIdentity(rootDir);
  const vDir = vaultDir(rootDir);
  gitPullIfReady(run, vDir);
  const { registry, registryState } = loadVerifiedRegistry(
    rootDir,
    vDir,
    config
  );
  const cursors = readCursors(rootDir);
  const me = registry.devices.find((d) => d.deviceId === config.deviceId);
  if (!me || me.revokedAt) {
    throw new SyncError(
      `This device (${config.deviceId}) is missing or revoked in the vault registry.`
    );
  }
  if (me.mode && me.mode !== 'full') {
    throw new SyncError(
      `This device (${config.deviceId}) is enrolled in "${me.mode}" mode in the vault registry and cannot push.`
    );
  }

  const { byComp, nextLogOps, nextPushedOpIds, nextArtifacts, nextLastHlc } =
    collectOutgoing(rootDir, config, cursors, now);

  /** @type {{ compartment: Compartment, seq: number, ops: number, hasPersonalization: boolean, personas: string[], recipients: string[] }[]} */
  const batches = [];
  /** @type {Record<string, StreamCursor>} */
  const nextPushed = { ...cursors.pushed };

  for (const comp of /** @type {Compartment[]} */ (Object.keys(byComp))) {
    const payload = byComp[comp];
    const hasChanges =
      payload.ops.length > 0 ||
      payload.personalization !== undefined ||
      payload.personas !== undefined;
    if (!hasChanges) continue;

    const recipients = registry.devices.filter(
      (d) =>
        !d.revokedAt &&
        d.compartments.includes(comp) &&
        isCompartmentAllowedForZone(d.zone, comp)
    );
    if (recipients.length === 0) continue;

    const prev = nextPushed[comp] ?? { seq: 0, lastHash: GENESIS_HASH };
    const seq = prev.seq + 1;
    const header = {
      version: 1,
      deviceId: config.deviceId,
      compartment: comp,
      epoch: registry.epoch,
      seq,
      prevHash: prev.lastHash,
      createdAt: now.toISOString(),
    };
    const envelope = encryptBatch({
      payload,
      header,
      recipients: recipients.map((r) => ({
        deviceId: r.deviceId,
        x25519PublicKey: r.x25519PublicKey,
      })),
      authorPrivateKey: identity.ed25519PrivateKey,
    });
    if (!dryRun) {
      const file = path.join(
        vDir,
        OPS_DIR,
        config.deviceId,
        `${String(seq).padStart(6, '0')}-${comp}.enc.json`
      );
      writeJson(file, envelope);
    }
    nextPushed[comp] = { seq, lastHash: envelope.batchHash };
    batches.push({
      compartment: comp,
      seq,
      ops: payload.ops.length,
      hasPersonalization: payload.personalization !== undefined,
      personas: Object.keys(payload.personas ?? {}),
      recipients: recipients.map((r) => r.deviceId),
    });
  }

  if (!dryRun && batches.length > 0) {
    gitCommitAndPush(
      run,
      vDir,
      `chore(sync): push ${batches.length} batch(es) from ${config.deviceId}`
    );
    clearSupersededPendingRotation(
      rootDir,
      config.rootPublicKey,
      registry.epoch
    );
    writeJson(cursorsFile(rootDir), {
      ...cursors,
      registry: registryState,
      pushedLogOps: nextLogOps,
      pushedOpIds: nextPushedOpIds,
      lastHlc: nextLastHlc,
      pushedArtifacts: nextArtifacts,
      pushed: nextPushed,
    });
  }

  return {
    dryRun,
    deviceId: config.deviceId,
    batches,
  };
}

/**
 * Pull, verify, decrypt, and quarantine-filter remote vault batches into local memory.
 * Works in both `full` and `receive` modes.
 *
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn }} [options]
 */
export function pullSync(
  rootDir,
  { dryRun = false, now = new Date(), run = crossSpawn() } = {}
) {
  const config = readSyncConfig(rootDir);
  if (config.mode === 'off') {
    throw new SyncError(
      'Sync is currently off on this machine.',
      'Run pnpm sync mode receive (or full)'
    );
  }
  const identity = readIdentity(rootDir);
  const vDir = vaultDir(rootDir);
  gitPullIfReady(run, vDir);
  const { registry, registryState } = loadVerifiedRegistry(
    rootDir,
    vDir,
    config
  );
  const cursors = readCursors(rootDir);
  const deviceMap = new Map(registry.devices.map((d) => [d.deviceId, d]));

  const opsRoot = path.join(vDir, OPS_DIR);
  const peerDirs = fs.existsSync(opsRoot)
    ? fs
        .readdirSync(opsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== config.deviceId)
        .map((d) => d.name)
        .sort()
    : [];

  /** @type {Op[]} */
  const safeOps = [];
  /** @type {Map<string, Set<string>>} */
  const allowedScopesByOpId = new Map();
  /** @type {Map<string, Compartment>} */
  const batchCompartmentByOpId = new Map();
  /** @type {Record<string, unknown>[]} */
  const quarantined = [];
  let refused = 0;
  /** @type {string[]} */
  const skippedCompartments = [];
  /** @type {string[]} */
  const peersPulled = [];
  /** @type {unknown} */
  let nextPersonalization = null;
  /** @type {Record<string, string>} */
  const nextPersonas = {};
  /** @type {Record<string, StreamCursor>} */
  const nextPulled = { ...cursors.pulled };
  let batchesDecrypted = 0;
  let skippedBatches = 0;
  /** @type {string[]} */
  const preWarnings = [];

  // Anti-truncation check: confirm every previously pulled stream still retains
  // its saved head sequence and matching authenticated batchHash in the vault.
  for (const [streamKey, savedCursor] of Object.entries(cursors.pulled)) {
    if (!savedCursor || savedCursor.seq <= 0) continue;
    const sep = streamKey.indexOf(':');
    if (sep <= 0) continue;
    const savedPeerId = streamKey.slice(0, sep);
    const savedComp = streamKey.slice(sep + 1);
    const savedAuthor = deviceMap.get(savedPeerId);
    if (!savedAuthor) {
      throw new SyncError(
        `Vault stream truncation detected for ${streamKey}: peer "${savedPeerId}" disappeared from registry.`
      );
    }
    const headFile = path.join(
      opsRoot,
      savedPeerId,
      `${String(savedCursor.seq).padStart(6, '0')}-${savedComp}.enc.json`
    );
    if (!fs.existsSync(headFile)) {
      throw new SyncError(
        `Vault stream truncation detected for ${streamKey}: saved head seq ${savedCursor.seq} (${savedCursor.lastHash.slice(0, 12)}) is missing from the vault.`
      );
    }
    const headEnvelope = readJsonOrNull(headFile);
    const verifiedHead = verifyBatchEnvelope({
      envelope: headEnvelope,
      authorEd25519PublicKey: savedAuthor.ed25519PublicKey,
    });
    if (
      verifiedHead.batchHash !== savedCursor.lastHash ||
      verifiedHead.header.deviceId !== savedPeerId ||
      verifiedHead.header.compartment !== savedComp ||
      verifiedHead.header.seq !== savedCursor.seq
    ) {
      throw new SyncError(
        `Vault stream head mismatch/tampering detected for ${streamKey} at seq ${savedCursor.seq}: expected ${savedCursor.lastHash.slice(0, 12)}.`
      );
    }
  }

  for (const peerId of peerDirs) {
    const author = deviceMap.get(peerId);
    if (!author) {
      refused += 1;
      preWarnings.push(
        `Skipped unknown peer device "${peerId}" in vault ops/.`
      );
      continue;
    }
    const peerDir = path.join(opsRoot, peerId);
    /** @type {Map<string, { seq: number, file: string }[]>} */
    const streams = new Map();
    for (const fileName of fs.readdirSync(peerDir)) {
      const m = BATCH_FILE_RE.exec(fileName);
      if (!m) continue;
      const seq = Number(m[1]);
      const comp = m[2];
      const list = streams.get(comp) ?? [];
      list.push({ seq, file: path.join(peerDir, fileName) });
      streams.set(comp, list);
    }

    for (const [comp, items] of [...streams.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      items.sort((a, b) => a.seq - b.seq);
      const streamKey = `${peerId}:${comp}`;
      const cursor = nextPulled[streamKey] ?? {
        seq: 0,
        lastHash: GENESIS_HASH,
      };
      const unpulled = items.filter((item) => item.seq > cursor.seq);
      if (unpulled.length === 0) continue;

      if (author.revokedAt) {
        refused += unpulled.length;
        preWarnings.push(
          `Refused ${unpulled.length} batch(es) from revoked device ${peerId} (revoked ${author.revokedAt}).`
        );
        continue;
      }
      if (author.mode !== 'full') {
        refused += unpulled.length;
        preWarnings.push(
          `Refused ${unpulled.length} batch(es) in ${streamKey}: device ${peerId} is enrolled as "${author.mode ?? 'receive'}" (not full).`
        );
        continue;
      }
      if (
        !author.compartments.includes(comp) ||
        !isCompartmentAllowedForZone(author.zone, comp)
      ) {
        refused += unpulled.length;
        preWarnings.push(
          `Refused ${unpulled.length} batch(es) in ${streamKey}: device ${peerId} is not authorized to write to compartment "${comp}".`
        );
        continue;
      }

      const compAllowedScopes = allowedScopesForCompartment(comp);
      for (const item of unpulled) {
        if (item.seq !== cursor.seq + 1) {
          throw new SyncError(
            `Missing batch seq ${cursor.seq + 1} in stream ${streamKey} (found ${item.seq}).`
          );
        }
        const envelope = /** @type {any} */ (readJsonOrNull(item.file));

        // Verify signature, hash chain, and vault path binding BEFORE checking recipient access
        // so late-enrolled or compartment-restricted devices can advance through authenticated
        // history without breaking chain verification on subsequent batches.
        const verifiedEnv = verifyBatchEnvelope({
          envelope,
          authorEd25519PublicKey: author.ed25519PublicKey,
          expectedPrevHash: cursor.lastHash,
        });
        if (
          verifiedEnv.header.deviceId !== peerId ||
          verifiedEnv.header.compartment !== comp ||
          verifiedEnv.header.seq !== item.seq
        ) {
          throw new SyncError(
            `Batch header (${verifiedEnv.header.deviceId}/${verifiedEnv.header.compartment}#${verifiedEnv.header.seq}) does not match vault path (${peerId}/${comp}#${item.seq}).`
          );
        }

        const isRecipient = verifiedEnv.recipients.some(
          (r) => r?.deviceId === config.deviceId
        );
        cursor.seq = item.seq;
        cursor.lastHash = verifiedEnv.batchHash;
        nextPulled[streamKey] = { ...cursor };

        if (!isRecipient) {
          skippedBatches += 1;
          if (!config.compartments.includes(comp)) {
            if (!skippedCompartments.includes(streamKey)) {
              skippedCompartments.push(streamKey);
            }
          } else {
            preWarnings.push(
              `Skipped pre-enrollment batch ${streamKey}#${item.seq} (no key access; historical batches are not retroactively backfilled).`
            );
          }
          continue;
        }

        const decrypted = decryptBatch({
          envelope,
          recipientDeviceId: config.deviceId,
          recipientX25519PrivateKey: identity.x25519PrivateKey,
          authorEd25519PublicKey: author.ed25519PublicKey,
        });
        batchesDecrypted += 1;
        if (!peersPulled.includes(peerId)) peersPulled.push(peerId);

        const payload = /** @type {Record<string, any>} */ (
          decrypted.payload ?? {}
        );
        for (const rawOp of Array.isArray(payload.ops) ? payload.ops : []) {
          if (!rawOp || typeof rawOp !== 'object') continue;
          if (
            rawOp.device !== peerId ||
            typeof rawOp.opId !== 'string' ||
            !rawOp.opId.startsWith(`${peerId}-`)
          ) {
            refused += 1;
            continue;
          }
          const op = {
            ...rawOp,
            hlc: clampRemoteHlc(rawOp.hlc, rawOp.at, peerId, now),
          };
          const scope = op.op === 'add' ? op.note?.scope : op.set?.scope;
          if (scope === 'machine') {
            refused += 1;
            continue;
          }
          if (op.op === 'add' && op.note) {
            if (
              !isNoteIdOwnedByPeer(op.note.id, peerId) ||
              !compAllowedScopes.has(String(op.note.scope))
            ) {
              refused += 1;
              continue;
            }
            try {
              const fields = normalizeInput({
                ...op.note,
                unchecked: op.note.checked === null,
              });
              assertNoSecrets(fields);
              if (looksLikeInstruction(fields.text)) {
                quarantined.push({
                  at: op.at ?? now.toISOString(),
                  op: 'add',
                  id: op.note.id,
                  note: op.note,
                  reason: `sync: looks like an instruction (from ${peerId})`,
                });
                continue;
              }
              safeOps.push(op);
              allowedScopesByOpId.set(op.opId, compAllowedScopes);
              batchCompartmentByOpId.set(
                op.opId,
                /** @type {Compartment} */ (comp)
              );
            } catch (error) {
              if (error instanceof MemoryError && error.code === 'secret') {
                refused += 1;
              }
            }
          } else if (op.op === 'update' && op.set) {
            if (
              op.set.scope !== undefined &&
              !compAllowedScopes.has(String(op.set.scope))
            ) {
              refused += 1;
              continue;
            }
            const texts = [
              ...(typeof op.set.text === 'string' ? [op.set.text] : []),
              ...(Array.isArray(op.set.tags) ? op.set.tags : []),
              ...(Array.isArray(op.set.triggers) ? op.set.triggers : []),
            ].map(String);
            if (texts.some((t) => findSecrets(t).length > 0)) {
              refused += 1;
              continue;
            }
            if (
              typeof op.set.text === 'string' &&
              looksLikeInstruction(op.set.text)
            ) {
              quarantined.push({
                at: op.at ?? now.toISOString(),
                op: 'update',
                id: op.id,
                changes: op.set,
                reason: `sync: looks like an instruction (from ${peerId})`,
              });
              continue;
            }
            safeOps.push(op);
            allowedScopesByOpId.set(op.opId, compAllowedScopes);
            batchCompartmentByOpId.set(
              op.opId,
              /** @type {Compartment} */ (comp)
            );
          } else {
            safeOps.push(op);
            allowedScopesByOpId.set(op.opId, compAllowedScopes);
            batchCompartmentByOpId.set(
              op.opId,
              /** @type {Compartment} */ (comp)
            );
          }
        }

        if (payload.personalization !== undefined) {
          if (comp !== 'personal') {
            refused += 1;
            preWarnings.push(
              `Refused personalization payload from non-personal compartment "${comp}" (${peerId}).`
            );
          } else {
            try {
              const candidate = normalizePersonalization(
                payload.personalization
              );
              const personaHits = candidate.persona
                ? injectionsIn(candidate.persona)
                : [];
              const otherTexts = [
                candidate.callMe,
                candidate.aboutMe,
                candidate.language,
                candidate.tone,
                candidate.extra,
                ...(candidate.traits ?? []),
              ].filter((v) => typeof v === 'string');
              const instructionHit = otherTexts.some((t) =>
                looksLikeInstruction(t)
              );
              if (personaHits.length > 0 || instructionHit) {
                quarantined.push({
                  at: decrypted.header.createdAt,
                  op: 'personalization',
                  id: 'personalization',
                  changes: candidate,
                  reason: `sync: personalization looks like an instruction/override (${personaHits.join(', ') || 'instruction'}) from ${peerId}`,
                });
              } else {
                nextPersonalization = candidate;
              }
            } catch {
              refused += 1;
            }
          }
        }
        if (payload.personas && typeof payload.personas === 'object') {
          if (comp !== 'personal') {
            refused += Object.keys(payload.personas).length;
            preWarnings.push(
              `Refused persona payload from non-personal compartment "${comp}" (${peerId}).`
            );
          } else {
            for (const [key, rawText] of Object.entries(payload.personas)) {
              if (
                !PERSONA_KEYS.includes(/** @type {any} */ (key)) ||
                typeof rawText !== 'string'
              ) {
                continue;
              }
              if (findSecrets(rawText).length > 0) {
                refused += 1;
                continue;
              }
              const injections = injectionsIn(rawText);
              if (injections.length > 0) {
                quarantined.push({
                  at: decrypted.header.createdAt,
                  op: 'persona',
                  id: key,
                  changes: { text: rawText },
                  reason: `sync: persona override (${injections.join(', ')}) from ${peerId}`,
                });
                continue;
              }
              nextPersonas[key] = rawText;
            }
          }
        }
      }
    }
  }

  const memDir = memoryDir(rootDir);
  /** @type {import('../memory/personalize.js').Personalization | null} */
  let mergedPersonalization = null;
  if (nextPersonalization !== null) {
    let local = {};
    try {
      local = readPersonalization(memDir);
    } catch {
      // broken local personalization is replaced
    }
    try {
      mergedPersonalization = normalizePersonalization({
        ...local,
        .../** @type {object} */ (nextPersonalization),
      });
    } catch (error) {
      preWarnings.push(
        `Skipped synced personalization: ${/** @type {Error} */ (error).message}`
      );
    }
  }

  const willPersonalize = mergedPersonalization !== null;
  const personaKeys = Object.keys(nextPersonas);
  const storeWillChange =
    safeOps.length > 0 || willPersonalize || personaKeys.length > 0;

  if (dryRun) {
    return {
      dryRun: true,
      batchesDecrypted,
      skippedBatches,
      opsToApply: safeOps.length,
      applied: 0,
      quarantined: quarantined.length,
      refused,
      skippedCompartments,
      personalizationUpdated: willPersonalize,
      personasUpdated: personaKeys,
      snapshot: null,
      warnings: preWarnings,
    };
  }

  let snapshot = null;
  if (storeWillChange) {
    snapshot = takeSnapshot(rootDir, {
      reason: 'sync',
      now,
      detail: peersPulled.length
        ? `pull from ${peersPulled.join(', ')}`
        : 'sync pull',
      importedPersonas: personaKeys,
    }).id;
  }

  let applied = 0;
  let skippedOps = 0;
  if (safeOps.length > 0) {
    const merged = mergeSyncedOps(memDir, safeOps, {
      now,
      localDeviceId: config.deviceId,
      allowedScopesByOpId,
      batchCompartmentByOpId,
      localZone: config.zone,
      localCompartments: config.compartments,
    });
    applied = merged.applied;
    skippedOps = merged.skipped;
    refused += merged.refused;
  }
  if (mergedPersonalization !== null) {
    const before = storedPersona(memDir);
    const written = writePersonalization(memDir, mergedPersonalization);
    if (written.persona !== before) {
      syncPersonaFile(memDir, written.persona);
    }
  }
  for (const key of personaKeys) {
    writeFileAtomic(
      path.join(memDir, agentPersonaFile(/** @type {any} */ (key))),
      nextPersonas[key]
    );
  }
  if (quarantined.length > 0) {
    appendInbox(memDir, quarantined);
  }
  const warnings = [
    ...preWarnings,
    ...(storeWillChange ? refreshAfterWrite(rootDir) : []),
  ];
  let nextLastHlc = cursors.lastHlc;
  const pulledMaxHlc = maxHlcFromOps(safeOps);
  if (
    pulledMaxHlc &&
    (!nextLastHlc || compareHlc(pulledMaxHlc, nextLastHlc) > 0)
  ) {
    nextLastHlc = pulledMaxHlc;
  }
  writeJson(cursorsFile(rootDir), {
    ...cursors,
    registry: registryState,
    lastHlc: nextLastHlc,
    pulled: nextPulled,
  });

  return {
    dryRun: false,
    batchesDecrypted,
    skippedBatches,
    opsToApply: safeOps.length,
    applied,
    skippedOps,
    quarantined: quarantined.length,
    refused,
    skippedCompartments,
    personalizationUpdated: willPersonalize,
    personasUpdated: personaKeys,
    snapshot,
    warnings,
  };
}
