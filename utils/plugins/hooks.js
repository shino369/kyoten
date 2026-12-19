/**
 * Plugin hooks: `plugins/hooks/<name>/hook.json` and its scripts. The format
 * is checked strictly (unknown keys are errors, so a typo is reported rather
 * than doing nothing). Which plugin events a harness runs comes from the
 * `plugins-*` entries of the hook manifest (utils/harness/hooks.js).
 *
 * ```json
 * { "schema": 1, "name": "no-prod-db", "harnesses": ["claude", "codex"],
 *   "hooks": [{ "event": "pre_tool", "tools": ["shell"], "run": ["node", "guard.js"] }] }
 * ```
 */
import fs from 'fs';
import path from 'path';
import { HOOKS } from '../harness/hooks.js';
import { HARNESSES, checkName, isObject } from './state.js';

export const HOOK_FILE = 'hook.json';
export const HOOK_EVENTS = [
  'pre_tool',
  'post_tool',
  'stop',
  'prompt',
  'approval',
];
export const TOOL_KINDS = ['shell', 'edit', 'read'];
const TOOL_EVENTS = new Set(['pre_tool', 'post_tool']);
const TOP_KEYS = new Set([
  'schema',
  'name',
  'description',
  'harnesses',
  'hooks',
  'cli',
]);
const HOOK_KEYS = new Set(['event', 'tools', 'run']);
/** The manifest spec that wires each plugin event. */
const SPEC_EVENTS = /** @type {Record<string, string>} */ ({
  'plugins-pre-tool': 'pre_tool',
  'plugins-post-tool': 'post_tool',
  'plugins-stop': 'stop',
  'plugins-prompt': 'prompt',
  'plugins-approval': 'approval',
});

/**
 * @typedef {import('./state.js').Harness} Harness
 * @typedef {import('../harness/hooks.js').HookSpec} HookSpec
 * @typedef {{ event: string, tools?: string[], run: string[] }} HookEntry
 *   `tools` is filled in (all kinds) for tool events
 * @typedef {{ schema: 1, name: string, description?: string, harnesses: Harness[], hooks: HookEntry[], cli?: string[] }} HookFile
 */

/**
 * One hook entry as shown: `pre_tool (shell) node guard.js`.
 *
 * @param {HookEntry} entry
 */
export const entryLabel = (entry) =>
  `${entry.event}${entry.tools ? ` (${entry.tools.join(', ')})` : ''} ${entry.run.join(' ')}`;

/**
 * Whether `name` is an executable file in a PATH folder.
 *
 * @param {string} name
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 */
export function onSystemPath(
  name,
  env = process.env,
  platform = process.platform
) {
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
      : [''];
  return (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) =>
      exts.some((ext) =>
        fs
          .statSync(path.join(dir, name + ext), { throwIfNoEntry: false })
          ?.isFile()
      )
    );
}

/**
 * Whether `run[0]` names a file in the hook folder: a path (`./x.sh`,
 * `bin/x`), or a bare name that exists there.
 *
 * @param {string} command
 * @param {string} hookDir
 */
const isFolderFile = (command, hookDir) =>
  /[/\\]/.test(command) ||
  Boolean(fs.lstatSync(path.join(hookDir, command), { throwIfNoEntry: false }));

/**
 * The program and arguments for a hook's `run`: `node` is the Node running
 * kyoten, a file in the hook folder runs by its path, anything else is
 * looked up on PATH.
 *
 * @param {string[]} run
 * @param {string} hookDir
 * @returns {{ command: string, args: string[] }}
 */
export function resolveCommand(run, hookDir) {
  const [first, ...args] = run;
  if (first === 'node') return { command: process.execPath, args };
  if (isFolderFile(first, hookDir)) {
    return { command: path.resolve(hookDir, first), args };
  }
  return { command: first, args };
}

/**
 * Resolve a hook's `cli` argv so it can run from the caller's working
 * directory: when `cli[0]` is `node` and `cli[1]` names a real file inside the
 * hook folder, resolve `cli[1]` against `hookDir`.
 *
 * @param {string[]} cli
 * @param {string} hookDir
 * @returns {{ command: string, args: string[] }}
 */
export function resolveCliCommand(cli, hookDir) {
  const resolved = resolveCommand(cli, hookDir);
  if (cli[0] === 'node' && resolved.args.length > 0) {
    const script = resolved.args[0];
    if (
      script &&
      !script.startsWith('-') &&
      !path.isAbsolute(script) &&
      !/^[A-Za-z]:/.test(script)
    ) {
      const full = path.resolve(hookDir, script);
      const rel = path.relative(hookDir, full);
      if (
        rel !== '' &&
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()
      ) {
        return {
          command: resolved.command,
          args: [full, ...resolved.args.slice(1)],
        };
      }
    }
  }
  return resolved;
}

