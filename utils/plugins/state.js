/**
 * The plugin state file, `.kyoten/plugins.json` (git-ignored): the harnesses
 * in use, where each added agent and hook came from, and the ledger of agent
 * files `kyoten plugin sync` wrote. Only the CLI and the setup step write it,
 * inside `withStateLock`; the hook dispatcher only reads it.
 *
 * Skills are not listed here: `skills-lock.local.json` records added skills.
 */
import fs from 'fs';
import path from 'path';
import { readIfExists, withLock, writeFileAtomic } from '../task/store.js';

export const STATE_DIR = '.kyoten';
// Repo-relative with `/` (shown in messages; path.join accepts it on Windows).
export const STATE_FILE = `${STATE_DIR}/plugins.json`;
export const STATE_SCHEMA = 1;
export const HARNESSES = ['claude', 'codex', 'dsh', 'agy'];
export const KINDS = ['skill', 'agent', 'hook'];
export const MAX_NAME_LENGTH = 64;
export const PLUGIN_AGENTS_DIR = 'plugins/agents';
export const PLUGIN_HOOKS_DIR = 'plugins/hooks';
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Agent files sync may write; nothing else is ever listed in the ledger. */
export const GENERATED_RE =
  /^(?:\.claude\/agents\/plugin--[a-z0-9]+(?:-[a-z0-9]+)*\.md|\.codex\/agents\/plugin--[a-z0-9]+(?:-[a-z0-9]+)*\.toml|\.agents\/agents\/plugin--[a-z0-9]+(?:-[a-z0-9]+)*\.md)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SOURCE_KEYS = new Set(['url', 'commit', 'path', 'dir']);

/**
 * @typedef {'claude' | 'codex' | 'dsh' | 'agy'} Harness
 * @typedef {'skill' | 'agent' | 'hook'} Kind
 * @typedef {{ url?: string, commit?: string, path?: string, dir?: string }} Source
 *   `url` + `commit` for a clone, `dir` for a folder; `path` is the item
 *   inside the source
 * @typedef {{ source: Source }} ItemEntry
 * @typedef {{ agent: string, sha256: string }} GeneratedEntry
 * @typedef {{
 *   schema: number,
 *   harnesses?: Harness[],
 *   agents: Record<string, ItemEntry>,
 *   hooks: Record<string, ItemEntry>,
 *   generated: Record<string, GeneratedEntry>,
 * }} PluginState
 *   `harnesses` is absent while every harness is in use
 */

/** @returns {PluginState} */
export function emptyState() {
  return { schema: STATE_SCHEMA, agents: {}, hooks: {}, generated: {} };
}

/**
 * Why `name` is not a valid item name, or null when it is.
 *
 * @param {unknown} name
 * @returns {string | null}
 */
export function checkName(name) {
  if (
    typeof name === 'string' &&
    name.length <= MAX_NAME_LENGTH &&
    NAME_RE.test(name)
  ) {
    return null;
  }
  return `"${String(name)}" is not a valid name: use lowercase words joined by single hyphens, at most ${MAX_NAME_LENGTH} characters`;
}

/** @param {unknown} value */
export const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {unknown} error */
export const errorMessage = (error) =>
  error instanceof Error ? error.message : String(error);

/**
 * The first problem in a parsed state file, or null.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function stateProblem(value) {
  if (!isObject(value)) return 'not an object';
  const state = /** @type {Record<string, unknown>} */ (value);
  if (state.schema !== STATE_SCHEMA) return `schema is not ${STATE_SCHEMA}`;
  if (state.harnesses !== undefined) {
    if (
      !Array.isArray(state.harnesses) ||
      state.harnesses.some((h) => !HARNESSES.includes(h))
    ) {
      return `harnesses must list only ${HARNESSES.join(', ')}`;
    }
  }
  for (const kind of ['agents', 'hooks']) {
    const items = state[kind];
    if (!isObject(items)) return `${kind} is not an object`;
    for (const [name, entry] of Object.entries(
      /** @type {Record<string, unknown>} */ (items)
    )) {
      if (checkName(name)) return `${kind}: ${checkName(name)}`;
      const source = isObject(entry)
        ? /** @type {Record<string, unknown>} */ (entry).source
        : undefined;
      if (!isObject(source)) return `${kind}.${name}: no source`;
      const fields = Object.entries(
        /** @type {Record<string, unknown>} */ (source)
      );
      if (
        fields.some(
          ([key, field]) => !SOURCE_KEYS.has(key) || typeof field !== 'string'
        )
      ) {
        return `${kind}.${name}: source fields must be url, commit, path, or dir strings`;
      }
      const keys = new Set(fields.map(([key]) => key));
      if (keys.has('url') === keys.has('dir')) {
        return `${kind}.${name}: source needs exactly one of url and dir`;
      }
    }
  }
  if (!isObject(state.generated)) return 'generated is not an object';
  for (const [file, entry] of Object.entries(
    /** @type {Record<string, unknown>} */ (state.generated)
  )) {
    if (!GENERATED_RE.test(file)) return `generated: ${file} is not allowed`;
    const record = /** @type {Record<string, unknown>} */ (entry);
    if (
      !isObject(entry) ||
      checkName(record.agent) ||
      typeof record.sha256 !== 'string' ||
      !SHA256_RE.test(record.sha256)
    ) {
      return `generated: ${file} needs an agent name and a sha256`;
    }
  }
  return null;
}

