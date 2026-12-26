/**
 * Memory store: an append-only op log, replayed into notes.
 *
 * - `memory/log.jsonl` holds every change as one JSON line: `add`, `update`,
 *   `delete`, `pin`, `check`. It is the journal (history, undo) and the only
 *   source of truth.
 * - `memory/cache/notes.json` is the replay, stamped with the log's size and
 *   mtime; any change to the log rebuilds it. Rebuildable, never edited.
 * - `memory/cache/usage.json` keeps recall counts outside the log, which they
 *   would flood. Best effort: a lost update only skews ranking.
 *
 * Writes run under `memory/.lock`, validate the note, and refuse secrets
 * (utils/redact.js). Adding a near-duplicate of an active note in the same
 * scope and repo updates that note instead. See
 * tasks/memory-system-261120/docs/DESIGN_memory-system.md §5.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { findSecrets } from '../redact.js';
import { readIfExists, withLock, writeFileAtomic } from '../task/store.js';
import { looksLikeInstruction } from './instructions.js';
import { jaccard, termSet } from './tokenize.js';

export const MEMORY_DIR = 'memory';
export const LOG_FILE = 'log.jsonl';
export const CACHE_DIR = 'cache';
export const NOTES_CACHE_FILE = 'notes.json';
export const USAGE_FILE = 'usage.json';

export const SCOPES = ['user', 'machine', 'repo'];
export const TYPES = ['preference', 'fact', 'howto', 'episode'];
/** Who wrote a note: an agent in the moment (A), extraction (B), a task digest (C), … */
export const VIAS = [
  'agent',
  'user',
  'extract',
  'digest',
  'consolidate',
  'import',
  'sync',
];
/** Characters besides spaces one wildcard-free run of a blocking trigger needs, so it names a command. */
export const BLOCK_TRIGGER_MIN = 4;
export const LIMITS = {
  text: 1000,
  tags: 30,
  tag: 50,
  cues: 5,
  cue: 80,
  triggers: 10,
  trigger: 120,
};
/** Token-set Jaccard at or above which an added note merges into an old one. */
export const DUPLICATE_SIMILARITY = 0.8;
/** Days after which an unchecked fact or how-to counts as stale. */
export const STALE_DAYS = 90;

const CACHE_VERSION = 3;
const DAY_MS = 86_400_000;
export const ID_RE = /^[mt](?:[1-9]\d*|-[0-9a-f]{4,8}-[1-9]\d*)$/;
const LEGACY_ID_RE = /^([mt])([1-9]\d*)$/;
const V2_ID_RE = /^([mt])-([0-9a-f]{4,8})-([1-9]\d*)$/;
const DEVICE_HEX_RE = /^[0-9a-f]{4,16}$/;
const REPO_HASH_RE = /^[0-9a-f]{8,64}$/;
const HLC_RE = /^(\d{15})-([0-9a-f]{4})-([0-9a-z_-]+)$/;
const HLC_MAX_COUNTER = 0xffff;
const CONSOLIDATE_RETIRE_RE =
  /^(?:merged into|superseded by) ([mt](?:[1-9]\d*|-[0-9a-f]{4,8}-[1-9]\d*))\.?$/i;
const OPS = ['add', 'update', 'delete', 'pin', 'check', 'archive', 'restore'];
export const EDITABLE = [
  'text',
  'tags',
  'cues',
  'triggers',
  'triggerMode',
  'type',
  'scope',
  'repo',
  'repoHash',
];
/** Fields whose last writer wins in a v2 replay (`status` covers archive and restore). */
const LWW_FIELDS = [...EDITABLE, 'pinned', 'checked', 'status'];
const SOURCE_FIELDS = /** @type {const} */ ([
  'harness',
  'session',
  'task',
  'machine',
  'repo',
  'repoHash',
]);

/**
 * Whether a note (or wire note object) is a task digest (`t` id, episode,
 * `source.via === 'digest'`). Task digests are the sole `machine`-scope
 * exception allowed through memory sync.
 *
 * @param {any} note
 * @returns {boolean}
 */
export function isTaskDigest(note) {
  return (
    Boolean(note) &&
    typeof note === 'object' &&
    typeof note.id === 'string' &&
    /^t(?:[1-9]\d*|-[0-9a-f]{4,8}-[1-9]\d*)$/.test(note.id) &&
    note.type === 'episode' &&
    note.source?.via === 'digest' &&
    typeof note.source?.task === 'string' &&
    note.source.task.length > 0
  );
}

/**
 * @typedef {{ via: string, harness?: string, session?: string, task?: string, machine?: string, repo?: string, repoHash?: string }} Source
 *
 * @typedef {object} NoteFields
 * @property {string} text
 * @property {string} scope `user` · `machine` · `repo`
 * @property {string | null} repo set for repo notes only
 * @property {string | null} [repoHash] stable remote-URL identity hash for repo notes
 * @property {string} type `preference` · `fact` · `howto` · `episode`
 * @property {string[]} tags
 * @property {string[]} [cues] literal prompt phrases
 * @property {string[]} triggers command or error patterns (PreToolUse)
 * @property {'inject' | 'block'} [triggerMode] defaults to inject
 * @property {Source} source
 * @property {boolean} pinned
 * @property {string | null} supersedes
 *
 * @typedef {NoteFields & {
 *   id: string,
 *   created: string,
 *   updated: string,
 *   checked: string | null,
 *   status: 'active' | 'archived' | 'deleted',
 *   archived?: string,
 *   deleted?: string,
 *   why?: string,
 * }} Note
 *
 * @typedef {object} NoteInput
 * @property {string} text
 * @property {string} scope
 * @property {string | null} [repo]
 * @property {string | null} [repoHash]
 * @property {string} type
 * @property {string[]} [tags]
 * @property {string[]} [cues]
 * @property {string[]} [triggers]
 * @property {'inject' | 'block'} [triggerMode]
 * @property {Source} [source]
 * @property {boolean} [pinned]
 * @property {string | null} [supersedes]
 * @property {boolean} [unchecked] store with `checked: null` (imported notes)
 * @property {string} [archived] original archive date when importing a note
 *
 * @typedef {object} Op
 * @property {string} op
 * @property {string} at ISO time
 * @property {string} [id]
 * @property {string} [opId] globally unique operation id (sync v2)
 * @property {string} [device] authoring device id (sync v2)
 * @property {string} [hlc] hybrid logical clock timestamp (sync v2)
 * @property {string} [syncedAt] local sync pull timestamp (sync v2)
 * @property {{created: string, updated: string, checked: string | null}} [seedDates] validated dates from a signed current-state add
 * @property {Record<string, string>} [seedStamps] per-field replay clocks from a signed current-state add
 * @property {boolean} [republished] request a missing base from the original author
 * @property {{ pinned:boolean, archived?:string }} [publication] local state at the time of sharing
 * @property {MergeGuard[]} [seedGuards] conditional text updates, no earlier bodies
 * @property {Record<string, unknown>} [note] add
 * @property {Record<string, unknown>} [set] update
 * @property {string} [why] delete
 * @property {boolean} [pinned] pin
 * @property {boolean} [undelete] restore a deleted note (compensating undo op)
 * @property {string} [undoSnapshot] snapshot id reverted by this compensating undo op
 * @property {string} [baseTextHash] sha256 prefix of target note text before consolidation op
 * @property {string} [keeperId] replacement keeper note id for consolidation delete
 * @property {string} [keeperTextHash] sha256 prefix of keeper note text for consolidation delete
 * @property {Source} [source] update, delete
 *
 * @typedef {{ hits: number, lastHit: string }} Usage
 * @typedef {{ before:string, until:string, baseHash:string, updated:string, updatedStamp?:string, checked:string, checkedDay?:string|null }} MergeGuard
 */

export class MemoryError extends Error {
  /**
   * @param {'invalid' | 'budget' | 'secret' | 'not-found' | 'deleted'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

/** @param {string} rootDir */
export const memoryDir = (rootDir) => path.join(rootDir, MEMORY_DIR);

/**
 * @param {string} message
 * @returns {never}
 */
function invalid(message) {
  throw new MemoryError('invalid', message);
}

/** @param {unknown} value */
const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {string} value */
const foldCase = (value) => value.normalize('NFKC').toLowerCase();

/**
 * Trimmed, non-empty, unique (case-insensitive) strings.
 *
 * @param {unknown} value
 * @param {string} label singular, e.g. `tag`
 * @param {number} maxCount
 * @param {number} maxLength
 * @returns {string[]}
 */
function normalizeList(value, label, maxCount, maxLength) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid(`The ${label}s must be a list.`);
  /** @type {Map<string, string>} */
  const unique = new Map();
  for (const item of value) {
    if (typeof item !== 'string')
      invalid(`Invalid ${label}s: every ${label} must be text.`);
    const trimmed = item.trim();
    if (trimmed.length > maxLength) {
      invalid(
        `A ${label} is over ${maxLength} characters: "${trimmed.slice(0, 40)}…".`
      );
    }
    if (trimmed && !unique.has(foldCase(trimmed)))
      unique.set(foldCase(trimmed), trimmed);
  }
  if (unique.size > maxCount) {
    invalid(`Too many ${label}s: at most ${maxCount} ${label}s.`);
  }
  return [...unique.values()];
}

/**
 * @param {unknown} source
 * @returns {Source}
 */