/**
 * Check that `target` names a real file inside `hookDir` (no absolute path,
 * no `..`, no symlink along any segment).
 *
 * @param {string} target
 * @param {string} hookDir
 * @param {string} [outsideMessage]
 * @returns {string | null}
 */
function checkFolderFile(
  target,
  hookDir,
  outsideMessage = `${target} is not a file in the hook folder`
) {
  if (path.isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
    return outsideMessage;
  }
  const file = path.resolve(hookDir, target);
  const rel = path.relative(hookDir, file);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return outsideMessage;
  }
  // Every part of the path must be a real folder or file, never a link.
  let current = hookDir;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) {
      return `${target} is not a file in the hook folder`;
    }
  }
  return fs.lstatSync(file).isFile()
    ? null
    : `${target} is not a file in the hook folder`;
}

/**
 * Check `run[0]`: problems and warnings for one hook entry.
 *
 * @param {string} command
 * @param {string} hookDir
 * @param {(name: string) => boolean} onPath
 * @returns {{ problem?: string, warning?: string }}
 */
function checkCommand(command, hookDir, onPath) {
  if (command === 'node') return {};
  const outside = `${command} must be node, a command on PATH, or a file in the hook folder`;
  if (path.isAbsolute(command) || /^[A-Za-z]:/.test(command)) {
    return { problem: outside };
  }
  if (!isFolderFile(command, hookDir)) {
    return onPath(command) ? {} : { warning: `${command} is not on PATH` };
  }
  const problem = checkFolderFile(command, hookDir, outside);
  return problem ? { problem } : {};
}

/**
 * Validate a command argv list (`hooks[i].run` or top-level `cli`).
 *
 * @param {unknown} value
 * @param {string} at
 * @param {string} hookDir
 * @param {(name: string) => boolean} onPath
 * @param {string[]} problems
 * @param {string[]} warnings
 */
function checkArgv(value, at, hookDir, onPath, problems, warnings) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((arg) => typeof arg !== 'string' || arg.includes('\u0000')) ||
    value[0] === ''
  ) {
    problems.push(`${at}: must be a list of strings, the first one not empty`);
    return;
  }
  const checked = checkCommand(value[0], hookDir, onPath);
  if (checked.problem) problems.push(`${at}: ${checked.problem}`);
  if (checked.warning) warnings.push(`${at}: ${checked.warning}`);
}
/**
 * Check a hook.json. `hookDir` is the hook's folder (its name must equal
 * `name`). Returns the hook with defaults filled in, or null with problems.
 *
 * @param {string} text
 * @param {string} hookDir
 * @param {{ onPath?: (name: string) => boolean }} [options]
 * @returns {{ hook: HookFile | null, problems: string[], warnings: string[] }}
 */
