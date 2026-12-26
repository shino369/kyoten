/**
 * `pnpm sync`: E2EE Git Vault memory sync.
 *
 * Syncs `user`-scope notes, allowlisted `repo`-scope notes, `personalization.json`,
 * and persona files via one append-only signed & encrypted stream per device
 * (`ops/<deviceId>/<seq>.enc.json`), encrypted to every enrolled, non-revoked
 * device. Machine-local notes, secrets, `memory/config.json`, and
 * `memory/sync/identity.json` never leave the host.
 */
import fs from 'node:fs';
import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
} from 'node:crypto';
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
import { INSTRUCTIONS_FILE, instructionsText } from '../memory/render.js';
import { repoIdentity } from '../memory/repo.js';
import { takeSnapshot } from '../memory/snapshot.js';
import {
  CACHE_DIR,
  EDITABLE,
  LOG_FILE,
  MEMORY_DIR,
  MemoryError,
  NOTES_CACHE_FILE,
  assertNoSecrets,
  assertSpecificBlockingTriggers,
  compareHlc,
  formatHlc,
  isTaskDigest,
  maxHlcFromOps,
  memoryDir,
  mergeSyncedOps,
  nextHlc,
  normalizeInput,
  parseHlc,
  readJsonOrNull,
  readLog,
  replay,
} from '../memory/store.js';
import { findSecrets } from '../redact.js';
import {
  sharedFields,
  republishedFields,
  sharingHistory,
  publishedNoteId,
} from './sharing.js';
import { crossSpawn } from '../spawn.js';
import { readIfExists, withLock, writeFileAtomic } from '../task/store.js';
import {
  GENESIS_HASH,
  canonicalJson,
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
  signObject,
  signRegistry,
  verifyBatchEnvelope,
  verifyObject,
  verifyRegistry,
} from './crypto.js';

export const SYNC_SUBDIR = 'sync';
export const SYNC_MODES = /** @type {const} */ (['full', 'receive', 'off']);
export const ENROLLED_MODES = /** @type {const} */ (['full', 'receive']);
/** Maximum future wall-clock skew accepted from a remote peer's HLC (24h). */
export const MAX_HLC_SKEW_MS = 24 * 60 * 60 * 1000;

const DEVICES_FILE = 'devices.json';
const DEVICES_SIG_FILE = 'devices.json.sig';
const CONSOLIDATION_DIR = 'consolidation';
const LEGACY_CONSOLIDATION_FILE = 'consolidation.json';
const OPS_DIR = 'ops';
const VAULT_LOCK_DIR = 'vault-op';
const VAULT_LOCK_TIMEOUT_MS = 30_000;
const VAULT_LOCK_STALE_MS = 10 * 60_000;
export const VAULT_LOCKED_RE = /^Sync is locked by another process/;
const BATCH_FILE_RE = /^(\d+)\.enc\.json$/;
const LEGACY_ID_RE = /^([mt])([1-9]\d*)$/;
const V2_ID_RE = /^([mt])-([0-9a-f]{4,8})-([1-9]\d*)$/;
const DELETED_ARTIFACT_DIGEST = '__deleted__';

/**
 * @typedef {typeof SYNC_MODES[number]} SyncMode
 * @typedef {typeof ENROLLED_MODES[number]} EnrolledMode
 * @typedef {import('./crypto.js').PublicDevice} PublicDevice
 * @typedef {import('./crypto.js').DevicePrivateKeys} DevicePrivateKeys
 * @typedef {import('../memory/store.js').Op} Op
 * @typedef {import('../spawn.js').Spawn} Spawn
 *
 * @typedef {object} SyncConfig
 * @property {number} version
 * @property {string} deviceId
 * @property {string} name
 * @property {SyncMode} mode
 * @property {string} vault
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
 * @typedef {{ at: string, deviceId: string, deviceName: string }} SharedConsolidation
 *
 * @typedef {object} SyncCursors
 * @property {number} pushedLogOps
 * @property {string[]} [pushedOpIds]
 * @property {string | null} lastHlc
 * @property {RegistryWatermark | null} [registry]
 * @property {number} [minRegistryEpoch]
 * @property {SharedConsolidation | null} [sharedConsolidation]
 * @property {string | null} [pendingConsolidationAt]
 * @property {boolean} [firstPushConfirmed]
 * @property {Record<string, string>} pushedArtifacts
 * @property {Record<string, string>} [artifactHlcs]
 * @property {Record<string, string>} [legacyExportTags]
 * @property {string[]} [legacyDeviceTags]
 * @property {StreamCursor} pushed
 * @property {Record<string, StreamCursor>} pulled
 *
 * @typedef {{ version: number, epoch: number, updatedAt: string, devices: PublicDevice[] }} DeviceRegistry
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

/** @param {DeviceRegistry} registry */
const computeRegistryHash = (registry) => sha256Hex(canonicalJson(registry));

/**
 * Fast, fail-open local read of the configured sync mode without spawning git
 * or throwing. Returns `null` when sync is not initialized.
 *
 * @param {string} rootDir
 * @returns {SyncMode | null}
 */
export function readSyncMode(rootDir) {
  const cfg = /** @type {SyncConfig | null} */ (
    readJsonOrNull(configFile(rootDir))
  );
  if (
    !cfg ||
    typeof cfg.deviceId !== 'string' ||
    !SYNC_MODES.includes(/** @type {any} */ (cfg.mode))
  ) {
    return null;
  }
  return cfg.mode;
}

/**
 * Assign a stable sync `opId` to every op in a memory log (matches
 * `collectOutgoing`, surviving log rewrites from `pnpm memory undo`).
 *
 * @param {Op[]} ops
 * @param {string} deviceId
 * @returns {string[]}
 */
export function computeLogOpIds(ops, deviceId) {
  /** @type {Map<string, number>} */
  const hashCounts = new Map();
  return ops.map((op) => {
    if (typeof op.opId === 'string' && op.opId) {
      return op.opId.startsWith(`${deviceId}-`)
        ? op.opId
        : `${deviceId}-${op.opId}`;
    }
    const base = `${deviceId}-h${sha256Hex(canonicalJson(op)).slice(0, 12)}`;
    const count = (hashCounts.get(base) ?? 0) + 1;
    hashCounts.set(base, count);
    return count === 1 ? base : `${base}-${count}`;
  });
}

/**
 * Fast, fail-open local sync context for `pnpm memory undo`. Returns null
 * unless sync is initialized in `full` mode.
 *
 * @param {string} rootDir
 * @returns {{ deviceId: string, pushedOpIds: string[] | undefined, pushedLogOps: number, lastHlc: string | null } | null}
 */
export function readSyncUndoContext(rootDir) {
  const cfg = /** @type {SyncConfig | null} */ (
    readJsonOrNull(configFile(rootDir))
  );
  if (!cfg || typeof cfg.deviceId !== 'string' || cfg.mode !== 'full') {
    return null;
  }
  const cursors = readCursors(rootDir);
  return {
    deviceId: cfg.deviceId,
    pushedOpIds: cursors.pushedOpIds,
    pushedLogOps: cursors.pushedLogOps,
    lastHlc: cursors.lastHlc,
  };
}

/**
 * Read the locally cached shared consolidation record (from the vault) without
 * touching git or the network. Returns null if sync is not initialized or no
 * shared consolidation has been seen yet.
 *
 * @param {string} rootDir
 * @returns {SharedConsolidation | null}
 */
export function readSharedConsolidation(rootDir) {
  const data = /** @type {SyncCursors | null} */ (
    readJsonOrNull(cursorsFile(rootDir))
  );
  const sc = data?.sharedConsolidation;
  if (
    sc &&
    typeof sc === 'object' &&
    typeof sc.at === 'string' &&
    Number.isFinite(Date.parse(sc.at)) &&
    typeof sc.deviceId === 'string' &&
    typeof sc.deviceName === 'string'
  ) {
    return { at: sc.at, deviceId: sc.deviceId, deviceName: sc.deviceName };
  }
  return null;
}

/**
 * Serialize whole vault operations (`pushSync`, `pullSync`, `enrollDevice`,
 * `revokeDevice`, `importRootKey`) under a dedicated lock directory separate
 * from the cursor lock so overlapping commands never race on git or batch seq
 * numbers and never deadlock with `updateCursors`.
 *
 * @template T
 * @param {string} rootDir
 * @param {() => T} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {T}
 */
function withVaultLock(
  rootDir,
  fn,
  { timeoutMs = VAULT_LOCK_TIMEOUT_MS } = {}
) {
  const lockDir = path.join(syncDir(rootDir), VAULT_LOCK_DIR);
  fs.mkdirSync(lockDir, { recursive: true });
  return withLock(lockDir, fn, {
    label: 'Sync',
    timeoutMs,
    staleMs: VAULT_LOCK_STALE_MS,
  });
}

/**
 * Re-read `cursors.json` under the sync directory lock and merge only the keys
 * owned by the caller so overlapping pulls and pushes never write back stale
 * cursors.
 *
 * @param {string} rootDir
 * @param {(latest: SyncCursors) => SyncCursors} change
 * @returns {SyncCursors}
 */
function updateCursors(rootDir, change) {
  const dir = syncDir(rootDir);
  fs.mkdirSync(dir, { recursive: true });
  return withLock(
    dir,
    () => {
      const next = change(readCursors(rootDir));
      writeJson(cursorsFile(rootDir), next);
      return next;
    },
    { label: 'Sync cursors' }
  );
}

/**
 * @param {RegistryWatermark | null | undefined} a
 * @param {RegistryWatermark | null | undefined} b
 * @returns {RegistryWatermark | null}
 */
function newerRegistry(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return b.epoch > a.epoch ? b : a;
}

/**
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {string | null}
 */
function newerHlc(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareHlc(b, a) > 0 ? b : a;
}

/**
 * Normalize a persisted per-artifact HLC map, keeping only valid HLC strings.
 *
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function normalizeArtifactHlcs(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && parseHlc(v)) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merge two per-artifact HLC maps by keeping the newer HLC per artifact key.
 *
 * @param {Record<string, string> | undefined} base
 * @param {Record<string, string> | undefined} updates
 * @returns {Record<string, string>}
 */
function mergeArtifactHlcs(base, updates) {
  const merged = normalizeArtifactHlcs(base);
  for (const [k, v] of Object.entries(updates ?? {})) {
    if (typeof v !== 'string' || !parseHlc(v)) continue;
    const next = newerHlc(merged[k], v);
    if (next) merged[k] = next;
  }
  return merged;
}

/**
 * Normalize per-legacy-note export device tags (`m1` -> `aaaa`).
 *
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function normalizeLegacyExportTags(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (
      LEGACY_ID_RE.test(k) &&
      typeof v === 'string' &&
      /^[0-9a-f]{4,8}$/.test(v)
    ) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * @param {SharedConsolidation | null | undefined} a
 * @param {SharedConsolidation | null | undefined} b
 * @returns {SharedConsolidation | null}
 */
function newerConsolidation(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(b.at) > Date.parse(a.at) ? b : a;
}

/**
 * Mark a local consolidation timestamp to be published as a signed record on
 * the next `pushSync`. Best-effort no-op if sync is not initialized.
 *
 * @param {string} rootDir
 * @param {string} at ISO timestamp
 */
export function recordPendingConsolidation(rootDir, at) {
  if (!fs.existsSync(configFile(rootDir)) || !Number.isFinite(Date.parse(at))) {
    return;
  }
  updateCursors(rootDir, (latest) => ({
    ...latest,
    pendingConsolidationAt: at,
  }));
}

/**
 * Whether this machine has already confirmed and completed (or approved) its
 * first push. Purely local file read — never touches git or network.
 *
 * @param {string} rootDir
 * @returns {boolean}
 */
export function isFirstPushConfirmed(rootDir) {
  if (!fs.existsSync(configFile(rootDir))) return false;
  return Boolean(readCursors(rootDir).firstPushConfirmed);
}

/**
 * Verify a signed consolidation record from the vault against `registry`.
 * Must be signed by an enrolled, non-revoked `full` device, match `expectedDeviceId`
 * when read from `consolidation/<deviceId>.json`, and not be far in the future.
 *
 * @param {unknown} raw
 * @param {DeviceRegistry} registry
 * @param {Date} now
 * @param {string} [expectedDeviceId]
 * @returns {SharedConsolidation | null}
 */
function verifyConsolidationRecord(raw, registry, now, expectedDeviceId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = /** @type {Record<string, unknown>} */ (raw);
  if (
    rec.version !== 1 ||
    typeof rec.at !== 'string' ||
    typeof rec.deviceId !== 'string' ||
    typeof rec.deviceName !== 'string' ||
    typeof rec.signature !== 'string'
  ) {
    return null;
  }
  if (expectedDeviceId !== undefined && rec.deviceId !== expectedDeviceId) {
    return null;
  }
  const ms = Date.parse(rec.at);
  if (!Number.isFinite(ms) || ms > now.getTime() + MAX_HLC_SKEW_MS) {
    return null;
  }
  const author = registry.devices.find((d) => d.deviceId === rec.deviceId);
  if (!author || author.revokedAt || author.mode !== 'full') return null;
  const body = {
    version: 1,
    at: rec.at,
    deviceId: rec.deviceId,
    deviceName: rec.deviceName,
  };
  if (!verifyObject(body, rec.signature, author.ed25519PublicKey)) return null;
  return {
    at: rec.at,
    deviceId: author.deviceId,
    deviceName: author.name,
  };
}

/**
 * Scan and verify all per-device `consolidation/<deviceId>.json` records in
 * the vault (plus legacy `consolidation.json` if present) and return the newest.
 *
 * @param {string} vDir
 * @param {DeviceRegistry} registry
 * @param {Date} now
 * @returns {{ latest: SharedConsolidation | null, refused: number, warnings: string[] }}
 */