function normalizeSource(source) {
  if (source === undefined) return { via: 'agent' };
  if (!isObject(source))
    invalid('The source must be an object with a via field.');
  const { via } = /** @type {Record<string, unknown>} */ (source);
  if (typeof via !== 'string' || !VIAS.includes(via)) {
    invalid(`Unknown source "${String(via)}"; use one of: ${VIAS.join(', ')}.`);
  }
  /** @type {Source} */
  const result = { via };
  for (const key of SOURCE_FIELDS) {
    const value = /** @type {Record<string, unknown>} */ (source)[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') invalid(`The source.${key} must be text.`);
    result[key] = value;
  }
  return result;
}

/**
 * Validate and normalize a note's fields. Throws MemoryError('invalid').
 *
 * @param {any} input
 * @returns {NoteFields & { unchecked: boolean, archived?: string }}
 */
export function normalizeInput(input) {
  if (!isObject(input)) invalid('A note must be an object.');
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) invalid('The note text is empty.');
  if (text.length > LIMITS.text) {
    invalid(
      `The note is ${text.length} characters; the limit is ${LIMITS.text}. Shorten it or split it into notes.`
    );
  }
  if (termSet(text).size === 0) invalid('The note has no searchable words.');
  if (!SCOPES.includes(input.scope)) {
    invalid(
      `Unknown scope "${input.scope}"; use one of: ${SCOPES.join(', ')}.`
    );
  }
  const repo =
    typeof input.repo === 'string' ? input.repo.trim() : (input.repo ?? null);
  if (input.scope === 'repo' && !repo)
    invalid('A repo note needs a repo (--repo <name>).');
  if (input.scope !== 'repo' && repo !== null) {
    invalid(
      `Only repo notes take a repo; this note's scope is ${input.scope}.`
    );
  }
  const rawRepoHash =
    typeof input.repoHash === 'string'
      ? input.repoHash.trim().toLowerCase() || null
      : (input.repoHash ?? null);
  if (rawRepoHash !== null && !REPO_HASH_RE.test(String(rawRepoHash))) {
    invalid(`Invalid repoHash "${String(input.repoHash)}".`);
  }
  if (input.scope !== 'repo' && rawRepoHash !== null) {
    invalid(
      `Only repo notes take a repoHash; this note's scope is ${input.scope}.`
    );
  }
  if (!TYPES.includes(input.type)) {
    invalid(`Unknown type "${input.type}"; use one of: ${TYPES.join(', ')}.`);
  }
  const pinned = input.pinned ?? false;
  if (typeof pinned !== 'boolean')
    invalid('The pinned field must be true or false.');
  const archived = input.archived;
  if (
    archived !== undefined &&
    (pinned ||
      typeof archived !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(archived) ||
      Number.isNaN(Date.parse(archived)))
  ) {
    invalid('An archived note needs an archive date and cannot be pinned.');
  }
  const supersedes = input.supersedes ?? null;
  if (supersedes !== null && typeof supersedes !== 'string') {
    invalid('The supersedes field must be a note id.');
  }
  const triggerMode = input.triggerMode;
  if (
    triggerMode !== undefined &&
    triggerMode !== 'inject' &&
    triggerMode !== 'block'
  ) {
    invalid('Use --trigger-mode inject or block.');
  }
  const triggers = normalizeList(
    input.triggers,
    'trigger',
    LIMITS.triggers,
    LIMITS.trigger
  );
  return {
    text,
    scope: input.scope,
    repo,
    ...(rawRepoHash ? { repoHash: rawRepoHash } : {}),
    type: input.type,
    tags: normalizeList(input.tags, 'tag', LIMITS.tags, LIMITS.tag),
    ...(input.cues === undefined
      ? {}
      : {
          cues: normalizeList(input.cues, 'cue', LIMITS.cues, LIMITS.cue),
        }),
    triggers,
    ...(triggerMode === undefined ? {} : { triggerMode }),
    source: normalizeSource(input.source),
    pinned,
    supersedes,
    unchecked: input.unchecked === true,
    ...(archived === undefined ? {} : { archived }),
  };
}

/** @param {string} trigger */
export function isSpecificBlockingTrigger(trigger) {
  return trigger
    .split('*')
    .some((run) => [...run.replace(/\s/g, '')].length >= BLOCK_TRIGGER_MIN);
}

/** Minimum non-whitespace, wildcard-free characters for an automatic/agent trigger. */
export const TRIGGER_MIN = 3;
const CJK_CUE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Whether a trigger is specific enough for automatic or agent writes (rejects
 * catch-all `*` or 1–2 char fragments).
 *
 * @param {string} trigger
 */
export function isSpecificTrigger(trigger) {
  return trigger
    .split('*')
    .some((run) => [...run.replace(/\s/g, '')].length >= TRIGGER_MIN);
}

/**
 * Whether a cue phrase is specific enough for automatic or agent writes:
 * at least two whitespace-separated words, or at least three non-whitespace
 * characters when written in CJK script.
 *
 * @param {string} cue
 */
export function isSpecificCue(cue) {
  if (/\S+\s+\S+/.test(cue)) return true;
  if (CJK_CUE_RE.test(cue) && [...cue.replace(/\s/g, '')].length >= 3) {
    return true;
  }
  return false;
}

/** @param {Pick<NoteFields, 'triggers' | 'triggerMode'>} note */
export function assertSpecificBlockingTriggers({ triggers, triggerMode }) {
  if (triggerMode !== 'block') return;
  const vague = triggers.find((trigger) => !isSpecificBlockingTrigger(trigger));
  if (vague !== undefined) {
    invalid(
      `A blocking trigger needs a run of at least ${BLOCK_TRIGGER_MIN} characters besides spaces between *s: "${vague}".`
    );
  }
}

/**
 * @param {unknown} changes
 * @returns {Record<string, unknown>}
 */
function normalizeChanges(changes) {
  if (!isObject(changes)) invalid('The changes must be an object.');
  for (const key of Object.keys(/** @type {object} */ (changes))) {
    if (!EDITABLE.includes(key)) {
      invalid(
        `Cannot change "${key}"; editable fields: ${EDITABLE.join(', ')}.`
      );
    }
  }
  return { .../** @type {object} */ (changes) };
}

/**
 * Refuse a note whose text, tags, cues, or triggers match a secret rule.
 *
 * @param {Pick<NoteFields, 'text' | 'tags' | 'triggers' | 'cues'>} fields
 */
export function assertNoSecrets({ text, tags, cues = [], triggers }) {
  const rules = new Set(
    [text, ...tags, ...cues, ...triggers].flatMap(findSecrets)
  );
  if (rules.size > 0) {
    throw new MemoryError(
      'secret',
      `Refused: the note looks like it holds a secret (${[...rules].join(', ')}). Notes must not hold secrets; save the fact without the value.`
    );
  }
}

/** @param {unknown} id @returns {id is string} */
export function isValidNoteId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

/**
 * Parse a legacy (`m12`) or v2 (`m-a3f1-42`) note ID for deterministic ordering.
 *
 * @param {string} id
 * @returns {{ prefix: string, device: string, seq: number } | null}
 */
function parseNoteId(id) {
  const legacy = LEGACY_ID_RE.exec(id);
  if (legacy) {
    return { prefix: legacy[1], device: '', seq: Number(legacy[2]) };
  }
  const v2 = V2_ID_RE.exec(id);
  if (v2) {
    return { prefix: v2[1], device: v2[2], seq: Number(v2[3]) };
  }
  return null;
}

/**
 * Compare two note IDs deterministically: legacy IDs (empty device) sort before
 * device-scoped v2 IDs, then by device tag, then numeric sequence, then prefix.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareNoteIds(a, b) {
  const pa = parseNoteId(a);
  const pb = parseNoteId(b);
  if (!pa || !pb) return asciiCompare(a, b);
  const devDiff = asciiCompare(pa.device, pb.device);
  if (devDiff !== 0) return devDiff;
  if (pa.seq !== pb.seq) return pa.seq - pb.seq;
  return asciiCompare(pa.prefix, pb.prefix);
}

/** @param {string} a @param {string} b */
const asciiCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Validate a device hex identifier for v2 IDs / ops.
 *
 * @param {string} deviceId
 * @returns {string}
 */
function normalizeDeviceId(deviceId) {
  const normalized =
    typeof deviceId === 'string' ? deviceId.trim().toLowerCase() : '';
  if (!DEVICE_HEX_RE.test(normalized)) {
    invalid(
      `Invalid deviceId "${String(deviceId)}": expected 4-16 hex characters.`
    );
  }
  return normalized;
}

/**
 * Read the local sync device id from `memory/sync/config.json` when sync is initialized,
 * so production memory writers automatically emit v2 device-scoped note ids, opId, and HLC.
 * Workspaces without sync keep legacy ids and replay untouched.
 *
 * @param {string} dir
 * @returns {string | undefined}
 */
export function localSyncDeviceId(dir) {
  const cfg = localSyncConfig(dir);
  if (!cfg || typeof cfg.deviceId !== 'string') return undefined;
  const normalized = cfg.deviceId.trim().toLowerCase();
  return DEVICE_HEX_RE.test(normalized) ? normalized : undefined;
}

/** @param {string} dir */
function localSyncConfig(dir) {
  return /** @type {Record<string, unknown> | null} */ (
    readJsonOrNull(path.join(dir, 'sync', 'config.json'))
  );
}

/** @param {string} dir */
export function localSyncMode(dir) {
  return localSyncConfig(dir)?.mode;
}

/** Check under the memory lock, including automatic edits and duplicate merges.
 * @param {string} dir
 * @param {string} [id] Omit to check replacement of the whole store.
 */
export function protectReceived(dir, id) {
  if (localSyncMode(dir) !== 'receive') return;
  if (
    readLog(dir).ops.some(
      (op) =>
        typeof op.syncedAt === 'string' &&
        (id === undefined || (op.note?.id ?? op.id) === id)
    )
  )
    invalid(
      'Synced notes are read-only in receive-only mode. Edit them on a full device.'
    );
}