/** @param {string} reason */
function unreadable(reason) {
  return new Error(
    `${STATE_FILE} is not valid (${reason}); no plugin hook runs until it is fixed.\nFix: move ${STATE_FILE} and every plugin--* file in .claude/agents, .codex/agents, and .agents/agents aside, then add your agents and hooks again (kyoten plugin add …)`
  );
}

/**
 * Read `.kyoten/plugins.json`; an empty state when it does not exist.
 * Throws (with a Fix line) when it exists but is not a valid state.
 *
 * @param {string} rootDir
 * @returns {PluginState}
 */
export function readState(rootDir) {
  const raw = readIfExists(path.join(rootDir, STATE_FILE));
  if (raw === null) return emptyState();
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw unreadable('not JSON');
  }
  const problem = stateProblem(value);
  if (problem) throw unreadable(problem);
  return /** @type {PluginState} */ (value);
}

/**
 * Write the state atomically. Call it inside `withStateLock`.
 *
 * @param {string} rootDir
 * @param {PluginState} state
 */
export function writeState(rootDir, state) {
  fs.mkdirSync(path.join(rootDir, STATE_DIR), { recursive: true });
  const { harnesses, ...rest } = state;
  const out = {
    schema: STATE_SCHEMA,
    ...(harnesses ? { harnesses } : {}),
    agents: rest.agents,
    hooks: rest.hooks,
    generated: rest.generated,
  };
  writeFileAtomic(
    path.join(rootDir, STATE_FILE),
    `${JSON.stringify(out, null, 2)}\n`
  );
}

/**
 * Run `fn` holding the one plugin lock, `.kyoten/.lock`.
 *
 * @template T
 * @param {string} rootDir
 * @param {() => T} fn
 * @param {{ timeoutMs?: number }} [options]
 * @returns {T}
 */
export function withStateLock(rootDir, fn, options = {}) {
  const dir = path.join(rootDir, STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return withLock(dir, fn, { ...options, label: 'kyoten plugin' });
}

/**
 * The harnesses in use (every harness when none is stored).
 *
 * @param {PluginState} state
 * @returns {Harness[]}
 */
export function harnessesInUse(state) {
  return state.harnesses ?? /** @type {Harness[]} */ ([...HARNESSES]);
}

/**
 * Parse `kyoten plugin harness <list>|all`: null for all, else the named
 * harnesses in the canonical order.
 *
 * @param {string | undefined} text
 * @returns {Harness[] | null}
 */
export function parseHarnessList(text) {
  const fix = `Fix: kyoten plugin harness ${HARNESSES.join(',')} (any of them, or all)`;
  if (text?.trim() === 'all') return null;
  const names = (text ?? '')
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) throw new Error(`Name the harnesses.\n${fix}`);
  for (const name of names) {
    if (!HARNESSES.includes(name)) {
      throw new Error(`Unknown harness "${name}".\n${fix}`);
    }
  }
  return /** @type {Harness[]} */ (HARNESSES.filter((h) => names.includes(h)));
}

/**
 * The absolute path of `parts` under `rootDir`. Every part must be a plain
 * name, and every part that exists must be a real folder (the last one may
 * also be a real file), never a link, so nothing can reach outside the root.
 *
 * @param {string} rootDir
 * @param {string[]} parts
 * @returns {string}
 */
export function resolveUnder(rootDir, parts) {
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /[/\\]/.test(part)) {
      throw new Error(
        `Unsafe path: ${parts.join('/')}.\nFix: use a plain item name`
      );
    }
  }
  let current = rootDir;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const shown = parts.slice(0, index + 1).join('/');
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${shown} is a link; kyoten plugin only uses real folders and files.\nFix: replace ${shown} with a real folder or file`
      );
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw new Error(`${shown} is not a folder.\nFix: move ${shown} aside`);
    }
  }
  return path.join(rootDir, ...parts);
}

/**
 * `plugins/agents/<name>.md`, or `plugins/hooks/<name>` (with `file`, a file
 * in it), through `resolveUnder`.
 *
 * @param {string} rootDir
 * @param {'agent' | 'hook'} kind
 * @param {string} name
 * @param {string} [file]
 */
export function itemPath(rootDir, kind, name, file) {
  return resolveUnder(
    rootDir,
    kind === 'agent'
      ? [...PLUGIN_AGENTS_DIR.split('/'), `${name}.md`]
      : [...PLUGIN_HOOKS_DIR.split('/'), name, ...(file ? [file] : [])]
  );
}