function readVaultConsolidation(vDir, registry, now) {
  /** @type {SharedConsolidation | null} */
  let latest = null;
  let refused = 0;
  /** @type {string[]} */
  const warnings = [];

  const consDir = path.join(vDir, CONSOLIDATION_DIR);
  assertNoVaultSymlink(vDir, consDir);
  if (fs.existsSync(consDir)) {
    const rawEntries = fs.readdirSync(consDir, { withFileTypes: true });
    for (const e of rawEntries) {
      if (e.isSymbolicLink()) {
        throw new SyncError(
          `Refused symlink inside vault: ${CONSOLIDATION_DIR}/${e.name}`
        );
      }
    }
    const entries = rawEntries
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();
    for (const fileName of entries) {
      const fileDeviceId = fileName.slice(0, -'.json'.length);
      const filePath = path.join(consDir, fileName);
      assertNoVaultSymlink(vDir, filePath);
      const verified = verifyConsolidationRecord(
        readJsonOrNull(filePath),
        registry,
        now,
        fileDeviceId
      );
      if (!verified) {
        refused += 1;
        warnings.push(
          `Refused invalid or unauthorized consolidation/${fileName} record in vault.`
        );
      } else {
        latest = newerConsolidation(latest, verified);
      }
    }
  }

  const legacyPath = path.join(vDir, LEGACY_CONSOLIDATION_FILE);
  assertNoVaultSymlink(vDir, legacyPath);
  if (fs.existsSync(legacyPath)) {
    const verified = verifyConsolidationRecord(
      readJsonOrNull(legacyPath),
      registry,
      now
    );
    if (!verified) {
      refused += 1;
      warnings.push(
        `Refused invalid or unauthorized ${LEGACY_CONSOLIDATION_FILE} record in vault.`
      );
    } else {
      latest = newerConsolidation(latest, verified);
    }
  }

  return { latest, refused, warnings };
}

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
 * Clamp a remote op's ISO timestamp (`at`) to `now + MAX_HLC_SKEW_MS` so a peer
 * cannot inject a far-future date onto Recent tasks or note metadata.
 *
 * @param {unknown} rawAt
 * @param {Date} now
 * @returns {string}
 */
function clampRemoteAt(rawAt, now) {
  const maxMs = now.getTime() + MAX_HLC_SKEW_MS;
  const parsed = typeof rawAt === 'string' ? Date.parse(rawAt) : NaN;
  if (!Number.isFinite(parsed)) return now.toISOString();
  if (parsed > maxMs) return new Date(maxMs).toISOString();
  return /** @type {string} */ (rawAt);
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

/**
 * @param {unknown} raw
 * @returns {StreamCursor}
 */
function normalizeStreamCursor(raw) {
  if (
    raw &&
    typeof raw === 'object' &&
    Number.isInteger(/** @type {any} */ (raw).seq) &&
    /** @type {any} */ (raw).seq >= 0 &&
    typeof (/** @type {any} */ (raw).lastHash) === 'string' &&
    /** @type {any} */ (raw).lastHash.length === 64
  ) {
    return {
      seq: /** @type {any} */ (raw).seq,
      lastHash: /** @type {any} */ (raw).lastHash,
    };
  }
  return { seq: 0, lastHash: GENESIS_HASH };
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
    const sc =
      data.sharedConsolidation &&
      typeof data.sharedConsolidation === 'object' &&
      typeof data.sharedConsolidation.at === 'string' &&
      Number.isFinite(Date.parse(data.sharedConsolidation.at)) &&
      typeof data.sharedConsolidation.deviceId === 'string' &&
      typeof data.sharedConsolidation.deviceName === 'string'
        ? {
            at: data.sharedConsolidation.at,
            deviceId: data.sharedConsolidation.deviceId,
            deviceName: data.sharedConsolidation.deviceName,
          }
        : null;
    const pushed = normalizeStreamCursor(data.pushed);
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
      minRegistryEpoch:
        Number.isInteger(data.minRegistryEpoch) &&
        /** @type {number} */ (data.minRegistryEpoch) >= 1
          ? data.minRegistryEpoch
          : (reg?.epoch ?? 0),
      sharedConsolidation: sc,
      pendingConsolidationAt:
        typeof data.pendingConsolidationAt === 'string' &&
        Number.isFinite(Date.parse(data.pendingConsolidationAt))
          ? data.pendingConsolidationAt
          : null,
      firstPushConfirmed:
        typeof data.firstPushConfirmed === 'boolean'
          ? data.firstPushConfirmed
          : pushed.seq > 0,
      pushedArtifacts: data.pushedArtifacts ?? {},
      artifactHlcs: normalizeArtifactHlcs(data.artifactHlcs),
      legacyExportTags: normalizeLegacyExportTags(data.legacyExportTags),
      legacyDeviceTags: Array.isArray(data.legacyDeviceTags)
        ? data.legacyDeviceTags.filter(
            (t) => typeof t === 'string' && /^[0-9a-f]{4,8}$/.test(t)
          )
        : [],
      pushed,
      pulled: data.pulled ?? {},
    };
  }
  return {
    pushedLogOps: 0,
    pushedOpIds: [],
    lastHlc: null,
    registry: null,
    minRegistryEpoch: 0,
    sharedConsolidation: null,
    pendingConsolidationAt: null,
    firstPushConfirmed: false,
    pushedArtifacts: {},
    artifactHlcs: {},
    legacyExportTags: {},
    legacyDeviceTags: [],
    pushed: { seq: 0, lastHash: GENESIS_HASH },
    pulled: {},
  };
}

/**
 * Reject symlinks anywhere along `targetPath` inside the vault checkout so a
 * malicious git host cannot redirect vault reads or writes outside `vDir`.
 *
 * @param {string} vDir
 * @param {string} targetPath
 */
function assertNoVaultSymlink(vDir, targetPath) {
  const root = path.resolve(vDir);
  const abs = path.resolve(targetPath);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SyncError(`Refused vault path outside checkout: ${targetPath}`);
  }
  if (!rel) return;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let stat;
    try {
      stat = fs.lstatSync(cur);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new SyncError(`Refused symlink inside vault: ${rel}`);
    }
  }
}

/**
 * Inspect this device's own verified head batch in `ops/<deviceId>/` so push
 * never reuses a published `seq` after a crash or cursor restore, and detects
 * registry rollback or stream truncation before writing.
 *
 * @param {string} vDir
 * @param {string} deviceId
 * @param {string} authorEd25519PublicKey
 * @returns {StreamCursor & { epoch: number }}
 */
function inspectOwnVaultStream(vDir, deviceId, authorEd25519PublicKey) {
  const opsRoot = path.join(vDir, OPS_DIR);
  const ownDir = path.join(opsRoot, deviceId);
  assertNoVaultSymlink(vDir, ownDir);
  if (!fs.existsSync(ownDir)) {
    return { seq: 0, lastHash: GENESIS_HASH, epoch: 0 };
  }
  /** @type {{ seq: number, file: string }[]} */
  const items = [];
  for (const name of fs.readdirSync(ownDir)) {
    const m = BATCH_FILE_RE.exec(name);
    if (!m) continue;
    items.push({ seq: Number(m[1]), file: path.join(ownDir, name) });
  }
  if (items.length === 0) {
    return { seq: 0, lastHash: GENESIS_HASH, epoch: 0 };
  }
  items.sort((a, b) => a.seq - b.seq);
  const head = items[items.length - 1];
  assertNoVaultSymlink(vDir, head.file);
  const verified = verifyBatchEnvelope({
    envelope: readJsonOrNull(head.file),
    authorEd25519PublicKey,
  });
  if (
    verified.header.deviceId !== deviceId ||
    verified.header.seq !== head.seq
  ) {
    throw new SyncError(
      `Own vault stream head mismatch for ${deviceId}#${head.seq}.`
    );
  }
  const epoch = Number.isInteger(verified.header.epoch)
    ? verified.header.epoch
    : 0;
  return { seq: head.seq, lastHash: verified.batchHash, epoch };
}

/**
 * Load and verify `devices.json` + `devices.json.sig` against the pinned root key,
 * enforcing monotonic registry epoch/hash anti-rollback.
 *
 * @param {string} rootDir
 * @param {string} vDir
 * @param {SyncConfig} config
 * @returns {{ registry: DeviceRegistry, rootPublicKey: string, registryState: RegistryWatermark }}
 */