/**
 * @param {string} dir
 * @param {string | undefined} explicitDeviceId
 * @returns {string | undefined}
 */
function resolveDeviceId(dir, explicitDeviceId) {
  return explicitDeviceId !== undefined
    ? normalizeDeviceId(explicitDeviceId)
    : localSyncDeviceId(dir);
}

/**
 * @param {string} device
 * @param {number} nowMs
 * @returns {string}
 */
function makeOpId(device, nowMs) {
  return `${device}-${nowMs}-${crypto.randomUUID().slice(0, 8)}`;
}

/** @param {string} text */
const textHash = (text) =>
  crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * Resolve an incoming v2 note id (`m-<dev4>-<n>`) back to a pre-sync legacy id (`m<n>`)
 * when the v2 id's device tag matches this machine (or a prior re-keyed tag) and the
 * legacy note exists locally.
 *
 * @param {Map<string, Note>} notes
 * @param {string} targetId
 * @param {string | string[] | null} localDeviceTag
 * @returns {string}
 */
function resolveLocalTargetId(notes, targetId, localDeviceTag) {
  if (notes.has(targetId) || !localDeviceTag) return targetId;
  const tags = Array.isArray(localDeviceTag)
    ? localDeviceTag
    : [localDeviceTag];
  if (tags.length === 0) return targetId;
  const parsed = V2_ID_RE.exec(targetId);
  if (parsed && tags.includes(parsed[2])) {
    const legacyId = `${parsed[1]}${parsed[3]}`;
    if (notes.has(legacyId)) return legacyId;
  }
  return targetId;
}

/**
 * Format a Hybrid Logical Clock timestamp: `<15-digit-ms>-<4-hex-counter>-<node>`.
 * Lexicographic ASCII order matches causal order.
 *
 * @param {number} ms
 * @param {number} counter
 * @param {string} [node]
 * @returns {string}
 */
export function formatHlc(ms, counter, node = 'local') {
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
  const safeCounter = Number.isFinite(counter)
    ? Math.max(0, Math.min(HLC_MAX_COUNTER, Math.floor(counter)))
    : 0;
  const safeNode =
    typeof node === 'string'
      ? node
          .trim()
          .toLowerCase()
          .replace(/[^0-9a-z_-]/g, '') || 'local'
      : 'local';
  return `${String(safeMs).padStart(15, '0')}-${safeCounter.toString(16).padStart(4, '0')}-${safeNode}`;
}

/**
 * Parse a formatted HLC string, or return null if invalid.
 *
 * @param {unknown} value
 * @returns {{ ms: number, counter: number, node: string } | null}
 */
export function parseHlc(value) {
  if (typeof value !== 'string') return null;
  const m = HLC_RE.exec(value);
  if (!m) return null;
  return {
    ms: Number(m[1]),
    counter: parseInt(m[2], 16),
    node: m[3],
  };
}

/**
 * Compare two HLC strings deterministically.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareHlc(a, b) {
  const pa = parseHlc(a);
  const pb = parseHlc(b);
  if (pa && pb) {
    if (pa.ms !== pb.ms) return pa.ms - pb.ms;
    if (pa.counter !== pb.counter) return pa.counter - pb.counter;
    return asciiCompare(pa.node, pb.node);
  }
  return asciiCompare(a, b);
}

/**
 * Advance a Hybrid Logical Clock relative to `lastSeenHlc` and local wall clock `nowMs`.
 *
 * @param {string | null | undefined} lastSeenHlc
 * @param {number} nowMs
 * @param {string} [node]
 * @returns {string}
 */
export function nextHlc(lastSeenHlc, nowMs, node = 'local') {
  const prev = parseHlc(lastSeenHlc);
  if (!prev || nowMs > prev.ms) {
    return formatHlc(nowMs, 0, node);
  }
  if (prev.counter >= HLC_MAX_COUNTER) {
    return formatHlc(prev.ms + 1, 0, node);
  }
  return formatHlc(prev.ms, prev.counter + 1, node);
}

/**
 * Find the maximum valid `op.hlc` across an op list, or null when none carry HLC.
 *
 * @param {Op[]} ops
 * @returns {string | null}
 */
export function maxHlcFromOps(ops) {
  /** @type {string | null} */
  let best = null;
  for (const op of ops) {
    if (!isObject(op) || !parseHlc(op.hlc)) continue;
    const hlc = /** @type {string} */ (op.hlc);
    if (best === null || compareHlc(hlc, best) > 0) {
      best = hlc;
    }
  }
  return best;
}

/**
 * Canonical ordering key for an op: prefers `op.hlc` when valid, otherwise derives
 * an HLC-shaped key from `op.at` and `op.device`/`op.opId` for backward compatibility.
 *
 * @param {Op} op
 * @returns {string}
 */
function opOrderKey(op) {
  if (typeof op?.hlc === 'string' && parseHlc(op.hlc)) {
    return op.hlc;
  }
  const parsedMs = typeof op?.at === 'string' ? Date.parse(op.at) : 0;
  const ms = Number.isFinite(parsedMs) ? parsedMs : 0;
  const node =
    typeof op?.device === 'string' && op.device
      ? op.device
      : typeof op?.opId === 'string' && op.opId
        ? op.opId
        : 'local';
  return formatHlc(ms, 0, node);
}

/**
 * Reject a run of conditional rewrites. Independent checks and metadata
 * updates survive even if the text they accompanied did not.
 * @param {MergeGuard[]} history @param {MergeGuard} interval
 * @param {Note} note @param {Record<string,string>} clocks
 */
function invalidateMerges(history, interval, note, clocks) {
  for (const guard of history.splice(history.indexOf(interval)).reverse()) {
    if (clocks.checked === guard.until) {
      clocks.checked = guard.checked;
      if (guard.checkedDay !== undefined) note.checked = guard.checkedDay;
    }
    if (clocks.updated === guard.until) {
      clocks.updated = guard.updatedStamp ?? guard.before;
      note.updated = guard.updated;
    }
  }
  clocks.text = interval.before;
}

/**
 * Keep the original signed guards available throughout replay. Successive
 * offline edits can first invalidate a merge, then satisfy a later one.
 * Only the final seeded text and precondition hashes are needed.
 * @param {Op} seed @param {Note} note @param {Record<string,string>} clocks
 * @param {Map<string, MergeGuard[]>} guards
 */
function matchSeedSuffix(seed, note, clocks, guards) {
  const { seedGuards: history, seedDates: dates, seedStamps: saved } = seed;
  if (!history || !dates || !saved || saved.text <= clocks.text) return;
  const hash = textHash(note.text);
  const index = history.findIndex(
    (g) => g.until > clocks.text && g.baseHash === hash
  );
  if (index < 0) return;
  const first = { ...history[index], before: clocks.text };
  // A preceding invalidated rewrite cannot own the dates of the new base.
  const removed = new Set(history.slice(0, index).map((g) => g.until));
  if (removed.has(first.checked) || first.checked < clocks.checked) {
    first.checked = clocks.checked;
    first.checkedDay = note.checked;
  }
  if (
    !first.updatedStamp ||
    removed.has(first.updatedStamp) ||
    first.updatedStamp < clocks.updated
  ) {
    first.updatedStamp = clocks.updated;
    first.updated = note.updated;
  }
  guards.set(note.id, [first, ...history.slice(index + 1)]);
  note.text = String(seed.note?.text);
  clocks.text = saved.text;
  if (saved.updated > clocks.updated) {
    note.updated = dates.updated;
    clocks.updated = saved.updated;
  }
  if (saved.checked > clocks.checked) {
    note.checked = dates.checked;
    clocks.checked = saved.checked;
  }
}

/**
 * A late unpin can make a suppressed archive effective. A late pin can
 * clear an archive even when a newer unpin owns the final pinned field.
 * @param {Note} note @param {Record<string,string>} clocks
 */
function reconcileArchive(note, clocks) {
  const day = clocks.pendingArchive ?? note.archived;
  if (!day) return;
  const afterPin = !clocks.pinSince || clocks.status > clocks.pinSince;
  const released =
    !clocks.pinSince ||
    Object.entries(clocks).some(
      ([key, end]) =>
        key.startsWith('unpin:') && end > clocks.pinSince && end < clocks.status
    );
  if (afterPin && released && !note.pinned) {
    note.status = 'archived';
    note.archived = day;
    delete clocks.pendingArchive;
  } else {
    note.status = 'active';
    delete note.archived;
    if (afterPin) clocks.pendingArchive = day;
    else delete clocks.pendingArchive;
  }
}

/**
 * Apply one op to the notes. Returns a problem, or null when applied.
 * When `lww` is provided (v2 opId/hlc replay), per-field LWW prevents older remote
 * edits from overwriting newer field values.
 *
 * @param {Map<string, Note>} notes
 * @param {Op} op
 * @param {Map<string, Record<string, string>>} [lww]
 * @param {Map<string, MergeGuard[]>} [guards]
 * @param {Map<string, Op>} [seeds] original snapshot adds with conditional text
 * @returns {string | null}
 */