export function checkHook(
  text,
  hookDir,
  { onPath = (name) => onSystemPath(name) } = {}
) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { hook: null, problems: [`${HOOK_FILE}: not valid JSON`], warnings };
  }
  if (!isObject(value)) {
    return { hook: null, problems: [`${HOOK_FILE}: not an object`], warnings };
  }
  const data = /** @type {Record<string, unknown>} */ (value);
  for (const key of Object.keys(data)) {
    if (!TOP_KEYS.has(key)) problems.push(`${key}: unknown key`);
  }
  if (data.schema !== 1) problems.push('schema: must be 1');
  const folder = path.basename(hookDir);
  if (checkName(folder)) {
    problems.push(`name: ${checkName(folder)}`);
  } else if (data.name !== folder) {
    problems.push(`name: must be "${folder}" (the folder name)`);
  }
  if (data.description !== undefined && typeof data.description !== 'string') {
    problems.push('description: must be a string');
  }
  const harnesses = data.harnesses;
  if (
    !Array.isArray(harnesses) ||
    harnesses.length === 0 ||
    harnesses.some((h) => !HARNESSES.includes(h))
  ) {
    problems.push(`harnesses: list one or more of ${HARNESSES.join(', ')}`);
  } else {
    for (const [index, harness] of harnesses.entries()) {
      if (harnesses.indexOf(harness) !== index) {
        problems.push(`harnesses: ${harness} appears twice`);
      }
    }
  }
  /** @type {HookEntry[]} */
  const entries = [];
  if (!Array.isArray(data.hooks) || data.hooks.length === 0) {
    problems.push('hooks: list one or more hooks');
  } else {
    for (const [index, raw] of data.hooks.entries()) {
      const at = `hooks[${index}]`;
      if (!isObject(raw)) {
        problems.push(`${at}: must be an object`);
        continue;
      }
      const entry = /** @type {Record<string, unknown>} */ (raw);
      for (const key of Object.keys(entry)) {
        if (!HOOK_KEYS.has(key)) problems.push(`${at}.${key}: unknown key`);
      }
      const event = /** @type {string} */ (entry.event);
      if (!HOOK_EVENTS.includes(event)) {
        problems.push(
          `${at}.event: must be pre_tool, post_tool, stop, prompt, or approval`
        );
      }
      const isToolEvent = TOOL_EVENTS.has(event);
      const tools = entry.tools;
      if (tools !== undefined && !isToolEvent) {
        problems.push(`${at}.tools: only for pre_tool and post_tool`);
      } else if (
        tools !== undefined &&
        (!Array.isArray(tools) ||
          tools.length === 0 ||
          tools.some((kind) => !TOOL_KINDS.includes(kind)))
      ) {
        problems.push(
          `${at}.tools: list one or more of ${TOOL_KINDS.join(', ')}`
        );
      }
      const run = entry.run;
      checkArgv(run, `${at}.run`, hookDir, onPath, problems, warnings);
      entries.push({
        event,
        ...(isToolEvent
          ? { tools: /** @type {string[]} */ (tools ?? [...TOOL_KINDS]) }
          : {}),
        run: /** @type {string[]} */ (run),
      });
    }
  }
  if (data.cli !== undefined) {
    checkArgv(data.cli, 'cli', hookDir, onPath, problems, warnings);
    const script =
      Array.isArray(data.cli) && data.cli[0] === 'node'
        ? data.cli[1]
        : undefined;
    if (typeof script === 'string' && !script.startsWith('-')) {
      const problem = checkFolderFile(script, hookDir);
      if (problem) problems.push(`cli: ${problem}`);
    }
  }
  if (problems.length > 0) return { hook: null, problems, warnings };
  return {
    hook: /** @type {HookFile} */ ({ ...data, hooks: entries }),
    problems,
    warnings,
  };
}

/**
 * The plugin events a harness runs: those whose `plugins-*` manifest entry
 * has a placement for it.
 *
 * @param {Harness} harness
 * @param {HookSpec[]} [specs]
 * @returns {Set<string>}
 */
export function wiredEvents(harness, specs = HOOKS) {
  return new Set(
    specs
      .filter(
        (spec) => SPEC_EVENTS[spec.id] && (spec[harness] ?? []).length > 0
      )
      .map((spec) => SPEC_EVENTS[spec.id])
  );
}

/**
 * The harnesses a hook reaches: listed in hook.json, in use, and wiring at
 * least one of its events.
 *
 * @param {HookFile} hook
 * @param {Harness[]} inUse
 * @param {HookSpec[]} [specs]
 * @returns {Harness[]}
 */
export function hookReach(hook, inUse, specs = HOOKS) {
  return /** @type {Harness[]} */ (HARNESSES).filter((harness) => {
    if (!hook.harnesses.includes(harness) || !inUse.includes(harness)) {
      return false;
    }
    const wired = wiredEvents(harness, specs);
    return hook.hooks.some((entry) => wired.has(entry.event));
  });
}

/**
 * Where a hook can never run, for `list`: an event not wired on a harness
 * it lists (and that is in use), and a `read` subscription on Codex.
 *
 * @param {HookFile} hook
 * @param {Harness[]} inUse
 * @param {HookSpec[]} [specs]
 * @returns {string[]}
 */
export function hookNotes(hook, inUse, specs = HOOKS) {
  const harnesses = /** @type {Harness[]} */ (HARNESSES).filter(
    (h) => hook.harnesses.includes(h) && inUse.includes(h)
  );
  const events = [...new Set(hook.hooks.map((entry) => entry.event))];
  /** @type {string[]} */
  const notes = [];
  for (const harness of harnesses) {
    const wired = wiredEvents(harness, specs);
    for (const event of events) {
      if (!wired.has(event))
        notes.push(`${event} is not wired on ${harness} yet`);
    }
  }
  if (harnesses.includes('codex')) {
    const wired = wiredEvents('codex', specs);
    for (const event of events) {
      const reads = hook.hooks.some(
        (entry) => entry.event === event && entry.tools?.includes('read')
      );
      if (reads && wired.has(event)) {
        notes.push(
          `${event} read never runs on codex (Codex reads files through the shell)`
        );
      }
    }
  }
  return notes;
}