function loadVerifiedRegistry(rootDir, vDir, config) {
  const devicesPath = path.join(vDir, DEVICES_FILE);
  const sigPath = path.join(vDir, DEVICES_SIG_FILE);
  assertNoVaultSymlink(vDir, devicesPath);
  assertNoVaultSymlink(vDir, sigPath);
  const registry = /** @type {DeviceRegistry | null} */ (
    readJsonOrNull(devicesPath)
  );
  const sig = readJsonOrNull(sigPath);
  if (
    !registry ||
    !Array.isArray(registry.devices) ||
    !Number.isInteger(registry.epoch) ||
    registry.epoch < 1
  ) {
    throw new SyncError('Vault registry devices.json is missing or invalid.');
  }
  if (!verifyRegistry(registry, sig, config.rootPublicKey)) {
    throw new SyncError(
      'Vault registry signature check failed (devices.json.sig does not match pinned root key).'
    );
  }
  const hash = computeRegistryHash(registry);
  const cursors = readCursors(rootDir);
  const minEpoch = Math.max(
    cursors.registry?.epoch ?? 0,
    cursors.minRegistryEpoch ?? 0
  );
  if (minEpoch > 0 && registry.epoch < minEpoch) {
    throw new SyncError(
      `Vault registry rollback detected: epoch ${registry.epoch} is lower than last seen epoch ${minEpoch}.`
    );
  }
  if (
    cursors.registry &&
    registry.epoch === cursors.registry.epoch &&
    hash !== cursors.registry.hash
  ) {
    throw new SyncError(
      `Vault registry equivocation detected at epoch ${registry.epoch}: digest mismatch.`
    );
  }
  const registryState = { epoch: registry.epoch, hash };
  if (
    !cursors.registry ||
    registry.epoch > cursors.registry.epoch ||
    registry.epoch > (cursors.minRegistryEpoch ?? 0)
  ) {
    updateCursors(rootDir, (latest) => ({
      ...latest,
      registry: newerRegistry(latest.registry, registryState),
      minRegistryEpoch: Math.max(latest.minRegistryEpoch ?? 0, registry.epoch),
    }));
  }
  return {
    registry,
    rootPublicKey: config.rootPublicKey,
    registryState,
  };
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
 * Re-home unpushed v2 notes created under a retired device identity to the
 * new device identity on `--new-device --force` re-keying so they are not
 * rejected by peers' `isNoteIdOwnedByPeer` checks and stranded locally.
 * For same-vault re-keys, preserves `pushedOpIds` for already-published ops
 * and retains legacy export/resolve tags for pre-sync `m<n>`/`t<n>` notes.
 *
 * @param {string} rootDir
 * @param {{
 *   oldDeviceId: string,
 *   newDeviceId: string,
 *   oldCursors: SyncCursors | null,
 *   sameVault: boolean,
 * }} params
 * @returns {{ pushedOpIds: string[], legacyExportTags: Record<string, string>, legacyDeviceTags: string[] }}
 */
function rehomeNotesForRekey(
  rootDir,
  { oldDeviceId, newDeviceId, oldCursors, sameVault }
) {
  const memDir = memoryDir(rootDir);
  const logPath = path.join(memDir, LOG_FILE);
  const oldDev4 = oldDeviceId.slice(0, 4);
  const newDev4 = newDeviceId.slice(0, 4);
  const priorLegacyTags = Array.isArray(oldCursors?.legacyDeviceTags)
    ? [...oldCursors.legacyDeviceTags]
    : [];
  const priorExportTags = normalizeLegacyExportTags(
    oldCursors?.legacyExportTags
  );
  if (!fs.existsSync(logPath)) {
    return {
      pushedOpIds: [],
      legacyExportTags: sameVault ? priorExportTags : {},
      legacyDeviceTags: sameVault ? priorLegacyTags : [],
    };
  }
  return withLock(
    memDir,
    () => {
      const { ops } = readLog(memDir);
      const oldOpIds = computeLogOpIds(ops, oldDeviceId);
      const oldPushedSet = sameVault
        ? new Set(
            Array.isArray(oldCursors?.pushedOpIds)
              ? oldCursors.pushedOpIds
              : oldOpIds.slice(0, oldCursors?.pushedLogOps ?? 0)
          )
        : new Set();

      let maxSeq = 0;
      for (const op of ops) {
        const id = op.op === 'add' ? op.note?.id : op.id;
        if (typeof id !== 'string') continue;
        const leg = LEGACY_ID_RE.exec(id);
        if (leg) maxSeq = Math.max(maxSeq, Number(leg[2]));
        const v2 = V2_ID_RE.exec(id);
        if (v2 && v2[2] === newDev4) maxSeq = Math.max(maxSeq, Number(v2[3]));
      }

      // Determine which notes were actually exported to (or received from) this vault.
      // Machine-local `add` ops are recorded in `pushedOpIds` when skipped on push,
      // so they must NOT count as exported unless a promoted `update` was pushed.
      /** @type {Set<string>} */
      const exportedBeforeRekey = new Set();
      if (sameVault) {
        ops.forEach((op, idx) => {
          const seen =
            oldPushedSet.has(oldOpIds[idx]) || typeof op.syncedAt === 'string';
          if (!seen) return;
          const id = publishedNoteId(op);
          if (id) exportedBeforeRekey.add(id);
        });
      }

      /** @type {Map<string, string>} */
      const idMap = new Map();
      /** @type {Record<string, string>} */
      const legacyExportTags = sameVault ? { ...priorExportTags } : {};
      /** @type {Set<number>} */
      const alreadyPublishedIdx = new Set();

      ops.forEach((op, idx) => {
        const rawId = op.op === 'add' ? op.note?.id : op.id;
        const noteExported =
          typeof rawId === 'string' && exportedBeforeRekey.has(rawId);
        const isPublished =
          sameVault &&
          noteExported &&
          (oldPushedSet.has(oldOpIds[idx]) || typeof op.syncedAt === 'string');
        if (isPublished) {
          alreadyPublishedIdx.add(idx);
          if (
            typeof rawId === 'string' &&
            LEGACY_ID_RE.test(rawId) &&
            !legacyExportTags[rawId]
          ) {
            legacyExportTags[rawId] = oldDev4;
          }
          return;
        }
        if (op.op !== 'add' || typeof op.note?.id !== 'string') return;
        const id = op.note.id;
        if (noteExported) return;
        // Re-home ALL unexported v2 notes (including machine-scope ones that may be
        // promoted to user/repo later) to the new device identity.
        const v2 = V2_ID_RE.exec(id);
        if (!v2 || isNoteIdOwnedByPeer(id, newDeviceId)) return;
        maxSeq += 1;
        idMap.set(id, `${v2[1]}-${newDev4}-${maxSeq}`);
      });

      let rewritten = false;
      const nextOps = ops.map((op, idx) => {
        if (alreadyPublishedIdx.has(idx)) return op;
        let next = op;
        if (!sameVault && typeof next.syncedAt === 'string') {
          const { syncedAt: _dropped, ...rest } = next;
          next = rest;
          rewritten = true;
        }
        if (
          next.op === 'add' &&
          next.note &&
          typeof next.note.id === 'string'
        ) {
          const mapped = idMap.get(next.note.id);
          const mappedSup =
            typeof next.note.supersedes === 'string'
              ? idMap.get(next.note.supersedes)
              : undefined;
          if (mapped || mappedSup) {
            rewritten = true;
            const parsedHlc = parseHlc(next.hlc);
            next = {
              ...next,
              ...(next.device ? { device: newDeviceId } : {}),
              ...(next.opId ? { opId: `${newDeviceId}-${next.opId}` } : {}),
              ...(parsedHlc
                ? {
                    hlc: formatHlc(
                      parsedHlc.ms,
                      parsedHlc.counter,
                      newDeviceId
                    ),
                  }
                : {}),
              note: {
                ...next.note,
                ...(mapped ? { id: mapped } : {}),
                ...(mappedSup ? { supersedes: mappedSup } : {}),
              },
            };
          }
        } else if (typeof next.id === 'string') {
          const mapped = idMap.get(next.id);
          const mappedKeeper =
            typeof next.keeperId === 'string'
              ? idMap.get(next.keeperId)
              : undefined;
          if (mapped || mappedKeeper) {
            rewritten = true;
            const parsedHlc = parseHlc(next.hlc);
            next = {
              ...next,
              ...(mapped ? { id: mapped } : {}),
              ...(mappedKeeper ? { keeperId: mappedKeeper } : {}),
              ...(next.device ? { device: newDeviceId } : {}),
              ...(next.opId ? { opId: `${newDeviceId}-${next.opId}` } : {}),
              ...(parsedHlc
                ? {
                    hlc: formatHlc(
                      parsedHlc.ms,
                      parsedHlc.counter,
                      newDeviceId
                    ),
                  }
                : {}),
            };
          }
        }
        return next;
      });

      if (rewritten) {
        writeFileAtomic(
          logPath,
          nextOps.map((op) => `${JSON.stringify(op)}\n`).join('')
        );
        fs.rmSync(path.join(memDir, CACHE_DIR, NOTES_CACHE_FILE), {
          force: true,
        });
      }

      const newOpIds = computeLogOpIds(nextOps, newDeviceId);
      const pushedOpIds = sameVault
        ? [...alreadyPublishedIdx].map((idx) => newOpIds[idx])
        : [];
      const legacyDeviceTags = sameVault
        ? [...new Set([...priorLegacyTags, ...Object.values(legacyExportTags)])]
        : [];
      return { pushedOpIds, legacyExportTags, legacyDeviceTags };
    },
    { label: 'Memory' }
  );
}

/** Keep the reservation across asynchronous polling. Use a short filesystem
 * lock to claim, recover or release the reservation.
 * @param {string} rootDir */
export function reserveDevice(rootDir) {
  const dir = path.join(syncDir(rootDir), 'joining');
  const lease = path.join(dir, 'pid');
  fs.mkdirSync(dir, { recursive: true });
  withLock(dir, () => {
    if (fs.existsSync(lease)) {
      const pid = Number(fs.readFileSync(lease, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid < 1)
        throw new Error('Invalid pairing reservation.');
      try {
        process.kill(pid, 0);
        throw new Error('Pairing already in progress.');
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'EPERM') throw new Error('Pairing already in progress.');
        if (code !== 'ESRCH') throw error;
      }
    }
    writeFileAtomic(lease, String(process.pid));
  });
  let active = true;
  return {
    init(/** @type {Parameters<typeof initSyncUnlocked>[1]} */ options) {
      if (!active) throw new SyncError('Device reservation has ended.');
      return initSyncUnlocked(rootDir, options);
    },
    release() {
      if (!active) return;
      withLock(dir, () => {
        if (
          fs.existsSync(lease) &&
          fs.readFileSync(lease, 'utf8') === String(process.pid)
        )
          fs.rmSync(lease, { force: true });
      });
      active = false;
    },
  };
}

/** Check a signed enrollment against both locally held keys, even on retries.
 * @param {string} rootDir @param {PublicDevice} device */
export function matchesDeviceIdentity(rootDir, device) {
  const identity = readIdentity(rootDir);
  return (
    device.deviceId === identity.deviceId &&
    device.ed25519PublicKey ===
      deriveEd25519PublicKey(identity.ed25519PrivateKey) &&
    device.x25519PublicKey === deriveX25519PublicKey(identity.x25519PrivateKey)
  );
}

/** @typedef {ReturnType<typeof reserveDevice>} DeviceReservation */

/** @param {string} rootDir @param {Parameters<typeof initSyncUnlocked>[1]} options */
export function initSync(rootDir, options) {
  const reservation = reserveDevice(rootDir);
  try {
    return reservation.init(options);
  } finally {
    reservation.release();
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
 *   mode?: string,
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
function initSyncUnlocked(
  rootDir,
  {
    vault,
    name,
    mode,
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
  const resolvedMode = assertMode(
    mode ??
      (!replacingIdentity && existingConfig?.mode
        ? existingConfig.mode
        : mdmHint
          ? 'receive'
          : 'full')
  );
  const resolvedRepoAllowlist =
    repoAllowlist ??
    (!replacingIdentity && Array.isArray(existingConfig?.repoAllowlist)
      ? existingConfig.repoAllowlist
      : []);

  /** @type {PublicDevice} */
  let publicDevice;
  /** @type {DevicePrivateKeys} */
  let privateKeys;
  if (replacingIdentity) {
    const generated = generateDeviceIdentity({
      name: effectiveName,
      mode: resolvedMode === 'full' ? 'full' : 'receive',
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
      mode: resolvedMode === 'full' ? 'full' : 'receive',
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
    git(run, ['clone', '-q', '--', resolvedVault, stagingDir]);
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
    assertNoVaultSymlink(stagingDir, existingRegPath);
    assertNoVaultSymlink(stagingDir, existingSigPath);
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
        if (!verifyRegistry(existingReg, existingSig, trimmedKey)) {
          throw new SyncError(
            'Existing vault devices.json.sig failed signature verification against --root-key.'
          );
        }
        pinnedRootKey = trimmedKey;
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
        if (
          !verifyRegistry(
            existingReg,
            existingSig,
            existingConfig.rootPublicKey
          )
        ) {
          throw new SyncError(
            'Existing vault devices.json.sig does not match the locally pinned root key.',
            'Pass --root-key or --root-fingerprint with --force to switch to a different vault.'
          );
        }
        pinnedRootKey = existingConfig.rootPublicKey;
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
      // same vault, and refuse switching to an unrelated vault without --force.
      if (!replacingIdentity) {
        const priorRootPub = existingConfig?.rootPublicKey ?? '';
        const sameVault =
          Boolean(priorRootPub) && pinnedRootKey === priorRootPub;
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
    mode: resolvedMode,
    vault: resolvedVault,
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
  const sameVaultRekey =
    replacingIdentity &&
    Boolean(existingIdentity) &&
    Boolean(existingConfig?.rootPublicKey) &&
    existingConfig?.rootPublicKey === pinnedRootKey;
  const rekeyedState =
    replacingIdentity && existingIdentity
      ? rehomeNotesForRekey(rootDir, {
          oldDeviceId: existingIdentity.deviceId,
          newDeviceId: publicDevice.deviceId,
          oldCursors: existingCursors,
          sameVault: sameVaultRekey,
        })
      : null;

  /** @type {SyncCursors} */
  const cursors =
    preserveCursors && existingCursors
      ? {
          ...existingCursors,
          registry: initialRegistryState ?? existingCursors.registry ?? null,
        }
      : {
          pushedLogOps: 0,
          pushedOpIds: rekeyedState ? rekeyedState.pushedOpIds : [],
          lastHlc: sameVaultRekey ? (existingCursors?.lastHlc ?? null) : null,
          registry: initialRegistryState,
          minRegistryEpoch: initialRegistryState?.epoch ?? 0,
          pushedArtifacts: sameVaultRekey
            ? { ...(existingCursors?.pushedArtifacts ?? {}) }
            : {},
          artifactHlcs: sameVaultRekey
            ? { ...(existingCursors?.artifactHlcs ?? {}) }
            : {},
          legacyExportTags: rekeyedState ? rekeyedState.legacyExportTags : {},
          legacyDeviceTags: rekeyedState ? rekeyedState.legacyDeviceTags : [],
          pushed: { seq: 0, lastHash: GENESIS_HASH },
          pulled: {},
        };

  writeJson(identityFile(rootDir), identity, true);
  writeJson(pubFile(rootDir), publicDevice);
  writeJson(configFile(rootDir), config);
  if (preserveCursors) {
    updateCursors(rootDir, (latest) => ({
      ...latest,
      registry: newerRegistry(latest.registry, initialRegistryState),
    }));
  } else {
    writeJson(cursorsFile(rootDir), cursors);
  }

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
 * Return the local repository allowlist for syncing `repo`-scope notes.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
export function listSyncRepos(rootDir) {
  const config = readSyncConfig(rootDir);
  return Array.isArray(config.repoAllowlist) ? [...config.repoAllowlist] : [];
}

/**
 * Add a repository entry (name, remote hash, or `name#hash`) to the sync allowlist.
 *
 * @param {string} rootDir
 * @param {string} repo
 * @returns {{ repo: string, added: boolean, repoAllowlist: string[] }}
 */
export function addSyncRepo(rootDir, repo) {
  const entry = typeof repo === 'string' ? repo.trim() : '';
  if (!entry) {
    throw new SyncError(
      'Repository name or identity is required.',
      'Run pnpm sync repos add <name|hash|name#hash>'
    );
  }
  const config = readSyncConfig(rootDir);
  const current = Array.isArray(config.repoAllowlist)
    ? config.repoAllowlist
    : [];
  if (current.includes(entry)) {
    return { repo: entry, added: false, repoAllowlist: [...current] };
  }
  const repoAllowlist = [...current, entry];
  writeJson(configFile(rootDir), { ...config, repoAllowlist });
  return { repo: entry, added: true, repoAllowlist };
}

/**
 * Remove a repository entry from the sync allowlist.
 *
 * @param {string} rootDir
 * @param {string} repo
 * @returns {{ repo: string, removed: boolean, repoAllowlist: string[] }}
 */
export function removeSyncRepo(rootDir, repo) {
  const entry = typeof repo === 'string' ? repo.trim() : '';
  if (!entry) {
    throw new SyncError(
      'Repository name or identity is required.',
      'Run pnpm sync repos rm <name|hash|name#hash>'
    );
  }
  const config = readSyncConfig(rootDir);
  const current = Array.isArray(config.repoAllowlist)
    ? config.repoAllowlist
    : [];
  const repoAllowlist = current.filter((item) => item !== entry);
  const removed = repoAllowlist.length !== current.length;
  if (removed) {
    writeJson(configFile(rootDir), { ...config, repoAllowlist });
  }
  return { repo: entry, removed, repoAllowlist };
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
  if (fs.existsSync(path.join(vDir, DEVICES_FILE))) {
    const loaded = loadVerifiedRegistry(rootDir, vDir, config);
    devices = loaded.registry.devices;
    epoch = loaded.registry.epoch;
  }
  return {
    initialized: true,
    isOwner: Boolean(identity.rootPrivateKey),
    mdmHint: detectMdmHint(),
    rootPublicKey: config.rootPublicKey,
    rootFingerprint: keyFingerprint(config.rootPublicKey),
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
  readSyncConfig(rootDir);
  return withVaultLock(rootDir, () => {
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
  });
}

/**
 * Never rebase a snapshot onto unseen changes. Publish it from an isolated
 * checkout so a rejected push cannot be retried by an unrelated sync later.
 * @template T
 * @param {string} rootDir
 * @param {Spawn} run
 * @param {(checkout:string)=>T} publish
 */
function withSeedCheckout(rootDir, run, publish) {
  const config = readSyncConfig(rootDir);
  if (config.mode !== 'full' || !readIdentity(rootDir).rootPrivateKey)
    throw new SyncError('Only a full vault owner can seed devices.');
  const live = vaultDir(rootDir);
  const pending = () =>
    new SyncError(
      'Resolve pending vault changes before publishing a snapshot.',
      'Check the local vault checkout for unfinished changes or a failed push, then retry.'
    );
  if (git(run, ['-C', live, 'status', '--porcelain']).stdout.trim())
    throw pending();
  const head = git(run, ['-C', live, 'rev-parse', 'HEAD']).stdout.trim();
  const tmp = fs.mkdtempSync(path.join(syncDir(rootDir), 'seed-'));
  try {
    git(run, [
      'clone',
      '-q',
      '--reference-if-able',
      live,
      '--',
      config.vault,
      tmp,
    ]);
    // A failed previous push can leave live one epoch or sequence ahead.
    // Publishing from origin is safe only if live can fast-forward to it.
    if (
      git(run, ['-C', tmp, 'merge-base', '--is-ancestor', head, 'HEAD'], {
        allowFail: true,
      }).status !== 0
    )
      throw pending();
    const result = publish(tmp);
    gitPullIfReady(run, live);
    return result;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** @typedef {import('./pair/proof.js').Proposal} PairProposal
 * @typedef {{owner:import('./pair/proof.js').Owner,authorize:()=>void}} PairGuard */

/** @param {string} rootDir @param {string} [checkout] */
export function pairingOwnerState(rootDir, checkout = vaultDir(rootDir)) {
  const config = readSyncConfig(rootDir);
  const identity = readIdentity(rootDir);
  const { registry, registryState } = loadVerifiedRegistry(
    rootDir,
    checkout,
    config
  );
  const owner = registry.devices.find((d) => d.deviceId === config.deviceId);
  if (
    config.mode !== 'full' ||
    !identity.rootPrivateKey ||
    owner?.mode !== 'full' ||
    owner.revokedAt ||
    deriveEd25519PublicKey(identity.ed25519PrivateKey) !==
      owner.ed25519PublicKey ||
    deriveEd25519PublicKey(identity.rootPrivateKey) !== config.rootPublicKey
  )
    throw new SyncError('Pairing requires an active full vault owner.');
  return {
    rootPublicKey: config.rootPublicKey,
    ownerId: config.deviceId,
    ...registryState,
  };
}

/** Sign only a fresh pairing proof, never an arbitrary server payload.
 * @param {string} rootDir @param {PairProposal} request @param {unknown} envelope @param {string} issuer */
export function provePairing(rootDir, request, envelope, issuer) {
  const keys = readIdentity(rootDir);
  const { payload } = decryptBatch({
    envelope,
    recipientDeviceId: request.device.deviceId,
    recipientX25519PrivateKey: keys.x25519PrivateKey,
    authorEd25519PublicKey: issuer,
  });
  const data = /** @type {any} */ (payload);
  const digest = sha256Hex(canonicalJson(request));
  if (
    data?.kind !== 'kyoten-pair-v1' ||
    data.request !== digest ||
    typeof data.secret !== 'string' ||
    !/^[\w-]{43}$/.test(data.secret)
  )
    throw new SyncError('Invalid pairing challenge.');
  const proof = {
    kind: 'kyoten-pair-v1',
    request: digest,
    secret: data.secret,
  };
  return {
    signature: signObject(proof, keys.ed25519PrivateKey),
    secret: data.secret,
  };
}

/** Offline QR handoff. Both sides derive the same domain-separated
 * confirmation value. Only the new device signs it, and neither side
 * exports the shared secret. The owner key comes from the pinned registry.
 * @param {string} rootDir @param {PairProposal} request @param {number} expires
 * @param {string} nonce @param {string} [signature] */
export function pairingQRProof(rootDir, request, expires, nonce, signature) {
  const keys = readIdentity(rootDir);
  const { device, owner, withCurrent } = request;
  const config = readSyncConfig(rootDir);
  const { registry } = loadVerifiedRegistry(rootDir, vaultDir(rootDir), config);
  const issuer = registry.devices.find(
    (d) => d.deviceId === owner.ownerId && d.mode === 'full' && !d.revokedAt
  );
  if (
    !issuer ||
    keys.deviceId !==
      (signature === undefined ? device.deviceId : issuer.deviceId)
  )
    throw new SyncError('Wrong QR approval device.');
  const peer = signature === undefined ? issuer : device;
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: Buffer.from(keys.x25519PrivateKey, 'base64url'),
      type: 'pkcs8',
      format: 'der',
    }),
    publicKey: createPublicKey({
      key: Buffer.from(peer.x25519PublicKey, 'base64url'),
      type: 'spki',
      format: 'der',
    }),
  });
  const digest = sha256Hex(
    canonicalJson({ owner, device, withCurrent, expires, nonce })
  );
  const check = hkdfSync(
    'sha256',
    shared,
    Buffer.from(digest, 'hex'),
    'kyoten-pair-qr-v1',
    32
  );
  const proof = {
    kind: 'kyoten-pair-qr-v1',
    digest,
    confirmation: Buffer.from(check).toString('base64url'),
  };
  if (signature === undefined) return signObject(proof, keys.ed25519PrivateKey);
  if (!verifyObject(proof, signature, device.ed25519PublicKey))
    throw new SyncError('Invalid QR proof.');
  return digest;
}

/** Check the signed registry independently of the HTTP response before enabling sync.
 * @param {string} rootDir @param {PairProposal} request */
export function completePairing(rootDir, request, waitIfPending = false) {
  return withVaultLock(rootDir, () => {
    const config = readSyncConfig(rootDir);
    const dir = vaultDir(rootDir);
    const { device, owner, withCurrent } = request;
    gitPullIfReady(crossSpawn(), dir);
    const verified = loadVerifiedRegistry(rootDir, dir, config);
    const { registry } = verified;
    const added = registry.devices.find((d) => d.deviceId === device.deviceId);
    if (waitIfPending && !added && registry.epoch === owner.epoch) return null;
    if (
      config.mode !== 'off' ||
      config.rootPublicKey !== owner.rootPublicKey ||
      config.deviceId !== device.deviceId ||
      registry.epoch <= owner.epoch ||
      !added ||
      added.revokedAt ||
      added.mode !== device.mode ||
      added.name !== device.name ||
      added.ed25519PublicKey !== device.ed25519PublicKey ||
      added.x25519PublicKey !== device.x25519PublicKey ||
      (withCurrent
        ? added.initialSnapshot?.issuer !== owner.ownerId
        : Boolean(added.initialSnapshot))
    )
      throw new SyncError(
        'Signed registration does not match the approved request.'
      );
    // Use the exact checkout that was just authenticated for the first
    // pull. No second Git refresh or lock gap may change the recipient.
    const paired = setSyncMode(rootDir, device.mode);
    try {
      const pull = pullSyncUnlocked(rootDir, {}, verified);
      return { mode: paired.mode, deviceId: paired.deviceId, pull };
    } catch (error) {
      setSyncMode(rootDir, 'off');
      throw new SyncError(
        `Device ${paired.deviceId} is enrolled but sync is off. Initial pull failed. ${/** @type {Error} */ (error).message}`,
        `Verify the signed device and fix the vault, then run pnpm sync mode ${paired.mode} and pnpm sync pull.`
      );
    }
  });
}

/**
 * Enroll a peer device's public bundle (`device-pub.json`) into the root-signed registry.
 * The bundle's requested mode is untrusted; by default the owner grants `receive`
 * unless explicitly widened via `mode: 'full'`.
 *
 * @param {string} rootDir
 * @param {{
 *   pubkey: PublicDevice | string,
 *   pairing?: PairGuard,
 *   withCurrent?: boolean,
 *   name?: string,
 *   mode?: string,
 *   now?: Date,
 *   run?: Spawn,
 * }} options
 */
export function enrollDevice(rootDir, options) {
  readSyncConfig(rootDir);
  return withVaultLock(rootDir, () =>
    options.withCurrent || options.pairing
      ? withSeedCheckout(rootDir, options.run ?? crossSpawn(), (checkout) =>
          enrollDeviceUnlocked(rootDir, options, checkout)
        )
      : enrollDeviceUnlocked(rootDir, options, vaultDir(rootDir))
  );
}

/**
 * @param {string} rootDir
 * @param {{
 *   pubkey: PublicDevice | string,
 *   pairing?: PairGuard,
 *   withCurrent?: boolean,
 *   name?: string,
 *   mode?: string,
 *   now?: Date,
 *   run?: Spawn,
 * }} options
 * @param {string} vDir
 */
function enrollDeviceUnlocked(
  rootDir,
  {
    pubkey,
    pairing,
    name,
    mode,
    withCurrent = false,
    now = new Date(),
    run = crossSpawn(),
  },
  vDir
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
  const grantedMode = mode !== undefined ? assertEnrolledMode(mode) : 'receive';

  if (!withCurrent && !pairing) gitPullIfReady(run, vDir);
  const loaded = loadVerifiedRegistry(rootDir, vDir, config);
  const reg = loaded.registry;
  if (
    pairing &&
    canonicalJson(pairing.owner) !==
      canonicalJson(pairingOwnerState(rootDir, vDir))
  )
    throw new SyncError('The vault changed. Request a new approval.');
  /** @type {PublicDevice} */
  const device = {
    deviceId: rawPub.deviceId,
    name: (name ?? rawPub.name ?? rawPub.deviceId).trim(),
    mode: grantedMode,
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
  if ((withCurrent || pairing) && nextDevices.length !== reg.devices.length)
    throw new SyncError(
      'Device id already enrolled. Use device seed for an active device.'
    );
  nextDevices.push(device);
  /** @type {DeviceRegistry} */
  const nextReg = {
    version: 1,
    epoch: reg.epoch + 1,
    updatedAt: now.toISOString(),
    devices: nextDevices,
  };
  const seed = withCurrent
    ? stageSeed(
        rootDir,
        vDir,
        config,
        identity,
        nextReg,
        device.deviceId,
        now,
        false
      )
    : null;
  if (seed)
    device.initialSnapshot = { issuer: config.deviceId, ...seed.cursor };
  pairing?.authorize();
  const sig = signRegistry(
    nextReg,
    identity.rootPrivateKey,
    loaded.rootPublicKey,
    now
  );
  writeJson(path.join(vDir, DEVICES_FILE), nextReg);
  writeJson(path.join(vDir, DEVICES_SIG_FILE), sig);
  gitCommitAndPush(
    run,
    vDir,
    `chore(sync): enroll device ${device.deviceId}`,
    withCurrent || pairing ? { maxRetries: 1 } : {}
  );
  const enrolledState = {
    epoch: nextReg.epoch,
    hash: computeRegistryHash(nextReg),
  };
  updateCursors(rootDir, (latest) => ({
    ...latest,
    registry: newerRegistry(latest.registry, enrolledState),
    ...(seed ? { pushed: seed.cursor } : {}),
  }));
  return { device, epoch: nextReg.epoch, ...(seed ? { seed } : {}) };
}

/**
 * Send a new, recipient-only checkpoint without replaying old plaintext or
 * resetting any push/pull cursors. The owner attests to the current state
 * because it may include notes originally created by other full devices.
 * @param {string} rootDir
 * @param {string} deviceId
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn }} [options]
 */
export function seedDevice(
  rootDir,
  deviceId,
  { dryRun = false, now = new Date(), run = crossSpawn() } = {}
) {
  readSyncConfig(rootDir);
  return withVaultLock(rootDir, () =>
    withSeedCheckout(rootDir, run, (vDir) => {
      const config = readSyncConfig(rootDir);
      const identity = readIdentity(rootDir);
      const { registry, registryState } = loadVerifiedRegistry(
        rootDir,
        vDir,
        config
      );
      const seed = stageSeed(
        rootDir,
        vDir,
        config,
        identity,
        registry,
        deviceId,
        now,
        dryRun
      );
      if (!dryRun) {
        gitCommitAndPush(run, vDir, `chore(sync): seed device ${deviceId}`, {
          maxRetries: 1,
        });
        updateCursors(rootDir, (latest) => ({
          ...latest,
          pushed: seed.cursor,
          registry: newerRegistry(latest.registry, registryState),
        }));
      }
      return seed;
    })
  );
}

/**
 * @param {string} rootDir
 * @param {string} vDir
 * @param {SyncConfig} config
 * @param {SyncIdentity} identity
 * @param {DeviceRegistry} registry
 * @param {string} deviceId
 * @param {Date} now
 * @param {boolean} dryRun
 */
function stageSeed(
  rootDir,
  vDir,
  config,
  identity,
  registry,
  deviceId,
  now,
  dryRun
) {
  const issuer = config.deviceId;
  const active = registry.devices.filter((d) => !d.revokedAt);
  const authors = active.filter((d) => d.mode === 'full');
  const target = active.find((d) => d.deviceId === deviceId);
  if (
    !identity.rootPrivateKey ||
    config.mode !== 'full' ||
    !authors.some((d) => d.deviceId === issuer)
  )
    throw new SyncError('Only a full vault owner can seed devices.');
  if (!target || deviceId === issuer)
    throw new SyncError('Expected another active device.');
  const cursors = readCursors(rootDir);
  for (const d of authors) {
    const head = inspectOwnVaultStream(vDir, d.deviceId, d.ed25519PublicKey);
    const seen =
      d.deviceId === issuer ? cursors.pushed : cursors.pulled[d.deviceId];
    if (
      head.epoch > registry.epoch ||
      head.seq !== (seen?.seq ?? 0) ||
      (head.seq && head.lastHash !== seen?.lastHash)
    )
      throw new SyncError(
        'Vault has changed. Pull and push before sending a snapshot.'
      );
  }
  const header = {
    version: 1,
    deviceId: issuer,
    epoch: registry.epoch,
    seq: cursors.pushed.seq + 1,
    prevHash: cursors.pushed.lastHash,
    createdAt: now.toISOString(),
  };
  const mem = memoryDir(rootDir);
  const data = withLock(
    mem,
    () => {
      const pending = collectOutgoing(rootDir, config, cursors, now);
      if (
        pending.payload.ops.length ||
        pending.warnings.length ||
        Object.keys(pending.changedArtifacts).length
      )
        throw new SyncError(
          'Unpublished changes. Review and push them before seeding a device.'
        );
      // Reuse the normal secret checks and artifact selection, but retain the
      // published clocks. A seed must never make an old setting win a race.
      const current = collectOutgoing(
        rootDir,
        config,
        { ...cursors, pushedArtifacts: {} },
        now
      );
      const { payload, changedArtifacts } = current;
      const keys = Object.keys(changedArtifacts);
      if (
        keys.some(
          (k) =>
            changedArtifacts[k] !== cursors.pushedArtifacts[k] ||
            !cursors.artifactHlcs?.[k]
        )
      )
        throw new SyncError(
          'Settings changed. Review and push before seeding.'
        );
      const clocks = cursors.artifactHlcs ?? {};
      payload.artifactHlcs = Object.fromEntries(
        keys.map((k) => [k, clocks[k]])
      );
      const log = readLog(mem);
      /** @type {Map<string,Record<string,string>>} */
      const stamps = new Map();
      /** @type {Map<string,import('../memory/store.js').MergeGuard[]>} */
      const guards = new Map();
      const { notes, problems } = replay(log.ops, stamps, guards);
      if (log.problems.length || problems.length)
        throw new SyncError('Cannot seed a damaged memory log.');
      const ids = computeLogOpIds(log.ops, issuer);
      const published = new Set(
        cursors.pushedOpIds ?? ids.slice(0, cursors.pushedLogOps)
      );
      const pendingIds = new Set();
      const { hidden: privateOps, privateIds } = sharingHistory(
        log.ops,
        repoAllowedFor(config, rootDir),
        (i) => published.has(ids[i])
      );
      /** @type {Map<string,Op>} */
      const last = new Map();
      log.ops.forEach((op, i) => {
        const id = String(op.note?.id ?? op.id);
        if (!privateOps.has(op) && !op.syncedAt && !published.has(ids[i]))
          pendingIds.add(id);
        const prev = last.get(id);
        if (
          !prev ||
          (op.hlc && prev.hlc
            ? compareHlc(op.hlc, prev.hlc) > 0
            : op.at >= prev.at)
        )
          last.set(id, op);
      });
      const repo = repoIdentity(rootDir);
      payload.ops = [];
      for (const note of notes) {
        // A late peer scope edit cannot authorize our unpublished draft.
        if (
          note.status === 'deleted' ||
          privateIds.has(note.id) ||
          pendingIds.has(note.id)
        )
          continue;
        const digest = isTaskDigest(note);
        if (note.scope === 'machine' && !digest) continue;
        const name = digest
          ? digestRepoName(note.source, note.text)
          : note.repo;
        const hash =
          (digest ? note.source.repoHash : note.repoHash) ??
          (name && repo?.name === name ? repo.hash : null);
        if (
          (note.scope === 'repo' || name) &&
          !isAllowedRepo(config.repoAllowlist, name, hash)
        )
          continue;
        const id = exportNoteId(
          note.id,
          cursors.legacyExportTags?.[note.id] ?? issuer.slice(0, 4)
        );
        // The owner attests to its accepted state. Retirement prevents new
        // writes but does not erase the provenance of a previously shared note.
        const origin = registry.devices.find((d) =>
          isNoteIdOwnedByPeer(id, d.deviceId)
        );
        const latest = last.get(note.id);
        if (!origin || origin.deviceId === deviceId || !latest) continue;
        const wire = sharedFields(note, id, hash);
        payload.ops.push({
          op: 'add',
          device: issuer,
          opId: `${issuer}-seed-${header.seq}-${id}`,
          seedStamps: stamps.get(note.id),
          seedGuards: guards.get(note.id),
          seedDates: {
            created: note.created,
            updated: note.updated,
            checked: note.checked,
          },
          at: latest.at,
          hlc: latest.hlc,
          note: wire,
        });
      }
      if (findSecrets(JSON.stringify(payload)).length)
        throw new SyncError('Cannot seed a snapshot containing a secret.');
      return payload;
    },
    { label: 'Memory' }
  );
  const body = { kind: 'kyoten-current-v1', header, target: deviceId, data };
  const envelope = encryptBatch({
    header,
    payload: {
      seed: body,
      signature: signObject(body, identity.rootPrivateKey),
    },
    recipients: [target],
    authorPrivateKey: identity.ed25519PrivateKey,
  });
  if (!dryRun) {
    const file = path.join(
      vDir,
      OPS_DIR,
      issuer,
      `${String(header.seq).padStart(6, '0')}.enc.json`
    );
    assertNoVaultSymlink(vDir, file);
    if (fs.existsSync(file))
      throw new SyncError('Refused to overwrite an existing batch.');
    writeJson(file, envelope);
  }
  return {
    deviceId,
    dryRun,
    notes: data.ops.length,
    settings: Object.keys(data.artifactHlcs ?? {}).length,
    cursor: { seq: header.seq, lastHash: envelope.batchHash },
  };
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
  readSyncConfig(rootDir);
  return withVaultLock(rootDir, () =>
    revokeDeviceUnlocked(rootDir, targetDeviceId, { now, run })
  );
}

/** @param {SyncConfig} config @param {string} rootDir */
function repoAllowedFor(config, rootDir) {
  const repo = repoIdentity(rootDir);
  return (/** @type {string|null} */ name, /** @type {string|null} */ hash) =>
    isAllowedRepo(
      config.repoAllowlist,
      name,
      hash ?? (name && repo?.name === name ? repo.hash : null)
    );
}

/**
 * @param {string} rootDir
 * @param {string} targetDeviceId
 * @param {{ now?: Date, run?: Spawn }} [options]
 */
function revokeDeviceUnlocked(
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
  // Emit a signed empty checkpoint batch at the new epoch so peers detect
  // devices.json rollbacks via header.epoch even before the next memory push.
  const cursors = readCursors(rootDir);
  const me = nextReg.devices.find((d) => d.deviceId === config.deviceId);
  /** @type {StreamCursor | null} */
  let checkpointCursor = null;
  if (me && !me.revokedAt && (!me.mode || me.mode === 'full')) {
    const vaultHead = inspectOwnVaultStream(
      vDir,
      config.deviceId,
      me.ed25519PublicKey
    );
    if (vaultHead.seq < cursors.pushed.seq) {
      throw new SyncError(
        `Own vault stream truncation detected for ${config.deviceId}: vault head is seq ${vaultHead.seq}, lower than local cursor seq ${cursors.pushed.seq}.`
      );
    }
    if (
      vaultHead.seq === cursors.pushed.seq &&
      vaultHead.seq > 0 &&
      vaultHead.lastHash !== cursors.pushed.lastHash
    ) {
      throw new SyncError(
        `Own vault stream head mismatch at seq ${vaultHead.seq}: local cursor does not match vault head.`
      );
    }
    const prev =
      vaultHead.seq > cursors.pushed.seq
        ? { seq: vaultHead.seq, lastHash: vaultHead.lastHash }
        : cursors.pushed;
    const seq = prev.seq + 1;
    const recipients = nextReg.devices.filter((d) => !d.revokedAt);
    const envelope = encryptBatch({
      payload: { ops: [] },
      header: {
        version: 1,
        deviceId: config.deviceId,
        epoch: nextReg.epoch,
        seq,
        prevHash: prev.lastHash,
        createdAt: revokedAt,
      },
      recipients: recipients.map((r) => ({
        deviceId: r.deviceId,
        x25519PublicKey: r.x25519PublicKey,
      })),
      authorPrivateKey: identity.ed25519PrivateKey,
    });
    const batchFile = path.join(
      vDir,
      OPS_DIR,
      config.deviceId,
      `${String(seq).padStart(6, '0')}.enc.json`
    );
    assertNoVaultSymlink(vDir, batchFile);
    if (fs.existsSync(batchFile)) {
      throw new SyncError(
        `Refused to overwrite existing batch file ${config.deviceId}#${seq}.`
      );
    }
    writeJson(batchFile, envelope);
    checkpointCursor = { seq, lastHash: envelope.batchHash };
  }
  gitCommitAndPush(run, vDir, `chore(sync): revoke device ${targetDeviceId}`);
  const revokedState = {
    epoch: nextReg.epoch,
    hash: computeRegistryHash(nextReg),
  };
  updateCursors(rootDir, (latest) => ({
    ...latest,
    registry: newerRegistry(latest.registry, revokedState),
    minRegistryEpoch: Math.max(latest.minRegistryEpoch ?? 0, nextReg.epoch),
    ...(checkpointCursor && checkpointCursor.seq > latest.pushed.seq
      ? { pushed: checkpointCursor }
      : {}),
  }));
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
 * Check whether a repo name / canonical remote hash is explicitly opted in
 * via `repoAllowlist` (empty list exports nothing).
 *
 * @param {string[]} repoAllowlist
 * @param {string | null} repo
 * @param {string | null} repoHash
 * @returns {boolean}
 */
function isAllowedRepo(repoAllowlist, repo, repoHash) {
  return (
    repoAllowlist.length > 0 &&
    Boolean(repo) &&
    repoAllowlist.some(
      (entry) =>
        entry === repo ||
        (repoHash !== null &&
          (entry === repoHash || entry === `${repo}#${repoHash}`))
    )
  );
}

/**
 * Extract the repository name from a task digest (`source.repo`, falling back
 * to a `Repo: <name>.` clause in legacy digest text so older digests are never
 * exported without allowlist opt-in).
 *
 * @param {import('../memory/store.js').Source | undefined} source
 * @param {string | undefined} text
 * @returns {string | null}
 */
function digestRepoName(source, text) {
  if (typeof source?.repo === 'string' && source.repo.trim()) {
    return source.repo.trim();
  }
  const match = /(?:^|\s)Repo:\s*([^.\n]+)\./m.exec(text ?? '');
  return match ? match[1].trim() : null;
}

/**
 * @param {string} rootDir
 * @param {SyncConfig} config
 * @param {SyncCursors} cursors
 * @param {Date} [now]
 * @param {boolean} [repair] Include bases missing from earlier snapshots on a normal push.
 */
function collectOutgoing(
  rootDir,
  config,
  cursors,
  now = new Date(),
  repair = false
) {
  const memDir = memoryDir(rootDir);
  const { ops } = readLog(memDir);
  const dev4 = config.deviceId.slice(0, 4);
  const repoId = repoIdentity(rootDir);

  let currentHlc = cursors.lastHlc;
  const logMaxHlc = maxHlcFromOps(ops);
  if (logMaxHlc && (!currentHlc || compareHlc(logMaxHlc, currentHlc) > 0)) {
    currentHlc = logMaxHlc;
  }
  for (const artHlc of Object.values(cursors.artifactHlcs ?? {})) {
    currentHlc = newerHlc(currentHlc, artHlc);
  }

  /** @type {Set<string>} */
  const exportedIds = new Set();

  // Assign a stable opId to every log op (survives log rewrites from pnpm memory undo).
  const opIds = computeLogOpIds(ops, config.deviceId);

  // Track already-pushed ops by opId (migrating smoothly from legacy pushedLogOps when absent).
  /** @type {Set<string>} */
  const pushedSet = new Set(
    Array.isArray(cursors.pushedOpIds)
      ? cursors.pushedOpIds
      : opIds.slice(0, cursors.pushedLogOps)
  );
  /** @type {Set<string>} */
  const nextPushedOpIds = new Set(pushedSet);
  const {
    hidden: privateOps,
    privateIds,
    promotions,
    recoveries,
  } = sharingHistory(ops, repoAllowedFor(config, rootDir), (i) =>
    pushedSet.has(opIds[i])
  );
  for (const [i, op] of ops.entries()) {
    if (!pushedSet.has(opIds[i]) && !op.syncedAt) continue;
    const id = publishedNoteId(op);
    if (id) exportedIds.add(id);
    else if (op.id && promotions.has(op)) exportedIds.add(op.id);
  }
  // Decide eligibility and project contents from exactly the same log.
  const activeNoteById = new Map(
    replay(ops).notes.map((note) => [note.id, note])
  );

  /** @type {{ ops: Op[], personalization?: unknown, personas?: Record<string, string | null>, instructions?: string, artifactHlcs?: Record<string, string> }} */
  const payload = { ops: [] };
  /** @type {string[]} */
  const warnings = [];

  /**
   * Scan the complete serialized outgoing op for secrets before queueing it.
   * Refused ops are NOT marked pushed so they can be fixed and retried.
   *
   * @param {Op} exportedOp
   * @param {string} opId
   * @returns {boolean}
   */
  const pushOutgoingOp = (exportedOp, opId) => {
    if (findSecrets(JSON.stringify(exportedOp)).length > 0) {
      warnings.push(`Skipped op ${opId}: contains a secret.`);
      return false;
    }
    nextPushedOpIds.add(opId);
    payload.ops.push(exportedOp);
    return true;
  };

  ops.forEach((op, idx) => {
    const recovery =
      repair &&
      op.id &&
      recoveries.get(op.id) === op &&
      (op.syncedAt || pushedSet.has(opIds[idx])) &&
      activeNoteById.get(op.id)?.status !== 'deleted';
    const opId = recovery ? `${opIds[idx]}-recovered` : opIds[idx];
    if (pushedSet.has(opId)) return;
    if (privateOps.has(op)) return;
    // Do not re-export ops that arrived via remote sync pull.
    if (!recovery && typeof op.syncedAt === 'string') {
      nextPushedOpIds.add(opId);
      return;
    }
    const rawId = op.op === 'add' ? /** @type {string} */ (op.note?.id) : op.id;
    if (typeof rawId !== 'string' || privateIds.has(rawId)) return;
    const current = activeNoteById.get(rawId);
    if (!current) return;
    const { scope, repo } = current;
    const isDigest = isTaskDigest(current);
    if (scope === 'machine' && !isDigest) return;
    const resolvedRepoHash =
      current.repoHash ??
      (scope === 'repo' && repoId?.name === repo
        ? (repoId?.hash ?? null)
        : null);
    const digestRepo = isDigest
      ? digestRepoName(current.source, current.text)
      : null;
    const digestRepoHash = digestRepo
      ? (current.source.repoHash ??
        (repoId?.name === digestRepo ? repoId.hash : null))
      : null;
    if (scope === 'repo' || digestRepo) {
      // Repo notes and repo task digests require explicit opt-in via repoAllowlist.
      const targetRepo = scope === 'repo' ? repo : digestRepo;
      const targetHash = scope === 'repo' ? resolvedRepoHash : digestRepoHash;
      if (!isAllowedRepo(config.repoAllowlist, targetRepo, targetHash)) return;
    }

    const legacyTag = cursors.legacyExportTags?.[rawId] ?? dev4;
    const mappedId = exportNoteId(rawId, legacyTag);
    const parsedOpHlc = parseHlc(op.hlc);
    /** @type {string} */
    let opHlc;
    if (parsedOpHlc) {
      opHlc =
        parsedOpHlc.node !== config.deviceId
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
      const exportedOp = {
        ...op,
        opId,
        device: config.deviceId,
        hlc: opHlc,
        note: {
          ...op.note,
          id: mappedId,
          ...(scope === 'repo' && resolvedRepoHash
            ? { repoHash: resolvedRepoHash }
            : {}),
        },
      };
      if (pushOutgoingOp(exportedOp, opId)) exportedIds.add(rawId);
      return;
    }

    const promoted = promotions.has(op) || op.republished === true;
    const restored = op.op === 'restore' && op.undelete === true;
    const published = exportedIds.has(rawId);
    if (!published || promoted || restored || recovery) {
      if (
        current &&
        current.status !== 'deleted' &&
        (current.scope !== 'machine' || isTaskDigest(current))
      ) {
        const note = sharedFields(
          current,
          mappedId,
          current.repoHash ?? resolvedRepoHash
        );
        const meta = {
          at: recovery ? `${current.updated}T00:00:00.000Z` : op.at,
          device: config.deviceId,
          hlc: opHlc,
        };
        // A device enrolled during the private/deleted interval lacks the
        // original add. Only the ID owner can supply that base as a normal op.
        if (isNoteIdOwnedByPeer(mappedId, config.deviceId)) {
          const base = {
            ...meta,
            op: 'add',
            opId: published ? `${opId}-base` : opId,
            note,
          };
          if (!pushOutgoingOp(base, opId)) return;
          exportedIds.add(rawId);
          if (!published) return;
        }
        if (recovery) return;
        if (promoted) {
          // Existing readers skip duplicate adds. Admit the replacement,
          // its undelete and its pin state together, including in quarantine.
          pushOutgoingOp(
            {
              ...meta,
              op: 'update',
              id: mappedId,
              opId: opId + '-set',
              set: op.publication ? op.set : republishedFields(note),
              republished: true,
              publication: op.publication ?? {
                pinned: note.pinned,
                archived: note.archived,
              },
            },
            opId
          );
          return;
        }
      } else if (!published) return;
    }

    pushOutgoingOp(
      {
        ...op,
        opId,
        device: config.deviceId,
        hlc: opHlc,
        id: mappedId,
        ...(typeof op.keeperId === 'string'
          ? {
              keeperId: exportNoteId(
                op.keeperId,
                cursors.legacyExportTags?.[op.keeperId] ?? dev4
              ),
            }
          : {}),
      },
      opId
    );
  });

  /** @type {Record<string, string>} */
  const nextArtifacts = { ...cursors.pushedArtifacts };
  /** @type {Record<string, string>} */
  const changedArtifacts = {};
  /** @type {Record<string, string>} */
  const changedArtifactHlcs = {};
  const allocArtifactHlc = () => {
    currentHlc = nextHlc(currentHlc, now.getTime(), config.deviceId);
    return currentHlc;
  };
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
      payload.personalization = parsed;
      nextArtifacts.personalization = digest;
      changedArtifacts.personalization = digest;
      changedArtifactHlcs.personalization = allocArtifactHlc();
    }
  } else if (
    nextArtifacts.personalization !== undefined &&
    nextArtifacts.personalization !== DELETED_ARTIFACT_DIGEST
  ) {
    payload.personalization = {};
    nextArtifacts.personalization = DELETED_ARTIFACT_DIGEST;
    changedArtifacts.personalization = DELETED_ARTIFACT_DIGEST;
    changedArtifactHlcs.personalization = allocArtifactHlc();
  }
  /** @type {Record<string, string | null>} */
  const changedPersonas = {};
  for (const key of PERSONA_KEYS) {
    const artKey = `persona:${key}`;
    const file = path.join(memDir, agentPersonaFile(key));
    const raw = readIfExists(file);
    if (raw === null || !personaFromMarkdown(raw)) {
      if (
        nextArtifacts[artKey] !== undefined &&
        nextArtifacts[artKey] !== DELETED_ARTIFACT_DIGEST
      ) {
        changedPersonas[key] = null;
        nextArtifacts[artKey] = DELETED_ARTIFACT_DIGEST;
        changedArtifacts[artKey] = DELETED_ARTIFACT_DIGEST;
        changedArtifactHlcs[artKey] = allocArtifactHlc();
      }
      continue;
    }
    const secrets = findSecrets(raw);
    if (secrets.length > 0) {
      throw new SyncError(
        `Refused to sync ${agentPersonaFile(key)}: matches secret rule (${secrets.join(', ')}).`
      );
    }
    const digest = sha256Hex(raw);
    if (nextArtifacts[artKey] !== digest) {
      changedPersonas[key] = raw;
      nextArtifacts[artKey] = digest;
      changedArtifacts[artKey] = digest;
      changedArtifactHlcs[artKey] = allocArtifactHlc();
    }
  }
  if (Object.keys(changedPersonas).length > 0) {
    payload.personas = changedPersonas;
  }
  const instRaw = readIfExists(path.join(memDir, INSTRUCTIONS_FILE));
  if (
    instRaw !== null &&
    (instructionsText(instRaw).length > 0 ||
      nextArtifacts.instructions !== undefined)
  ) {
    const secrets = findSecrets(instRaw);
    if (secrets.length > 0) {
      throw new SyncError(
        `Refused to sync ${INSTRUCTIONS_FILE}: matches secret rule (${secrets.join(', ')}).`
      );
    }
    const digest = sha256Hex(instRaw);
    if (nextArtifacts.instructions !== digest) {
      payload.instructions = instRaw;
      nextArtifacts.instructions = digest;
      changedArtifacts.instructions = digest;
      changedArtifactHlcs.instructions = allocArtifactHlc();
    }
  } else if (
    instRaw === null &&
    nextArtifacts.instructions !== undefined &&
    nextArtifacts.instructions !== DELETED_ARTIFACT_DIGEST
  ) {
    payload.instructions = '';
    nextArtifacts.instructions = DELETED_ARTIFACT_DIGEST;
    changedArtifacts.instructions = DELETED_ARTIFACT_DIGEST;
    changedArtifactHlcs.instructions = allocArtifactHlc();
  }
  if (Object.keys(changedArtifactHlcs).length > 0) {
    payload.artifactHlcs = changedArtifactHlcs;
  }

  return {
    payload,
    warnings,
    nextLogOps: ops.length,
    nextPushedOpIds: [...nextPushedOpIds],
    changedArtifacts,
    changedArtifactHlcs,
    nextLastHlc: currentHlc,
  };
}

/**
 * Encrypt and push memory/persona changes to the E2EE Git vault.
 * Refuses in `off` or `receive` mode. Serialized under `vault-op/.lock`.
 *
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn, consolidationAt?: string, lockTimeoutMs?: number }} [options]
 */
export function pushSync(rootDir, options = {}) {
  readSyncConfig(rootDir);
  return withVaultLock(
    rootDir,
    () => pushSyncUnlocked(rootDir, options),
    options.lockTimeoutMs !== undefined
      ? { timeoutMs: options.lockTimeoutMs }
      : undefined
  );
}

/**
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn, consolidationAt?: string }} [options]
 */
function pushSyncUnlocked(
  rootDir,
  { dryRun = false, now = new Date(), run = crossSpawn(), consolidationAt } = {}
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

  const {
    payload,
    warnings,
    nextLogOps,
    nextPushedOpIds,
    changedArtifacts,
    changedArtifactHlcs,
    nextLastHlc,
  } = collectOutgoing(rootDir, config, cursors, now, true);

  const hasChanges =
    payload.ops.length > 0 ||
    payload.personalization !== undefined ||
    payload.personas !== undefined ||
    payload.instructions !== undefined;

  const candidateConsAt =
    consolidationAt ?? cursors.pendingConsolidationAt ?? null;
  const existingVaultCons = readVaultConsolidation(vDir, registry, now).latest;
  /** @type {SharedConsolidation | null} */
  let nextConsRecord = null;
  if (
    typeof candidateConsAt === 'string' &&
    Number.isFinite(Date.parse(candidateConsAt)) &&
    (!existingVaultCons ||
      Date.parse(candidateConsAt) > Date.parse(existingVaultCons.at))
  ) {
    nextConsRecord = {
      at: candidateConsAt,
      deviceId: config.deviceId,
      deviceName: me.name,
    };
  }

  if (!hasChanges && !nextConsRecord) {
    return {
      dryRun,
      deviceId: config.deviceId,
      pushed: false,
      batch: null,
      consolidation: null,
      warnings,
    };
  }

  let batchSummary = null;
  const vaultHead = inspectOwnVaultStream(
    vDir,
    config.deviceId,
    me.ed25519PublicKey
  );
  if (vaultHead.epoch > registry.epoch) {
    throw new SyncError(
      `Vault registry rollback detected: own verified batch ${config.deviceId}#${vaultHead.seq} references epoch ${vaultHead.epoch}, newer than loaded devices.json epoch ${registry.epoch}.`
    );
  }
  if (vaultHead.seq < cursors.pushed.seq) {
    throw new SyncError(
      `Own vault stream truncation detected for ${config.deviceId}: vault head is seq ${vaultHead.seq}, lower than local cursor seq ${cursors.pushed.seq}.`
    );
  }
  if (
    vaultHead.seq === cursors.pushed.seq &&
    vaultHead.seq > 0 &&
    vaultHead.lastHash !== cursors.pushed.lastHash
  ) {
    throw new SyncError(
      `Own vault stream head mismatch at seq ${vaultHead.seq}: local cursor does not match vault head.`
    );
  }
  const prev =
    vaultHead.seq > cursors.pushed.seq
      ? { seq: vaultHead.seq, lastHash: vaultHead.lastHash }
      : cursors.pushed;
  let nextPushedCursor = prev;
  if (hasChanges) {
    const recipients = registry.devices.filter((d) => !d.revokedAt);
    const seq = prev.seq + 1;
    const header = {
      version: 1,
      deviceId: config.deviceId,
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
        `${String(seq).padStart(6, '0')}.enc.json`
      );
      assertNoVaultSymlink(vDir, file);
      if (fs.existsSync(file)) {
        throw new SyncError(
          `Refused to overwrite existing batch file ${config.deviceId}#${seq}.`
        );
      }
      writeJson(file, envelope);
    }
    nextPushedCursor = { seq, lastHash: envelope.batchHash };
    batchSummary = {
      seq,
      ops: payload.ops.length,
      hasPersonalization: payload.personalization !== undefined,
      personas: Object.keys(payload.personas ?? {}),
      hasInstructions: payload.instructions !== undefined,
      recipients: recipients.map((r) => r.deviceId),
    };
  }

  if (!dryRun) {
    if (nextConsRecord) {
      const body = {
        version: 1,
        at: nextConsRecord.at,
        deviceId: nextConsRecord.deviceId,
        deviceName: nextConsRecord.deviceName,
      };
      const consFile = path.join(
        vDir,
        CONSOLIDATION_DIR,
        `${config.deviceId}.json`
      );
      assertNoVaultSymlink(vDir, consFile);
      writeJson(consFile, {
        ...body,
        signature: signObject(body, identity.ed25519PrivateKey),
      });
    }
    gitCommitAndPush(
      run,
      vDir,
      batchSummary
        ? `chore(sync): push batch ${batchSummary.seq} from ${config.deviceId}`
        : `chore(sync): record consolidation from ${config.deviceId}`
    );
    const effectiveShared =
      nextConsRecord ??
      existingVaultCons ??
      cursors.sharedConsolidation ??
      null;
    updateCursors(rootDir, (latest) => ({
      ...latest,
      registry: newerRegistry(latest.registry, registryState),
      sharedConsolidation: newerConsolidation(
        latest.sharedConsolidation,
        effectiveShared
      ),
      pendingConsolidationAt:
        latest.pendingConsolidationAt === candidateConsAt
          ? null
          : (latest.pendingConsolidationAt ?? null),
      firstPushConfirmed: true,
      pushedLogOps: Math.max(latest.pushedLogOps, nextLogOps),
      pushedOpIds: [
        ...new Set([...(latest.pushedOpIds ?? []), ...nextPushedOpIds]),
      ],
      lastHlc: newerHlc(latest.lastHlc, nextLastHlc),
      pushedArtifacts: { ...latest.pushedArtifacts, ...changedArtifacts },
      artifactHlcs: mergeArtifactHlcs(latest.artifactHlcs, changedArtifactHlcs),
      pushed:
        nextPushedCursor.seq > latest.pushed.seq
          ? nextPushedCursor
          : latest.pushed,
    }));
  }

  return {
    dryRun,
    deviceId: config.deviceId,
    pushed: !dryRun,
    batch: batchSummary,
    consolidation: nextConsRecord,
    warnings,
  };
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isSnapshotRecord(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** @param {unknown} day @param {Date} now */
function validSeedDay(day, now) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(day);
  return (
    ms <= now.getTime() + MAX_HLC_SKEW_MS &&
    new Date(ms).toISOString().slice(0, 10) === day
  );
}

/** A signed snapshot is accepted as a unit, including its settings.
 * @param {unknown} payload */
function validateSnapshot(payload) {
  if (!isSnapshotRecord(payload) || !Array.isArray(payload.ops))
    throw new SyncError('Invalid memory snapshot payload.');
  const ids = new Set();
  const opIds = new Set();
  for (const op of payload.ops) {
    if (opIds.has(op?.opId) || ids.has(op?.note?.id))
      throw new SyncError('Duplicate identity in memory snapshot.');
    opIds.add(op?.opId);
    ids.add(op?.note?.id);
  }
  const { instructions, personas, artifactHlcs } = payload;
  const settings = new Set();
  if (instructions !== undefined) {
    if (typeof instructions !== 'string' || findSecrets(instructions).length)
      throw new SyncError('Invalid instructions in memory snapshot.');
    settings.add('instructions');
  }
  if (payload.personalization !== undefined) settings.add('personalization');
  if (personas !== undefined) {
    if (!isSnapshotRecord(personas))
      throw new SyncError('Invalid personas in memory snapshot.');
    for (const [key, value] of Object.entries(personas)) {
      if (
        !PERSONA_KEYS.includes(/** @type {any} */ (key)) ||
        (value !== null &&
          (typeof value !== 'string' || findSecrets(value).length))
      )
        throw new SyncError('Invalid persona in memory snapshot.');
      settings.add('persona:' + key);
    }
  }
  const clocks = artifactHlcs === undefined ? {} : artifactHlcs;
  if (
    !isSnapshotRecord(clocks) ||
    Object.keys(clocks).length !== settings.size ||
    [...settings].some((key) => !parseHlc(clocks[key]))
  )
    throw new SyncError('Invalid settings clocks in memory snapshot.');
}

const SNAPSHOT_CLOCKS = new Set([
  ...EDITABLE,
  'pinned',
  'checked',
  'updated',
  'status',
  'undeleted',
  'pinUntil',
  'pinSince',
]);

/** Validate replay metadata before any part of the batch reaches the log.
 * @param {unknown} op @param {Date} now */
function validSnapshotOp(op, now) {
  if (!isSnapshotRecord(op) || op.op !== 'add' || !isSnapshotRecord(op.note))
    return false;
  const { seedDates: dates, seedStamps: stamps, seedGuards: guards } = op;
  if (
    !isSnapshotRecord(dates) ||
    !validSeedDay(dates.created, now) ||
    !validSeedDay(dates.updated, now) ||
    (dates.checked !== null && !validSeedDay(dates.checked, now))
  )
    return false;
  const validClock = (/** @type {unknown} */ value) => {
    if (typeof value !== 'string' || !value.includes('\0')) return false;
    const clock = parseHlc(value.slice(0, value.indexOf('\0')));
    return clock !== null && clock.ms <= now.getTime() + MAX_HLC_SKEW_MS;
  };
  if (stamps !== undefined) {
    if (!isSnapshotRecord(stamps)) return false;
    for (const [key, value] of Object.entries(stamps)) {
      if (key === 'pendingArchive') {
        if (!validSeedDay(value, now)) return false;
        continue;
      }
      if (
        key.startsWith('unpin:') &&
        key === 'unpin:' + value &&
        validClock(value)
      )
        continue;
      const legacyPin =
        key.startsWith('pinUntil:') &&
        validClock(key.slice('pinUntil:'.length));
      if ((!SNAPSHOT_CLOCKS.has(key) && !legacyPin) || !validClock(value))
        return false;
    }
  }
  return (
    guards === undefined ||
    (Array.isArray(guards) &&
      guards.every(
        (g) =>
          isSnapshotRecord(g) &&
          validClock(g.before) &&
          validClock(g.until) &&
          typeof g.baseHash === 'string' &&
          /^[a-f0-9]{16}$/.test(g.baseHash) &&
          validSeedDay(g.updated, now) &&
          validClock(g.checked) &&
          (g.updatedStamp === undefined || validClock(g.updatedStamp)) &&
          (g.checkedDay === undefined ||
            g.checkedDay === null ||
            validSeedDay(g.checkedDay, now))
      ))
  );
}

/**
 * Pull, verify, decrypt, and quarantine-filter remote vault batches into local memory.
 * Works in both `full` and `receive` modes. Serialized under `vault-op/.lock`.
 *
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn, lockTimeoutMs?: number }} [options]
 */
export function pullSync(rootDir, options = {}) {
  readSyncConfig(rootDir);
  return withVaultLock(
    rootDir,
    () => pullSyncUnlocked(rootDir, options),
    options.lockTimeoutMs !== undefined
      ? { timeoutMs: options.lockTimeoutMs }
      : undefined
  );
}

/**
 * @param {string} rootDir
 * @param {{ dryRun?: boolean, now?: Date, run?: Spawn }} [options]
 * @param {ReturnType<typeof loadVerifiedRegistry>} [enrollment]
 */
function pullSyncUnlocked(
  rootDir,
  { dryRun = false, now = new Date(), run = crossSpawn() } = {},
  enrollment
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
  if (!enrollment) gitPullIfReady(run, vDir);
  const { registry, registryState } =
    enrollment ?? loadVerifiedRegistry(rootDir, vDir, config);
  const cursors = readCursors(rootDir);
  const deviceMap = new Map(registry.devices.map((d) => [d.deviceId, d]));

  const opsRoot = path.join(vDir, OPS_DIR);
  assertNoVaultSymlink(vDir, opsRoot);
  const opsEntries = fs.existsSync(opsRoot)
    ? fs.readdirSync(opsRoot, { withFileTypes: true })
    : [];
  for (const d of opsEntries) {
    if (d.isSymbolicLink()) {
      throw new SyncError(`Refused symlink inside vault: ${OPS_DIR}/${d.name}`);
    }
  }
  const peerDirs = opsEntries
    .filter((d) => d.isDirectory() && d.name !== config.deviceId)
    .map((d) => d.name)
    .sort();
  let maxObservedEpoch = registry.epoch;

  /** @type {Op[]} */
  const safeOps = [];
  /** @type {Record<string, unknown>[]} */
  const quarantined = [];
  let refused = 0;
  /** @type {string[]} */
  const peersPulled = [];
  /** @type {{ value: import('../memory/personalize.js').Personalization, hlc: string, at: string } | null} */
  let bestPersonalization = null;
  /** @type {Record<string, { value: string | null, hlc: string, at: string }>} */
  const bestPersonas = {};
  /** @type {{ value: string, hlc: string, at: string } | null} */
  let bestInstructions = null;
  /** @type {string | null} */
  let pulledArtifactMaxHlc = null;
  /** @type {Record<string, StreamCursor>} */
  const nextPulled = { ...cursors.pulled };
  /** @type {Record<string, StreamCursor>} */
  const updatedPulled = {};
  let batchesDecrypted = 0;
  let skippedBatches = 0;
  /** @type {string[]} */
  const preWarnings = [];

  /** @type {SharedConsolidation | null} */
  let nextSharedConsolidation = cursors.sharedConsolidation ?? null;
  const vaultCons = readVaultConsolidation(vDir, registry, now);
  refused += vaultCons.refused;
  preWarnings.push(...vaultCons.warnings);
  if (vaultCons.latest) {
    nextSharedConsolidation = newerConsolidation(
      nextSharedConsolidation,
      vaultCons.latest
    );
  }

  // A new recipient has no cursor yet. Its signed enrollment still pins
  // the promised snapshot even if the host omits the entire issuer stream.
  const initial = deviceMap.get(config.deviceId)?.initialSnapshot;
  if (initial && (cursors.pulled[initial.issuer]?.seq ?? 0) < initial.seq) {
    const issuer = deviceMap.get(initial.issuer);
    if (issuer && !issuer.revokedAt && issuer.mode === 'full') {
      const file = path.join(
        opsRoot,
        issuer.deviceId,
        `${String(initial.seq).padStart(6, '0')}.enc.json`
      );
      assertNoVaultSymlink(vDir, file);
      if (!fs.existsSync(file))
        throw new SyncError(
          'Initial memory snapshot is missing from the vault.'
        );
      const verified = verifyBatchEnvelope({
        envelope: readJsonOrNull(file),
        authorEd25519PublicKey: issuer.ed25519PublicKey,
      });
      if (verified.batchHash !== initial.lastHash)
        throw new SyncError(
          'Initial memory snapshot does not match enrollment.'
        );
    }
  }

  // Anti-truncation check: confirm every previously pulled peer stream still retains
  // its saved head sequence and matching authenticated batchHash in the vault.
  for (const [savedPeerId, savedCursor] of Object.entries(cursors.pulled)) {
    if (!savedCursor || savedCursor.seq <= 0) continue;
    const savedAuthor = deviceMap.get(savedPeerId);
    if (!savedAuthor) {
      throw new SyncError(
        `Vault stream truncation detected for ${savedPeerId}: peer disappeared from registry.`
      );
    }
    const headFile = path.join(
      opsRoot,
      savedPeerId,
      `${String(savedCursor.seq).padStart(6, '0')}.enc.json`
    );
    assertNoVaultSymlink(vDir, headFile);
    if (!fs.existsSync(headFile)) {
      throw new SyncError(
        `Vault stream truncation detected for ${savedPeerId}: saved head seq ${savedCursor.seq} (${savedCursor.lastHash.slice(0, 12)}) is missing from the vault.`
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
      verifiedHead.header.seq !== savedCursor.seq
    ) {
      throw new SyncError(
        `Vault stream head mismatch/tampering detected for ${savedPeerId} at seq ${savedCursor.seq}: expected ${savedCursor.lastHash.slice(0, 12)}.`
      );
    }
    if (
      Number.isInteger(verifiedHead.header.epoch) &&
      verifiedHead.header.epoch > registry.epoch
    ) {
      throw new SyncError(
        `Vault registry rollback detected: verified batch ${savedPeerId}#${savedCursor.seq} references epoch ${verifiedHead.header.epoch}, newer than loaded devices.json epoch ${registry.epoch}.`
      );
    }
    if (Number.isInteger(verifiedHead.header.epoch)) {
      maxObservedEpoch = Math.max(maxObservedEpoch, verifiedHead.header.epoch);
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
    assertNoVaultSymlink(vDir, peerDir);
    /** @type {{ seq: number, file: string }[]} */
    const items = [];
    for (const fileName of fs.readdirSync(peerDir)) {
      const m = BATCH_FILE_RE.exec(fileName);
      if (!m) continue;
      items.push({ seq: Number(m[1]), file: path.join(peerDir, fileName) });
    }
    items.sort((a, b) => a.seq - b.seq);

    const cursor = nextPulled[peerId]
      ? { ...nextPulled[peerId] }
      : { seq: 0, lastHash: GENESIS_HASH };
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
        `Refused ${unpulled.length} batch(es) from ${peerId}: device is enrolled as "${author.mode ?? 'receive'}" (not full).`
      );
      continue;
    }

    for (const item of unpulled) {
      if (item.seq !== cursor.seq + 1) {
        throw new SyncError(
          `Missing batch seq ${cursor.seq + 1} in stream ${peerId} (found ${item.seq}).`
        );
      }
      assertNoVaultSymlink(vDir, item.file);
      const envelope = /** @type {any} */ (readJsonOrNull(item.file));

      // Verify signature, hash chain, and vault path binding BEFORE checking recipient access
      // so late-enrolled devices can advance through authenticated history cleanly.
      const verifiedEnv = verifyBatchEnvelope({
        envelope,
        authorEd25519PublicKey: author.ed25519PublicKey,
        expectedPrevHash: cursor.lastHash,
      });
      if (
        verifiedEnv.header.deviceId !== peerId ||
        verifiedEnv.header.seq !== item.seq
      ) {
        throw new SyncError(
          `Batch header (${verifiedEnv.header.deviceId}#${verifiedEnv.header.seq}) does not match vault path (${peerId}#${item.seq}).`
        );
      }
      if (
        !Number.isInteger(verifiedEnv.header.epoch) ||
        verifiedEnv.header.epoch < 1
      ) {
        throw new SyncError(
          `Batch ${peerId}#${item.seq} has invalid registry epoch ${String(verifiedEnv.header.epoch)}.`
        );
      }
      if (verifiedEnv.header.epoch > registry.epoch) {
        throw new SyncError(
          `Vault registry rollback detected: verified batch ${peerId}#${item.seq} references epoch ${verifiedEnv.header.epoch}, newer than loaded devices.json epoch ${registry.epoch}.`
        );
      }
      maxObservedEpoch = Math.max(maxObservedEpoch, verifiedEnv.header.epoch);

      const isRecipient = verifiedEnv.recipients.some(
        (r) => r?.deviceId === config.deviceId
      );
      cursor.seq = item.seq;
      cursor.lastHash = verifiedEnv.batchHash;
      nextPulled[peerId] = { ...cursor };
      updatedPulled[peerId] = { ...cursor };

      if (!isRecipient) {
        skippedBatches += 1;
        preWarnings.push(
          `Skipped batch ${peerId}#${item.seq} (no key access: pre-enrollment or addressed to another device).`
        );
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

      const wire = /** @type {Record<string, any>} */ (decrypted.payload ?? {});
      const seed = wire.seed;
      if (
        seed !== undefined &&
        (seed?.kind !== 'kyoten-current-v1' ||
          seed.target !== config.deviceId ||
          canonicalJson(seed.header) !== canonicalJson(decrypted.header) ||
          !verifyObject(seed, wire.signature, config.rootPublicKey))
      ) {
        throw new SyncError(
          'Invalid owner authorization for current memory snapshot.'
        );
      }
      const payload = seed ? seed.data : wire;
      if (seed) validateSnapshot(payload);
      for (const rawOp of Array.isArray(payload.ops) ? payload.ops : []) {
        if (seed && !validSnapshotOp(rawOp, now))
          throw new SyncError(
            'Invalid note or replay metadata in memory snapshot.'
          );
        if (!rawOp || typeof rawOp !== 'object') continue;
        if (
          !seed &&
          (rawOp.seedDates !== undefined ||
            rawOp.seedStamps !== undefined ||
            rawOp.seedGuards !== undefined)
        ) {
          refused += 1;
          continue;
        }
        if (
          rawOp.device !== peerId ||
          typeof rawOp.opId !== 'string' ||
          !rawOp.opId.startsWith(`${peerId}-`)
        ) {
          if (seed)
            throw new SyncError(
              'Invalid operation identity in memory snapshot.'
            );
          refused += 1;
          continue;
        }
        if (findSecrets(JSON.stringify(rawOp)).length > 0) {
          if (seed) throw new SyncError('Refused a secret in memory snapshot.');
          refused += 1;
          continue;
        }
        const op = {
          ...rawOp,
          at: clampRemoteAt(rawOp.at, now),
          hlc: clampRemoteHlc(rawOp.hlc, rawOp.at, peerId, now),
        };
        const scope = op.op === 'add' ? op.note?.scope : op.set?.scope;
        const isDigestAdd = op.op === 'add' && isTaskDigest(op.note);
        if (scope === 'machine' && !isDigestAdd) {
          if (seed) throw new SyncError('Invalid scope in memory snapshot.');
          refused += 1;
          continue;
        }
        if (op.op === 'add' && op.note) {
          const origin = seed
            ? registry.devices.find(
                (d) =>
                  d.deviceId !== config.deviceId &&
                  isNoteIdOwnedByPeer(op.note.id, d.deviceId)
              )
            : author;
          if (!origin || !isNoteIdOwnedByPeer(op.note.id, origin.deviceId)) {
            if (seed)
              throw new SyncError('Invalid note identity in memory snapshot.');
            refused += 1;
            continue;
          }
          // Stamp the authenticated sender device name onto synced task digests
          // so peers cannot spoof another machine's origin.
          const noteForStore = isDigestAdd
            ? {
                ...op.note,
                source: { ...op.note.source, machine: origin.name },
              }
            : op.note;
          const stampedOp = isDigestAdd ? { ...op, note: noteForStore } : op;
          try {
            const fields = normalizeInput({
              ...noteForStore,
              unchecked: noteForStore.checked === null,
            });
            assertNoSecrets(fields);
            if (seed) assertSpecificBlockingTriggers(fields);
            if (looksLikeInstruction(fields.text)) {
              quarantined.push({
                at: op.at ?? now.toISOString(),
                op: 'add',
                id: noteForStore.id,
                note: noteForStore,
                reason: `sync: looks like an instruction (from ${peerId})`,
              });
              continue;
            }
            safeOps.push(stampedOp);
          } catch (error) {
            if (seed)
              throw new SyncError('Invalid note contents in memory snapshot.');
            if (error instanceof MemoryError && error.code === 'secret') {
              refused += 1;
            }
          }
        } else if (op.op === 'update' && op.set) {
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
        } else {
          safeOps.push(op);
        }
      }

      const rawArtifactHlcs =
        payload.artifactHlcs &&
        typeof payload.artifactHlcs === 'object' &&
        !Array.isArray(payload.artifactHlcs)
          ? /** @type {Record<string, unknown>} */ (payload.artifactHlcs)
          : {};
      const batchAtClamped = clampRemoteAt(decrypted.header.createdAt, now);
      /** @param {string} artKey */
      const resolveArtifactHlc = (artKey) => {
        // Only a root-authenticated snapshot may carry another registered
        // writer's clock. Keep the original tie-breaker and the skew limit.
        const writer = seed && parseHlc(rawArtifactHlcs[artKey])?.node;
        const hlc = clampRemoteHlc(
          rawArtifactHlcs[artKey],
          decrypted.header.createdAt,
          writer && deviceMap.has(writer) ? writer : peerId,
          now
        );
        pulledArtifactMaxHlc = newerHlc(pulledArtifactMaxHlc, hlc);
        return hlc;
      };

      if (payload.personalization !== undefined) {
        try {
          const candidate = normalizePersonalization(payload.personalization);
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
              at: batchAtClamped,
              op: 'personalization',
              id: 'personalization',
              changes: candidate,
              reason: `sync: personalization looks like an instruction/override (${personaHits.join(', ') || 'instruction'}) from ${peerId}`,
            });
          } else {
            const artHlc = resolveArtifactHlc('personalization');
            if (
              !bestPersonalization ||
              compareHlc(artHlc, bestPersonalization.hlc) > 0
            ) {
              bestPersonalization = {
                value: candidate,
                hlc: artHlc,
                at: batchAtClamped,
              };
            }
          }
        } catch {
          if (seed)
            throw new SyncError('Invalid personalization in memory snapshot.');
          refused += 1;
        }
      }
      if (payload.personas && typeof payload.personas === 'object') {
        for (const [key, rawText] of Object.entries(payload.personas)) {
          if (
            !PERSONA_KEYS.includes(/** @type {any} */ (key)) ||
            (typeof rawText !== 'string' && rawText !== null)
          ) {
            continue;
          }
          if (typeof rawText === 'string') {
            if (findSecrets(rawText).length > 0) {
              refused += 1;
              continue;
            }
            const injections = injectionsIn(rawText);
            if (injections.length > 0) {
              quarantined.push({
                at: batchAtClamped,
                op: 'persona',
                id: key,
                changes: { text: rawText },
                reason: `sync: persona override (${injections.join(', ')}) from ${peerId}`,
              });
              continue;
            }
          }
          const artHlc = resolveArtifactHlc(`persona:${key}`);
          if (
            !bestPersonas[key] ||
            compareHlc(artHlc, bestPersonas[key].hlc) > 0
          ) {
            bestPersonas[key] = {
              value: rawText,
              hlc: artHlc,
              at: batchAtClamped,
            };
          }
        }
      }
      if (typeof payload.instructions === 'string') {
        if (findSecrets(payload.instructions).length > 0) {
          refused += 1;
        } else {
          const injections = injectionsIn(payload.instructions);
          if (injections.length > 0) {
            quarantined.push({
              at: batchAtClamped,
              op: 'instructions',
              id: INSTRUCTIONS_FILE,
              changes: { text: payload.instructions },
              reason: `sync: instructions override (${injections.join(', ')}) from ${peerId}`,
            });
          } else {
            const artHlc = resolveArtifactHlc('instructions');
            if (
              !bestInstructions ||
              compareHlc(artHlc, bestInstructions.hlc) > 0
            ) {
              bestInstructions = {
                value: payload.instructions,
                hlc: artHlc,
                at: batchAtClamped,
              };
            }
          }
        }
      }
    }
  }

  const memDir = memoryDir(rootDir);
  /** @type {Record<string, string>} */
  const appliedArtifactHlcs = {};
  /** @type {Record<string, string>} */
  const pulledArtifacts = {};

  /** @type {string | null} */
  let nextInstructions = null;
  if (bestInstructions !== null) {
    const localHlc = cursors.artifactHlcs?.instructions ?? null;
    if (!localHlc || compareHlc(bestInstructions.hlc, localHlc) > 0) {
      const localInst = readIfExists(path.join(memDir, INSTRUCTIONS_FILE));
      const localHasBody =
        localInst !== null && instructionsText(localInst).length > 0;
      const localInstDigest =
        localInst !== null ? sha256Hex(localInst) : DELETED_ARTIFACT_DIGEST;
      const alreadySame =
        localInst === bestInstructions.value ||
        (localInst === null && bestInstructions.value === '');
      const localDeletedUnpushed =
        config.mode === 'full' &&
        !localHasBody &&
        cursors.pushedArtifacts?.instructions !== undefined &&
        cursors.pushedArtifacts.instructions !== DELETED_ARTIFACT_DIGEST &&
        localInstDigest !== cursors.pushedArtifacts.instructions;
      if (
        !alreadySame &&
        ((localHasBody &&
          localInstDigest !== cursors.pushedArtifacts?.instructions) ||
          localDeletedUnpushed)
      ) {
        quarantined.push({
          at: bestInstructions.at || now.toISOString(),
          op: 'instructions',
          id: INSTRUCTIONS_FILE,
          changes: { text: bestInstructions.value },
          reason: 'sync: local instructions.md has unpushed edits',
        });
      } else {
        appliedArtifactHlcs.instructions = bestInstructions.hlc;
        if (!alreadySame) {
          nextInstructions = bestInstructions.value;
        } else if (localInst !== null) {
          pulledArtifacts.instructions = sha256Hex(localInst);
        }
      }
    }
  }

  /** @type {import('../memory/personalize.js').Personalization | null} */
  let mergedPersonalization = null;
  if (bestPersonalization !== null) {
    const localHlc = cursors.artifactHlcs?.personalization ?? null;
    if (!localHlc || compareHlc(bestPersonalization.hlc, localHlc) > 0) {
      const localRaw = readIfExists(path.join(memDir, 'personalization.json'));
      const localDigest =
        localRaw !== null ? sha256Hex(localRaw) : DELETED_ARTIFACT_DIGEST;
      let localObj = {};
      let localValid = false;
      if (localRaw !== null) {
        try {
          localObj = readPersonalization(memDir);
          localValid = true;
        } catch {
          // broken local personalization is replaced
        }
      }
      const sameContent =
        (localValid &&
          canonicalJson(localObj) ===
            canonicalJson(bestPersonalization.value)) ||
        (localRaw === null &&
          Object.keys(bestPersonalization.value).length === 0);
      const localDeletedUnpushed =
        config.mode === 'full' &&
        localRaw === null &&
        cursors.pushedArtifacts?.personalization !== undefined &&
        cursors.pushedArtifacts.personalization !== DELETED_ARTIFACT_DIGEST;
      const localHasUnpushed =
        localDeletedUnpushed ||
        (config.mode === 'full' &&
          localValid &&
          localDigest !== cursors.pushedArtifacts?.personalization &&
          (Object.keys(localObj).length > 0 ||
            cursors.pushedArtifacts?.personalization !== undefined));
      if (localHasUnpushed && !sameContent) {
        quarantined.push({
          at: bestPersonalization.at || now.toISOString(),
          op: 'personalization',
          id: 'personalization',
          changes: bestPersonalization.value,
          reason: 'sync: local personalization.json has unpushed edits',
        });
      } else {
        appliedArtifactHlcs.personalization = bestPersonalization.hlc;
        if (!sameContent) {
          mergedPersonalization = bestPersonalization.value;
        } else {
          pulledArtifacts.personalization = localDigest;
        }
      }
    }
  }

  /** @type {Record<string, string | null>} */
  const nextPersonas = {};
  for (const [key, best] of Object.entries(bestPersonas)) {
    const artKey = `persona:${key}`;
    const localHlc = cursors.artifactHlcs?.[artKey] ?? null;
    if (localHlc && compareHlc(best.hlc, localHlc) <= 0) continue;
    const localRaw = readIfExists(
      path.join(memDir, agentPersonaFile(/** @type {any} */ (key)))
    );
    const localHasBody =
      localRaw !== null && Boolean(personaFromMarkdown(localRaw));
    const localDigest =
      localHasBody && localRaw !== null
        ? sha256Hex(localRaw)
        : DELETED_ARTIFACT_DIGEST;
    const sameContent =
      best.value === null ? !localHasBody : localRaw === best.value;
    const localHasUnpushed =
      config.mode === 'full' &&
      localDigest !== cursors.pushedArtifacts?.[artKey] &&
      (localHasBody || cursors.pushedArtifacts?.[artKey] !== undefined);
    if (localHasUnpushed && !sameContent) {
      quarantined.push({
        at: best.at || now.toISOString(),
        op: 'persona',
        id: key,
        changes: { text: best.value ?? '' },
        reason: `sync: local ${agentPersonaFile(/** @type {any} */ (key))} has unpushed edits`,
      });
      continue;
    }
    appliedArtifactHlcs[artKey] = best.hlc;
    if (!sameContent) {
      nextPersonas[key] = best.value;
    } else {
      pulledArtifacts[artKey] = localDigest;
    }
  }

  const willPersonalize = mergedPersonalization !== null;
  const personaKeys = Object.keys(nextPersonas);
  const willInstructions = nextInstructions !== null;
  const storeWillChange =
    safeOps.length > 0 ||
    willPersonalize ||
    personaKeys.length > 0 ||
    willInstructions;

  if (dryRun) {
    return {
      dryRun: true,
      batchesDecrypted,
      skippedBatches,
      opsToApply: safeOps.length,
      applied: 0,
      quarantined: quarantined.length,
      refused,
      personalizationUpdated: willPersonalize,
      personasUpdated: personaKeys,
      instructionsUpdated: willInstructions,
      sharedConsolidation: nextSharedConsolidation,
      snapshot: null,
      warnings: preWarnings,
    };
  }

  let snapshot = null;
  if (storeWillChange) {
    const personaWillChange =
      mergedPersonalization !== null &&
      mergedPersonalization.persona !== storedPersona(memDir);
    const changedFiles = [
      ...(willPersonalize ? [`${MEMORY_DIR}/personalization.json`] : []),
      ...(personaWillChange ? [`${MEMORY_DIR}/persona.md`] : []),
      ...(willInstructions ? [`${MEMORY_DIR}/${INSTRUCTIONS_FILE}`] : []),
      ...personaKeys.map(
        (key) => `${MEMORY_DIR}/${agentPersonaFile(/** @type {any} */ (key))}`
      ),
    ];
    snapshot = takeSnapshot(rootDir, {
      reason: 'sync',
      now,
      detail: peersPulled.length
        ? `pull from ${peersPulled.join(', ')}`
        : 'sync pull',
      importedPersonas: personaKeys,
      changedFiles,
    }).id;
  }

  let applied = 0;
  let skippedOps = 0;
  let missing = 0;
  if (safeOps.length > 0) {
    const merged = mergeSyncedOps(memDir, safeOps, {
      now,
      localDeviceId: config.deviceId,
      legacyDeviceTags: cursors.legacyDeviceTags,
    });
    applied = merged.applied;
    skippedOps = merged.skipped;
    missing = merged.missing;
    refused += merged.refused;
  }
  if (mergedPersonalization !== null) {
    const before = storedPersona(memDir);
    const written = writePersonalization(memDir, mergedPersonalization);
    if (written.persona !== before) {
      syncPersonaFile(memDir, written.persona);
    }
    const rawPers = readIfExists(path.join(memDir, 'personalization.json'));
    if (rawPers !== null) {
      pulledArtifacts.personalization = sha256Hex(rawPers);
    }
  }
  for (const key of personaKeys) {
    const personaPath = path.join(
      memDir,
      agentPersonaFile(/** @type {any} */ (key))
    );
    const nextValue = nextPersonas[key];
    if (nextValue === null) {
      fs.rmSync(personaPath, { force: true });
      pulledArtifacts[`persona:${key}`] = DELETED_ARTIFACT_DIGEST;
    } else {
      writeFileAtomic(personaPath, nextValue);
      pulledArtifacts[`persona:${key}`] = sha256Hex(nextValue);
    }
  }
  if (nextInstructions !== null) {
    writeFileAtomic(path.join(memDir, INSTRUCTIONS_FILE), nextInstructions);
    pulledArtifacts.instructions = sha256Hex(nextInstructions);
  }
  if (quarantined.length > 0) {
    appendInbox(memDir, quarantined);
  }
  const warnings = [
    ...preWarnings,
    ...(storeWillChange ? refreshAfterWrite(rootDir) : []),
  ];
  const pulledMaxHlc = newerHlc(maxHlcFromOps(safeOps), pulledArtifactMaxHlc);
  updateCursors(rootDir, (latest) => {
    const mergedPulled = { ...latest.pulled };
    for (const [peer, cur] of Object.entries(updatedPulled)) {
      if (!mergedPulled[peer] || cur.seq > mergedPulled[peer].seq) {
        mergedPulled[peer] = cur;
      }
    }
    return {
      ...latest,
      registry: newerRegistry(latest.registry, registryState),
      minRegistryEpoch: Math.max(
        latest.minRegistryEpoch ?? 0,
        maxObservedEpoch,
        registry.epoch
      ),
      sharedConsolidation: newerConsolidation(
        latest.sharedConsolidation,
        nextSharedConsolidation
      ),
      lastHlc: newerHlc(latest.lastHlc, pulledMaxHlc),
      pushedArtifacts: { ...latest.pushedArtifacts, ...pulledArtifacts },
      artifactHlcs: mergeArtifactHlcs(latest.artifactHlcs, appliedArtifactHlcs),
      pulled: mergedPulled,
    };
  });

  return {
    dryRun: false,
    batchesDecrypted,
    skippedBatches,
    opsToApply: safeOps.length,
    applied,
    skippedOps,
    missing,
    quarantined: quarantined.length,
    refused,
    personalizationUpdated: willPersonalize,
    personasUpdated: personaKeys,
    instructionsUpdated: willInstructions,
    sharedConsolidation: nextSharedConsolidation,
    snapshot,
    warnings,
  };
}