function applyOp(notes, op, lww, guards, seeds) {
  if (!isObject(op) || typeof op.at !== 'string') return 'an op without a time';
  const label = `${op.op} ${op.id ?? op.note?.id ?? '?'} at ${op.at}`;
  if (!OPS.includes(op.op)) return `${label}: unknown op`;
  const day = op.at.slice(0, 10);
  const stamp = `${opOrderKey(op)}\0${typeof op.opId === 'string' ? op.opId : ''}`;
  try {
    if (op.op === 'add') {
      const id = op.note?.id;
      if (typeof id !== 'string' || !ID_RE.test(id))
        return `${label}: no valid id`;
      if (notes.has(id)) return `${label}: the id is already used`;
      const { unchecked, ...fields } = normalizeInput({
        ...op.note,
        unchecked: op.note?.checked === null,
      });
      notes.set(id, {
        id,
        ...fields,
        created: op.seedDates?.created ?? day,
        updated: op.seedDates?.updated ?? day,
        checked: op.seedDates ? op.seedDates.checked : unchecked ? null : day,
        status: fields.archived === undefined ? 'active' : 'archived',
      });
      if (lww) {
        if (Array.isArray(op.seedGuards)) guards?.set(id, [...op.seedGuards]);
        if (op.seedGuards?.length) seeds?.set(id, op);
        /** @type {Record<string,string>} */
        const clocks = {
          ...Object.fromEntries(LWW_FIELDS.map((field) => [field, stamp])),
          updated: stamp,
          ...op.seedStamps,
          ...(fields.pinned
            ? { pinSince: op.seedStamps?.pinned ?? stamp }
            : {}),
        };
        // Earlier snapshots encoded completed pin intervals as start → end.
        for (const [key, end] of Object.entries(op.seedStamps ?? {})) {
          if (!key.startsWith('pinUntil:')) continue;
          const start = key.slice('pinUntil:'.length);
          if (!clocks.pinSince || start > clocks.pinSince)
            clocks.pinSince = start;
          clocks['unpin:' + end] = end;
          delete clocks[key];
        }
        lww.set(id, clocks);
      }
      return null;
    }
    const note = notes.get(/** @type {string} */ (op.id));
    if (!note) return `${label}: unknown note`;
    // Offline edits must not rewrite a private interval during replay.
    if (op.syncedAt && note.scope === 'machine' && !isTaskDigest(note))
      return null;
    const noteStamps = lww?.get(note.id);
    const newer = (/** @type {string} */ field) =>
      !noteStamps ||
      !noteStamps[field] ||
      asciiCompare(stamp, noteStamps[field]) >= 0;
    // A publication is an atomic replacement. Never restore a deleted
    // body separately from the approved fields.
    const publication =
      op.op === 'update' && op.republished ? op.publication : undefined;
    if (note.status === 'deleted' && !publication) {
      if (op.op === 'restore' && op.undelete === true) {
        if (newer('status')) {
          note.status = 'active';
          delete note.deleted;
          delete note.why;
          delete note.archived;
          if (day > note.updated) note.updated = day;
          if (noteStamps) {
            noteStamps.status = stamp;
            noteStamps.undeleted = stamp;
            delete noteStamps.remoteDelete;
            noteStamps.updated = stamp;
          }
        }
        if (newer('checked')) {
          note.checked = day;
          if (noteStamps) noteStamps.checked = stamp;
        }
        return null;
      }
      // Locally valid edits may sort after an unseen peer deletion.
      return typeof op.syncedAt === 'string' || noteStamps?.remoteDelete
        ? null
        : `${label}: the note is deleted`;
    }
    if (op.op === 'update') {
      const guarded =
        op.source?.via === 'consolidate' &&
        typeof op.baseTextHash === 'string' &&
        typeof op.set?.text === 'string';
      // In a seeded replica the merged text is already present at add time.
      // An offline edit between the pre-merge value and the guarded update
      // would have invalidated that update in a full replay. Re-open the
      // affected fields without transferring the old body to the new peer.
      const history = guards?.get(note.id) ?? [];
      const interval =
        typeof op.set?.text === 'string' && !newer('text')
          ? history.find((g) => g.before < stamp && stamp < g.until)
          : undefined;
      const candidateChanges = normalizeChanges(op.set);
      // The precondition governs text alone. Metadata is independently
      // ordered even in legacy operations that combined these changes.
      if (
        guarded &&
        (interval?.baseHash ?? textHash(note.text)) !== op.baseTextHash
      ) {
        delete candidateChanges.text;
        if (!Object.keys(candidateChanges).length) return null;
      }
      if (
        interval &&
        noteStamps &&
        typeof candidateChanges.text === 'string' &&
        textHash(candidateChanges.text) !== interval.baseHash
      ) {
        invalidateMerges(history, interval, note, noteStamps);
      }
      /** @type {Record<string, unknown>} */
      const filtered = {};
      for (const [key, value] of Object.entries(candidateChanges)) {
        if (newer(key)) filtered[key] = value;
      }
      const baseForNormalize =
        filtered.scope !== undefined &&
        filtered.scope !== 'repo' &&
        filtered.repoHash === undefined
          ? { ...note, repoHash: null, ...filtered }
          : { ...note, ...filtered };
      const {
        text,
        tags,
        cues,
        triggers,
        triggerMode,
        type,
        scope,
        repo,
        repoHash,
      } = normalizeInput(baseForNormalize);
      if (Object.keys(filtered).length > 0) {
        if (noteStamps && typeof filtered.text === 'string') {
          if (guarded && typeof op.baseTextHash === 'string') {
            history.push({
              before: noteStamps.text,
              until: stamp,
              baseHash: op.baseTextHash,
              updated: note.updated,
              updatedStamp: noteStamps.updated,
              checked: noteStamps.checked,
              checkedDay: note.checked,
            });
            guards?.set(note.id, history);
          } else guards?.delete(note.id);
        }
        if (publication && newer('pinned')) {
          note.pinned = publication.pinned;
          if (noteStamps) {
            if (note.pinned) noteStamps.pinSince = stamp;
            else delete noteStamps.pinSince;
          }
        }
        if (publication && newer('status')) {
          const archived = !note.pinned && publication.archived;
          note.status = archived ? 'archived' : 'active';
          if (archived) note.archived = archived;
          else delete note.archived;
          delete note.deleted;
          delete note.why;
          if (noteStamps) {
            noteStamps.undeleted = stamp;
            delete noteStamps.remoteDelete;
            delete noteStamps.pendingArchive;
          }
        }
        if (
          noteStamps &&
          ((note.scope === 'machine' && scope !== 'machine') || op.republished)
        ) {
          for (const key of publication ? LWW_FIELDS : EDITABLE) {
            if (newer(key)) noteStamps[key] = stamp;
          }
          guards?.delete(note.id);
        }
        Object.assign(note, {
          text,
          tags,
          cues,
          triggers,
          triggerMode,
          type,
          scope,
          repo,
        });
        if (repoHash) note.repoHash = repoHash;
        else delete note.repoHash;
        if (noteStamps) {
          for (const key of Object.keys(filtered)) noteStamps[key] = stamp;
        }
        if (day >= note.updated) {
          note.updated = day;
          if (noteStamps)
            noteStamps.updated =
              guarded && Object.keys(filtered).length > 1
                ? stamp + '-metadata'
                : stamp;
        }
      }
      if (newer('checked')) {
        note.checked = day;
        if (noteStamps)
          noteStamps.checked =
            guarded && Object.keys(filtered).length > 1
              ? stamp + '-metadata'
              : stamp;
      }
      const seed = seeds?.get(note.id);
      if (seed && guards && noteStamps?.text === stamp && !publication)
        matchSeedSuffix(seed, note, noteStamps, guards);
    } else if (op.op === 'delete') {
      if (!newer('undeleted')) return null;
      if (op.source?.via === 'consolidate') {
        if (
          typeof op.baseTextHash === 'string' &&
          textHash(note.text) !== op.baseTextHash
        ) {
          // Source note was modified after consolidation read it; preserve the newer text.
          return null;
        }
        const keeperId = typeof op.keeperId === 'string' ? op.keeperId : null;
        if (keeperId) {
          const keeper = notes.get(keeperId);
          if (!keeper || keeper.status !== 'active') {
            // Cross-merge guard: never delete the last surviving note when its keeper is gone.
            return null;
          }
          if (
            typeof op.keeperTextHash === 'string' &&
            textHash(keeper.text) !== op.keeperTextHash
          ) {
            // Fan-in guard: keeper does not hold this consolidation's merged text; keep source alive.
            return null;
          }
        }
      }
      Object.assign(note, {
        status: 'deleted',
        deleted: day,
        why: op.why ?? '',
      });
      if (noteStamps) {
        noteStamps.status = stamp;
        if (op.syncedAt) noteStamps.remoteDelete = stamp;
      }
    } else if (op.op === 'pin') {
      if (noteStamps) {
        // A pin supersedes all older archives. A later archive is valid
        // only if the pin had already been released at that clock. Keep
        // redundant unpins until a newer pin makes them irrelevant.
        if (op.pinned && newer('pinSince')) {
          noteStamps.pinSince = stamp;
          for (const key of Object.keys(noteStamps)) {
            if (key.startsWith('unpin:') && noteStamps[key] < stamp)
              delete noteStamps[key];
          }
        } else if (!op.pinned && newer('pinSince')) {
          noteStamps['unpin:' + stamp] = stamp;
        }
        if (newer('pinned')) {
          note.pinned = op.pinned === true;
          noteStamps.pinned = stamp;
        }
        reconcileArchive(note, noteStamps);
      } else {
        note.pinned = op.pinned === true;
        if (note.pinned && note.status === 'archived') {
          note.status = 'active';
          delete note.archived;
        }
      }
    } else if (op.op === 'archive') {
      if (newer('status')) {
        if (noteStamps) {
          noteStamps.status = stamp;
          noteStamps.pendingArchive = day;
          reconcileArchive(note, noteStamps);
        } else if (!note.pinned) {
          note.status = 'archived';
          note.archived = day;
        }
      }
    } else if (op.op === 'restore') {
      if (newer('status')) {
        if (noteStamps) delete noteStamps.pendingArchive;
        note.status = 'active';
        delete note.archived;
        if (day > note.updated) note.updated = day;
        if (noteStamps) {
          noteStamps.status = stamp;
          noteStamps.updated = stamp;
          if (op.undelete) noteStamps.undeleted = stamp;
        }
      }
      if (newer('checked')) {
        note.checked = day;
        if (noteStamps) noteStamps.checked = stamp;
      }
    } else {
      if (newer('checked')) {
        note.checked = day;
        if (noteStamps) noteStamps.checked = stamp;
      }
    }
    return null;
  } catch (error) {
    return `${label}: ${/** @type {Error} */ (error).message}`;
  }
}

/**
 * Replay ops into notes. When any op carries a v2 `opId` or `hlc`, ops are
 * deduplicated by `opId`, causally ordered (`add` before mutations, then
 * `(hlc, opId)`), and replayed with per-field LWW. Legacy logs without `opId`
 * or `hlc` replay in log order.
 *
 * @param {Op[]} ops
 * @param {Map<string, Record<string,string>>} [stamps] Collect field clocks for a snapshot.
 * @param {Map<string, MergeGuard[]>} [guards] Collect conditional text preconditions.
 * @returns {{ notes: Note[], problems: string[] }}
 */
export function replay(ops, stamps, guards = new Map()) {
  /** @type {Map<string, Note>} */
  const notes = new Map();
  /** @type {string[]} */
  const problems = [];
  const hasV2 = ops.some(
    (op) =>
      isObject(op) &&
      ((typeof op.opId === 'string' && op.opId.length > 0) ||
        Boolean(parseHlc(op.hlc)))
  );
  if (!hasV2) {
    for (const op of ops) {
      const problem = applyOp(notes, op);
      if (problem) problems.push(problem);
    }
    return { notes: [...notes.values()], problems };
  }
  /** @type {Set<string>} */
  const seenOpIds = new Set();
  /** @type {{ op: Op, index: number }[]} */
  const ordered = [];
  ops.forEach((op, index) => {
    if (!isObject(op) || typeof op.at !== 'string') {
      ordered.push({ op, index });
      return;
    }
    if (typeof op.opId === 'string' && op.opId.length > 0) {
      if (seenOpIds.has(op.opId)) return;
      seenOpIds.add(op.opId);
    }
    ordered.push({ op, index });
  });
  ordered.sort((a, b) => {
    const aValid = isObject(a.op) && typeof a.op.at === 'string';
    const bValid = isObject(b.op) && typeof b.op.at === 'string';
    if (!aValid || !bValid) return a.index - b.index;
    const aAdd = a.op.op === 'add' ? 0 : 1;
    const bAdd = b.op.op === 'add' ? 0 : 1;
    if (aAdd !== bAdd) return aAdd - bAdd;
    const hlcCmp = compareHlc(opOrderKey(a.op), opOrderKey(b.op));
    if (hlcCmp !== 0) return hlcCmp;
    const aId = typeof a.op.opId === 'string' ? a.op.opId : '';
    const bId = typeof b.op.opId === 'string' ? b.op.opId : '';
    if (aId !== bId) return asciiCompare(aId, bId);
    return a.index - b.index;
  });
  /** @type {Map<string, Record<string, string>>} */
  const lww = stamps ?? new Map();
  const seeds = new Map();
  for (const { op } of ordered) {
    const problem = applyOp(notes, op, lww, guards, seeds);
    if (problem) problems.push(problem);
  }
  return { notes: [...notes.values()], problems };
}

/**
 * @param {string} content
 * @returns {{ ops: Op[], problems: string[] }}
 */
export function parseLog(content) {
  /** @type {Op[]} */
  const ops = [];
  /** @type {string[]} */
  const problems = [];
  content.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let op;
    try {
      op = JSON.parse(line);
    } catch {
      problems.push(`line ${index + 1}: not JSON`);
      return;
    }
    if (isObject(op)) ops.push(op);
    else problems.push(`line ${index + 1}: not an op`);
  });
  return { ops, problems };
}

/**
 * @param {string} file
 * @returns {unknown} the parsed JSON, or null when missing or unreadable
 */
export function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Every note (active and deleted) with the log's problems, from the cache
 * when the log is unchanged, else by replaying the log (and caching it).
 * `stamp` identifies the log state the notes come from (other caches key on
 * it); it is null when there is no log or the log changed while it was read.
 *
 * @param {string} dir the memory directory
 * @returns {{ notes: Note[], problems: string[], stamp: string | null }}
 */
export function loadNotes(dir) {
  const logFile = path.join(dir, LOG_FILE);
  const stat = fs.statSync(logFile, { throwIfNoEntry: false });
  if (!stat) return { notes: [], problems: [], stamp: null };
  // Include the cache version in the stamp shared with the recall index.
  const stamp = `${CACHE_VERSION}:${stat.size}:${stat.mtimeMs}`;
  const cacheFile = path.join(dir, CACHE_DIR, NOTES_CACHE_FILE);
  const cached = /** @type {any} */ (readJsonOrNull(cacheFile));
  if (cached?.version === CACHE_VERSION && cached.stamp === stamp) {
    return { notes: cached.notes, problems: cached.problems, stamp };
  }
  const content = fs.readFileSync(logFile);
  const parsed = parseLog(content.toString('utf-8'));
  const { notes, problems } = replay(parsed.ops);
  const result = { notes, problems: [...parsed.problems, ...problems] };
  // A writer appended between stat and read: the stamp would not match the
  // content, so leave caching to the next reader.
  if (content.length !== stat.size) return { ...result, stamp: null };
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  writeFileAtomic(
    cacheFile,
    JSON.stringify({ version: CACHE_VERSION, stamp, ...result })
  );
  return { ...result, stamp };
}

/**
 * Every op in the log, oldest first, and the lines that are not ops.
 *
 * @param {string} dir the memory directory
 * @returns {{ ops: Op[], problems: string[] }}
 */
export function readLog(dir) {
  const content = readIfExists(path.join(dir, LOG_FILE));
  return content === null ? { ops: [], problems: [] } : parseLog(content);
}

/**
 * The ops that touched one note, oldest first.
 *
 * @param {string} dir
 * @param {string} id
 * @returns {Op[]}
 */
export function noteHistory(dir, id) {
  return readLog(dir).ops.filter(
    (op) => (op?.op === 'add' ? op.note?.id : op?.id) === id
  );
}

/**
 * Run `fn` on the current notes under the memory lock.
 *
 * @template T
 * @param {string} dir
 * @param {(notes: Map<string, Note>) => T} fn
 * @returns {T}
 */
function mutate(dir, fn) {
  fs.mkdirSync(dir, { recursive: true });
  return withLock(
    dir,
    () => fn(new Map(loadNotes(dir).notes.map((note) => [note.id, note]))),
    { label: 'Memory' }
  );
}

/**
 * Append an op and apply it to `notes`; returns the note it changed.
 *
 * @param {string} dir
 * @param {Map<string, Note>} notes
 * @param {Op} op
 * @returns {Note}
 */
function commit(dir, notes, op) {
  if (op.id && !op.syncedAt) protectReceived(dir, op.id);
  fs.appendFileSync(
    path.join(dir, LOG_FILE),
    `${JSON.stringify(op)}\n`,
    'utf-8'
  );
  applyOp(notes, op);
  return /** @type {Note} */ (
    notes.get(op.id ?? /** @type {string} */ (op.note?.id))
  );
}

/**
 * @param {Map<string, Note>} notes
 * @param {string} id
 * @returns {Note}
 */
function activeNote(notes, id) {
  const note = notes.get(id);
  if (!note) {
    throw new MemoryError(
      'not-found',
      `No note ${id}. Run pnpm memory list to see the ids.`
    );
  }
  if (note.status === 'deleted')
    throw new MemoryError('deleted', `Note ${id} is deleted.`);
  return note;
}

/**
 * The next id: `t<n>` for a task digest, else `m<n>`, from one sequence.
 * When `deviceTag` (4-8 hex chars) is given, allocates a globally unique
 * device-scoped v2 id (`m-<deviceTag>-<n>` / `t-<deviceTag>-<n>`).
 *
 * @param {Map<string, Note>} notes
 * @param {string} via
 * @param {string | null} [deviceTag]
 */
function nextId(notes, via, deviceTag = null) {
  const prefix = via === 'digest' ? 't' : 'm';
  let max = 0;
  for (const id of notes.keys()) {
    const parsed = parseNoteId(id);
    if (!parsed) continue;
    // When allocating device-scoped v2 ids, also clear legacy sequence numbers on this
    // machine so `m-<dev4>-<n>` never collides with exported legacy `m<n>` notes.
    if (
      deviceTag
        ? parsed.device === deviceTag || parsed.device === ''
        : parsed.device === ''
    ) {
      max = Math.max(max, parsed.seq);
    }
  }
  return deviceTag
    ? `${prefix}-${deviceTag}-${max + 1}`
    : `${prefix}${max + 1}`;
}

/**
 * The most similar note in the same status, scope and repo, if similar enough
 * to be the same note (ties go to the newer one).
 *
 * @param {Iterable<Note>} notes
 * @param {Pick<NoteFields, 'text' | 'scope' | 'repo' | 'repoHash'>} fields
 * @param {'active' | 'archived'} [status]
 * @returns {Note | null}
 */
export function findNearDuplicate(notes, fields, status = 'active') {
  const terms = termSet(fields.text);
  /** @type {Note | null} */
  let best = null;
  let bestSimilarity = DUPLICATE_SIMILARITY;
  for (const note of notes) {
    if (
      note.status !== status ||
      note.scope !== fields.scope ||
      note.repo !== fields.repo
    ) {
      continue;
    }
    if (
      note.scope === 'repo' &&
      note.repoHash &&
      fields.repoHash &&
      note.repoHash !== fields.repoHash
    ) {
      continue;
    }
    const similarity = jaccard(terms, termSet(note.text));
    if (similarity >= bestSimilarity) {
      best = note;
      bestSimilarity = similarity;
    }
  }
  return best;
}

/**
 * `a` plus the items of `b` it lacks (case-insensitive), at most `max`.
 *
 * @param {string[]} a
 * @param {string[]} b
 * @param {number} max
 */
function joinLists(a, b, max) {
  const seen = new Set(a.map(foldCase));
  return [...a, ...b.filter((item) => !seen.has(foldCase(item)))].slice(0, max);
}

/**
 * Resolve optional `hlc` for a write op. To stay backward-compatible with local
 * legacy logs, `hlc` is emitted only when `deviceId` is given, `hlc` is passed
 * explicitly, or the existing log already contains v2 `hlc` ops.
 *
 * @param {string} dir
 * @param {Date} now
 * @param {{ deviceId?: string, hlc?: string }} [options]
 * @returns {string | undefined}
 */
function resolveWriteHlc(dir, now, { deviceId, hlc } = {}) {
  if (hlc !== undefined) {
    if (!parseHlc(hlc)) {
      invalid(`Invalid HLC timestamp "${String(hlc)}".`);
    }
    return hlc;
  }
  const existingOps = readLog(dir).ops;
  const lastHlc = maxHlcFromOps(existingOps);
  if (deviceId === undefined && lastHlc === null) return undefined;
  return nextHlc(lastHlc, now.getTime(), deviceId ?? 'local');
}

/**
 * Save a note. A near-duplicate of an active note in the same scope and repo
 * updates that note instead (new text and type, tags and triggers joined),
 * unless `merge` is false (task digests: two similar tasks are two notes).
 * A near-duplicate never changes the note's trigger mode, nor the triggers
 * of a blocking note: those take an explicit edit.
 * When `deviceId` is provided, allocates a device-scoped v2 note id and stamps
 * `opId` + `device` + `hlc` on the committed ops.
 *
 * @param {string} dir the memory directory
 * @param {NoteInput} input
 * @param {{ now?: Date, merge?: boolean, deviceId?: string, opId?: string, hlc?: string }} [options]
 * @returns {{ action: 'added' | 'merged' | 'unchanged', note: Note }}
 */
export function addNote(
  dir,
  input,
  { now = new Date(), merge = true, deviceId, opId, hlc } = {}
) {
  const fields = normalizeInput(input);
  assertNoSecrets(fields);
  // Imports restore saved notes as-is. Recall skips legacy broad blockers.
  if (fields.source.via !== 'import') assertSpecificBlockingTriggers(fields);
  assertAdmittedFields(fields, fields.source);
  const device = resolveDeviceId(dir, deviceId);
  const deviceTag = device ? device.slice(0, 4) : null;
  const at = now.toISOString();
  const resolvedOpId =
    opId ?? (device ? makeOpId(device, now.getTime()) : undefined);
  return mutate(dir, (notes) => {
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device, hlc });
    const existing =
      merge && fields.archived === undefined
        ? findNearDuplicate(notes.values(), fields)
        : null;
    if (existing) {
      const protectedMsg = protectedReason(existing, fields.source);
      if (
        fields.text !== existing.text &&
        (automatic(fields.source) || protectedMsg)
      ) {
        // Never silently overwrite a distinct fact from an automatic source
        // or silently discard a distinct fact that resembles a protected note.
      } else if (protectedMsg) {
        return { action: /** @type {const} */ ('unchanged'), note: existing };
      } else {
        const mode = existing.triggerMode ?? 'inject';
        if (fields.triggerMode !== undefined && fields.triggerMode !== mode) {
          const edit = [
            `pnpm memory edit ${existing.id} --trigger-mode ${fields.triggerMode}`,
            ...fields.triggers.map(
              (trigger) => `--trigger ${JSON.stringify(trigger)}`
            ),
          ].join(' ');
          invalid(
            `${existing.id} is a near-duplicate with trigger mode ${mode}; change it with ${edit}.`
          );
        }
        return mergeInto(dir, notes, existing, fields, at, {
          device,
          opId: resolvedOpId,
          hlc: resolvedHlc,
          nowMs: now.getTime(),
        });
      }
    }
    const { unchecked, ...rest } = fields;
    const id = nextId(notes, fields.source.via, deviceTag);
    const note = commit(dir, notes, {
      op: 'add',
      at,
      ...(resolvedOpId ? { opId: resolvedOpId } : {}),
      ...(device ? { device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
      note: { id, ...rest, ...(unchecked ? { checked: null } : {}) },
    });
    return { action: /** @type {const} */ ('added'), note };
  });
}

/**
 * @param {string} dir
 * @param {Map<string, Note>} notes
 * @param {Note} existing
 * @param {NoteFields} fields
 * @param {string} at
 * @param {{ device?: string, opId?: string, hlc?: string, nowMs?: number }} [meta]
 * @returns {{ action: 'merged' | 'unchanged', note: Note }}
 */
function mergeInto(dir, notes, existing, fields, at, meta = {}) {
  /** @type {Record<string, unknown>} */
  const set = {};
  if (fields.text !== existing.text) set.text = fields.text;
  if (fields.type !== existing.type) set.type = fields.type;
  const tags = joinLists(existing.tags, fields.tags, LIMITS.tags);
  if (tags.length !== existing.tags.length) set.tags = tags;
  const cues = joinLists(existing.cues ?? [], fields.cues ?? [], LIMITS.cues);
  if (cues.length !== (existing.cues?.length ?? 0)) set.cues = cues;
  // A blocking note's triggers change only through an explicit edit.
  if (existing.triggerMode !== 'block') {
    const triggers = joinLists(
      existing.triggers,
      fields.triggers,
      LIMITS.triggers
    );
    if (triggers.length !== existing.triggers.length) set.triggers = triggers;
  }
  const update = Object.keys(set).length > 0;
  const pin = fields.pinned && !existing.pinned;
  const { id } = existing;
  // commit applies each op to `existing` itself (it is the object in `notes`).
  if (update) {
    commit(dir, notes, {
      op: 'update',
      id,
      at,
      ...(meta.opId ? { opId: meta.opId } : {}),
      ...(meta.device ? { device: meta.device } : {}),
      ...(meta.hlc ? { hlc: meta.hlc } : {}),
      set,
      source: fields.source,
    });
  }
  if (pin) {
    const pinHlc = meta.hlc
      ? update
        ? nextHlc(
            meta.hlc,
            meta.nowMs ?? Date.parse(at),
            meta.device ?? 'local'
          )
        : meta.hlc
      : undefined;
    commit(dir, notes, {
      op: 'pin',
      id,
      at,
      ...(meta.opId ? { opId: `${meta.opId}-pin` } : {}),
      ...(meta.device ? { device: meta.device } : {}),
      ...(pinHlc ? { hlc: pinHlc } : {}),
      pinned: true,
    });
  }
  return { action: update || pin ? 'merged' : 'unchanged', note: existing };
}

/** @param {Source} source */
const automatic = (source) =>
  source.via === 'extract' || source.via === 'consolidate';

/** @param {Source} source */
const agentSession = (source) =>
  source.via === 'agent' && Boolean(source.harness);

/** @param {Source} source */
const restricted = (source) => automatic(source) || agentSession(source);

/**
 * Why `source` is not allowed to mutate or overwrite `note`, or null when allowed.
 *
 * @param {Note} note
 * @param {Source} source
 * @returns {string | null}
 */
function protectedReason(note, source) {
  if (!restricted(source)) return null;
  if (note.triggerMode === 'block') {
    return `${note.id} has a blocking trigger and needs a manual edit.`;
  }
  if (note.pinned) {
    return `${note.id} is pinned and needs a manual edit.`;
  }
  return null;
}

/** @param {Note} note @param {Source} source */
function protectBlockingNote(note, source) {
  const reason = protectedReason(note, source);
  if (reason) invalid(reason);
}

/**
 * Admission gate for automatic (`extract` / `consolidate`) and agent-session writes.
 *
 * @param {NoteFields} fields
 * @param {Source} source
 * @param {{ checkText?: boolean, checkTriggers?: boolean, checkCues?: boolean }} [checks]
 */
function assertAdmittedFields(
  fields,
  source,
  { checkText = true, checkTriggers = true, checkCues = true } = {}
) {
  if (!restricted(source)) return;
  if (fields.pinned) {
    invalid(
      'Automatic and agent writes cannot pin notes directly. Ask the user to run pnpm memory pin <id>.'
    );
  }
  if (fields.triggerMode === 'block') {
    invalid(
      'Automatic and agent writes cannot create blocking triggers directly. Ask the user to run this command.'
    );
  }
  if (checkText && looksLikeInstruction(fields.text)) {
    invalid(
      'Refused: text reads like an instruction for an agent, not a fact.'
    );
  }
  if (checkTriggers && fields.triggers.some((t) => !isSpecificTrigger(t))) {
    invalid(
      `Triggers from automatic or agent writes must include at least ${TRIGGER_MIN} non-wildcard characters.`
    );
  }
  if (checkCues && (fields.cues ?? []).some((c) => !isSpecificCue(c))) {
    invalid(
      'Cues from automatic or agent writes must be multi-word or specific CJK phrases (at least 3 characters).'
    );
  }
}

/**
 * Merge validated remote sync ops into the local memory log under the store
 * lock. Deduplicates by `opId`, refuses `machine`-scope notes (except verified
 * task digests), refuses secrets, and stamps `syncedAt` for `pnpm memory undo`.
 *
 * @param {string} dir
 * @param {Op[]} incomingOps
 * @param {{
 *   now?: Date,
 *   localDeviceId?: string,
 *   legacyDeviceTags?: string[],
 * }} [options]
 * @returns {{ applied: number, skipped: number, missing: number, refused: number, problems: string[] }}
 */
export function mergeSyncedOps(
  dir,
  incomingOps,
  { now = new Date(), localDeviceId, legacyDeviceTags = [] } = {}
) {
  const syncedAt = now.toISOString();
  const resolvedLocalDevice = resolveDeviceId(dir, localDeviceId);
  const localDeviceTag = resolvedLocalDevice
    ? resolvedLocalDevice.slice(0, 4)
    : null;
  const localDeviceTags = [
    ...new Set([
      ...(localDeviceTag ? [localDeviceTag] : []),
      ...legacyDeviceTags.filter((tag) => typeof tag === 'string' && tag),
    ]),
  ];
  return mutate(dir, (notes) => {
    const existingLog = readLog(dir);
    /** @type {Set<string>} */
    const seenOpIds = new Set();
    for (const existing of existingLog.ops) {
      if (typeof existing.opId === 'string' && existing.opId) {
        seenOpIds.add(existing.opId);
      }
    }
    const ordered = [...incomingOps].sort((a, b) => {
      const aAdd = a?.op === 'add' ? 0 : 1;
      const bAdd = b?.op === 'add' ? 0 : 1;
      if (aAdd !== bAdd) return aAdd - bAdd;
      const hlcCmp = compareHlc(opOrderKey(a), opOrderKey(b));
      if (hlcCmp !== 0) return hlcCmp;
      return asciiCompare(String(a?.opId ?? ''), String(b?.opId ?? ''));
    });

    let applied = 0;
    let skipped = 0;
    let missing = 0;
    let refused = 0;
    /** @type {string[]} */
    const problems = [];

    // Rebuild lazily only when a later op targets a possibly shadowed
    // delete. A bulk pull of independent deletes needs no extra replays.
    const pendingDeletes = new Set();
    for (const raw of ordered) {
      if (
        !isObject(raw) ||
        typeof raw.at !== 'string' ||
        !OPS.includes(raw.op) ||
        typeof raw.opId !== 'string' ||
        !raw.opId
      ) {
        problems.push('malformed synced op');
        skipped += 1;
        continue;
      }
      if (seenOpIds.has(raw.opId)) {
        skipped += 1;
        continue;
      }
      if (findSecrets(JSON.stringify(raw)).length > 0) {
        refused += 1;
        problems.push(`${raw.opId}: op contains a secret`);
        continue;
      }
      if (
        (raw.op === 'add' &&
          raw.note?.scope === 'machine' &&
          !isTaskDigest(raw.note)) ||
        (raw.op === 'update' && raw.set?.scope === 'machine')
      ) {
        refused += 1;
        problems.push(`${raw.opId}: machine-scoped op refused`);
        continue;
      }
      /** @type {string | undefined} */
      let resolvedTargetId;
      let needsReplayRefresh = false;
      let targetDeletedNoop = false;
      try {
        if (raw.op === 'add') {
          const id = raw.note?.id;
          if (typeof id !== 'string' || !ID_RE.test(id)) {
            problems.push(`${raw.opId}: invalid note id`);
            skipped += 1;
            continue;
          }
          const existingId = resolveLocalTargetId(notes, id, localDeviceTags);
          if (notes.has(existingId)) {
            skipped += 1;
            continue;
          }
          const normalized = normalizeInput({
            ...raw.note,
            unchecked: raw.note?.checked === null,
          });
          assertNoSecrets(normalized);
          assertSpecificBlockingTriggers(normalized);
        } else {
          resolvedTargetId = resolveLocalTargetId(
            notes,
            /** @type {string} */ (raw.id),
            localDeviceTags
          );
          if (pendingDeletes.has(resolvedTargetId)) refresh();
          const note = notes.get(resolvedTargetId);
          if (!note) {
            problems.push(`${raw.opId}: target note missing`);
            missing += 1;
            skipped += 1;
            continue;
          }
          if (note.status === 'deleted') {
            if (
              (raw.op === 'restore' && raw.undelete === true) ||
              raw.publication
            ) {
              needsReplayRefresh = true;
            } else {
              targetDeletedNoop = true;
            }
          }
          // Validate resolved target under the store lock: remote mutations may never
          // touch non-digest machine-local notes.
          if (note.scope === 'machine' && !isTaskDigest(note)) {
            refused += 1;
            problems.push(
              `${raw.opId}: refused remote ${raw.op} targeting machine-local note ${note.id}`
            );
            continue;
          }
          if (raw.op === 'update') {
            const changes = normalizeChanges(raw.set);
            if (
              isTaskDigest(note) &&
              ((changes.scope !== undefined && changes.scope !== note.scope) ||
                (changes.type !== undefined && changes.type !== note.type))
            ) {
              refused += 1;
              problems.push(
                `${raw.opId}: refused remote scope/type mutation on task digest ${note.id}`
              );
              continue;
            }
            const nextInput =
              changes.scope !== undefined &&
              changes.scope !== 'repo' &&
              changes.repoHash === undefined
                ? { ...note, repoHash: null, ...changes }
                : { ...note, ...changes };
            if (
              raw.publication !== undefined &&
              (raw.republished !== true ||
                !isObject(raw.publication) ||
                typeof raw.publication.pinned !== 'boolean' ||
                !EDITABLE.every((field) => Object.hasOwn(changes, field)))
            )
              invalid('Invalid note publication.');
            const next = normalizeInput(
              raw.publication
                ? {
                    ...nextInput,
                    pinned: raw.publication.pinned,
                    archived: raw.publication.archived,
                  }
                : nextInput
            );
            assertNoSecrets(next);
            assertSpecificBlockingTriggers(next);
          }
        }
      } catch (error) {
        if (error instanceof MemoryError && error.code === 'secret') {
          refused += 1;
          problems.push(`${raw.opId}: ${error.message}`);
        } else {
          skipped += 1;
          problems.push(`${raw.opId}: ${/** @type {Error} */ (error).message}`);
        }
        continue;
      }
      const resolvedKeeperId =
        typeof raw.keeperId === 'string'
          ? resolveLocalTargetId(notes, raw.keeperId, localDeviceTags)
          : undefined;
      const opToCommit = {
        ...raw,
        ...(resolvedTargetId !== undefined && resolvedTargetId !== raw.id
          ? { id: resolvedTargetId }
          : {}),
        ...(resolvedKeeperId !== undefined && resolvedKeeperId !== raw.keeperId
          ? { keeperId: resolvedKeeperId }
          : {}),
        syncedAt,
      };
      commit(dir, notes, opToCommit);
      if (opToCommit.op === 'delete') pendingDeletes.add(resolvedTargetId);
      if (opToCommit.source?.via === 'consolidate') {
        needsReplayRefresh = true;
      }
      if (needsReplayRefresh) refresh();
      seenOpIds.add(raw.opId);
      if (targetDeletedNoop) skipped += 1;
      else applied += 1;
    }

    return { applied, skipped, missing, refused, problems };

    function refresh() {
      pendingDeletes.clear();
      notes.clear();
      for (const rebuilt of replay(readLog(dir).ops).notes)
        notes.set(rebuilt.id, rebuilt);
    }
  });
}

/**
 * Change a note's text, tags, triggers, type, scope, or repo. Writes nothing
 * when the values are already the same.
 *
 * @param {string} dir
 * @param {string} id
 * @param {Partial<Pick<NoteFields, 'text' | 'tags' | 'cues' | 'triggers' | 'triggerMode' | 'type' | 'scope' | 'repo'>>} changes
 * @param {{ now?: Date, source?: Source, deviceId?: string, hlc?: string }} [options]
 * @returns {Note}
 */
export function updateNote(
  dir,
  id,
  changes,
  { now = new Date(), source, deviceId, hlc } = {}
) {
  const set = normalizeChanges(changes);
  const by = normalizeSource(source);
  const device = resolveDeviceId(dir, deviceId);
  return mutate(dir, (notes) => {
    const note = activeNote(notes, id);
    protectBlockingNote(note, by);
    const nextInput =
      set.scope !== undefined &&
      set.scope !== 'repo' &&
      set.repoHash === undefined
        ? { ...note, repoHash: null, ...set }
        : { ...note, ...set };
    const next = normalizeInput(nextInput);
    assertNoSecrets(next);
    if (Object.hasOwn(set, 'triggers') || Object.hasOwn(set, 'triggerMode')) {
      assertSpecificBlockingTriggers(next);
    }
    assertAdmittedFields(next, by, {
      checkText: Object.hasOwn(set, 'text'),
      checkTriggers: Object.hasOwn(set, 'triggers'),
      checkCues: Object.hasOwn(set, 'cues'),
    });
    /** @type {Record<string, unknown>} */
    const diff = {};
    for (const key of Object.keys(set)) {
      const value = next[/** @type {keyof NoteFields} */ (key)];
      if (
        JSON.stringify(value) !==
        JSON.stringify(note[/** @type {keyof Note} */ (key)])
      ) {
        diff[key] = value;
      }
    }
    if (Object.keys(diff).length === 0) return note;
    // Capture the explicitly approved fields when leaving a private scope.
    // A remote edit ordered inside an earlier private interval must not
    // replace this local selection when a later pull replays the log.
    const republished =
      (note.scope === 'repo' || note.scope === 'machine') &&
      next.scope !== 'machine' &&
      (next.scope !== note.scope ||
        next.repo !== note.repo ||
        next.repoHash !== note.repoHash);
    if (republished) {
      Object.assign(diff, {
        scope: next.scope,
        repo: next.repo,
        repoHash: next.repoHash ?? null,
        text: next.text,
        tags: next.tags,
        cues: next.cues ?? [],
        triggers: next.triggers,
        triggerMode: next.triggerMode ?? 'inject',
        type: next.type,
      });
    }
    const baseTextHash =
      by.via === 'consolidate' && Object.hasOwn(diff, 'text')
        ? textHash(note.text)
        : undefined;
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device, hlc });
    return commit(dir, notes, {
      op: 'update',
      id,
      at: now.toISOString(),
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
      ...(baseTextHash ? { baseTextHash } : {}),
      ...(republished
        ? {
            republished: true,
            publication: { pinned: note.pinned, archived: note.archived },
          }
        : {}),
      set: diff,
      source: by,
    });
  });
}

/**
 * Transfer searchable metadata while both records are locked. An intervening
 * edit or an overflowing metadata list leaves the source in active recall.
 *
 * @param {string} dir
 * @param {Map<string, Note>} notes
 * @param {Note} note being retired
 * @param {{ keeper: Note, sourceText: string }} merge
 * @param {string} at
 * @param {Source} source
 * @param {string | undefined} [device]
 */
function keepMergeMetadata(dir, notes, note, merge, at, source, device) {
  const keeper = activeNote(notes, merge.keeper.id);
  if (
    keeper.id === note.id ||
    keeper.status !== 'active' ||
    note.status !== 'active' ||
    keeper.text !== merge.keeper.text ||
    note.text !== merge.sourceText ||
    keeper.scope !== note.scope ||
    keeper.repo !== note.repo ||
    note.pinned
  ) {
    invalid(`The source or keeper changed before retiring ${note.id}.`);
  }
  protectBlockingNote(keeper, source);
  const tags = joinLists(keeper.tags, note.tags, Infinity);
  const cues = joinLists(keeper.cues ?? [], note.cues ?? [], Infinity);
  const triggers = joinLists(keeper.triggers, note.triggers, Infinity);
  if (
    tags.length === keeper.tags.length &&
    cues.length === (keeper.cues?.length ?? 0) &&
    triggers.length === keeper.triggers.length
  )
    return;
  const metadata = { tags, cues, triggers };
  assertNoSecrets(normalizeInput({ ...keeper, ...metadata }));
  const nowDate = new Date(at);
  const resolvedHlc = resolveWriteHlc(dir, nowDate, { deviceId: device });
  commit(dir, notes, {
    op: 'update',
    id: keeper.id,
    at,
    ...(device ? { opId: makeOpId(device, nowDate.getTime()), device } : {}),
    ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
    set: metadata,
    source,
  });
}

/**
 * Mark a note deleted. It stays in the log (history, undo) and in loadNotes
 * with `status: 'deleted'`, but is no longer recalled or merged into.
 *
 * @param {string} dir
 * @param {string} id
 * @param {string} why
 * @param {{ now?: Date, source?: Source, merge?: { keeper: Note, sourceText: string }, deviceId?: string, hlc?: string }} [options]
 * @returns {Note}
 */
export function deleteNote(
  dir,
  id,
  why,
  { now = new Date(), source, merge, deviceId, hlc } = {}
) {
  const reason = why.trim();
  if (!reason) invalid(`Give a reason for deleting ${id} (-m "why").`);
  const hits = findSecrets(reason);
  if (hits.length > 0) {
    throw new MemoryError(
      'secret',
      `Refused: delete reason matches secret rule (${hits.join(', ')}). Never save credentials or tokens to memory.`
    );
  }
  const by = normalizeSource(source);
  const device = resolveDeviceId(dir, deviceId);
  const at = now.toISOString();
  return mutate(dir, (notes) => {
    const note = activeNote(notes, id);
    protectBlockingNote(note, by);
    if (merge) {
      protectReceived(dir, id);
      keepMergeMetadata(dir, notes, note, merge, at, by, device);
    }
    let baseTextHash;
    let keeperId;
    let keeperTextHash;
    if (by.via === 'consolidate') {
      baseTextHash = textHash(note.text);
      const retireMatch = CONSOLIDATE_RETIRE_RE.exec(reason);
      const keeper = retireMatch
        ? notes.get(retireMatch[1].toLowerCase())
        : undefined;
      if (keeper) {
        keeperId = keeper.id;
        keeperTextHash = textHash(keeper.text);
      }
    }
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device, hlc });
    return commit(dir, notes, {
      op: 'delete',
      id,
      at,
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
      ...(baseTextHash ? { baseTextHash } : {}),
      ...(keeperId ? { keeperId } : {}),
      ...(keeperTextHash ? { keeperTextHash } : {}),
      why: reason,
      source: by,
    });
  });
}

/** @param {Note} note @param {Date} now @param {Usage} [usage] */
export function canArchive(note, now, usage) {
  if (note.status !== 'active' || note.pinned || note.triggerMode === 'block')
    return false;
  const daysSince = (/** @type {string} */ date) =>
    (now.getTime() - Date.parse(date)) / DAY_MS;
  if (note.source.via === 'digest') return daysSince(note.updated) > 30;
  return isStale(note, now) && daysSince(usage?.lastHit ?? note.updated) > 60;
}

/** @param {string} dir @param {string} id @param {Date} now */
export function archiveNote(dir, id, now) {
  const device = localSyncDeviceId(dir);
  return mutate(dir, (notes) => {
    const note = activeNote(notes, id);
    if (!canArchive(note, now, readUsage(dir)[id]))
      invalid(`${id} is no longer eligible for archiving.`);
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device });
    return commit(dir, notes, {
      op: 'archive',
      id,
      at: now.toISOString(),
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
    });
  });
}

/** @param {string} dir @param {string} id @param {Date} [now] */
export function restoreNote(dir, id, now = new Date()) {
  const device = localSyncDeviceId(dir);
  return mutate(dir, (notes) => {
    const note = activeNote(notes, id);
    if (note.status === 'active') return note;
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device });
    return commit(dir, notes, {
      op: 'restore',
      id,
      at: now.toISOString(),
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
    });
  });
}

/**
 * @param {string} dir
 * @param {string} id
 * @param {boolean} pinned
 * @param {{ now?: Date, source?: Source, deviceId?: string, hlc?: string }} [options]
 * @returns {Note}
 */
export function setPinned(
  dir,
  id,
  pinned,
  { now = new Date(), source, deviceId, hlc } = {}
) {
  if (source && restricted(normalizeSource(source))) {
    invalid(
      'Automatic and agent writes cannot pin or unpin notes directly. Ask the user to run pnpm memory pin/unpin <id>.'
    );
  }
  const device = resolveDeviceId(dir, deviceId);
  return mutate(dir, (notes) => {
    const note = activeNote(notes, id);
    if (pinned && note.status === 'archived')
      invalid(`Restore ${id} before pinning it.`);
    if (note.pinned === pinned) return note;
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device, hlc });
    return commit(dir, notes, {
      op: 'pin',
      id,
      at: now.toISOString(),
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
      pinned,
    });
  });
}

/**
 * Record that a note was confirmed today (it is no longer stale or unchecked).
 *
 * @param {string} dir
 * @param {string} id
 * @param {{ now?: Date, deviceId?: string, hlc?: string }} [options]
 * @returns {Note}
 */
export function checkNote(dir, id, { now = new Date(), deviceId, hlc } = {}) {
  const device = resolveDeviceId(dir, deviceId);
  return mutate(dir, (notes) => {
    activeNote(notes, id);
    const resolvedHlc = resolveWriteHlc(dir, now, { deviceId: device, hlc });
    return commit(dir, notes, {
      op: 'check',
      id,
      at: now.toISOString(),
      ...(device ? { opId: makeOpId(device, now.getTime()), device } : {}),
      ...(resolvedHlc ? { hlc: resolvedHlc } : {}),
    });
  });
}

/**
 * Whether a fact or how-to needs re-checking: never checked (imported), or
 * last checked more than `maxAgeDays` ago. Preferences and episodes are never
 * stale.
 *
 * @param {Pick<Note, 'type' | 'checked'>} note
 * @param {Date} [now]
 * @param {number} [maxAgeDays]
 */
export function isStale(note, now = new Date(), maxAgeDays = STALE_DAYS) {
  if (note.type === 'preference' || note.type === 'episode') return false;
  if (note.checked === null) return true;
  return (
    (now.getTime() - Date.parse(`${note.checked}T00:00:00Z`)) / DAY_MS >
    maxAgeDays
  );
}

/**
 * @param {string} dir
 * @returns {Record<string, Usage>}
 */
export function readUsage(dir) {
  const data = readJsonOrNull(path.join(dir, CACHE_DIR, USAGE_FILE));
  return isObject(data) ? /** @type {Record<string, Usage>} */ (data) : {};
}

/**
 * Count one recall for each id. Not locked: concurrent hooks may lose a
 * count, which only nudges ranking.
 *
 * @param {string} dir
 * @param {string[]} ids
 * @param {Date} [now]
 */
export function recordHits(dir, ids, now = new Date()) {
  if (ids.length === 0) return;
  const usage = readUsage(dir);
  for (const id of ids) {
    const hits = usage[id]?.hits;
    usage[id] = {
      hits: typeof hits === 'number' ? hits + 1 : 1,
      lastHit: now.toISOString(),
    };
  }
  const file = path.join(dir, CACHE_DIR, USAGE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(usage));
}
