#!/usr/bin/env node
/**
 * The one hook entry for `kyoten plugin` hooks:
 * `node utils/plugins/dispatch.js --event pre_tool|post_tool|stop|prompt|approval --harness <h>`.
 * The manifest's `plugins-*` entries (utils/harness/hooks.js) start it; it
 * reads `.kyoten/plugins.json` and each added hook's hook.json at every event,
 * so an edit applies at once, and runs the matching hooks in parallel, each
 * stopped after 5 seconds and settled at that deadline.
 *
 * A hook gets one JSON object on stdin (`event`, `harness`, `session`, `cwd`,
 * `root`, `tool` on tool events, `raw`). A `pre_tool` hook may answer
 * `{ "decision": "deny", "reason": "…" }`; any deny wins and the reasons are
 * joined. A `prompt` hook may answer `{ "context": "…" }` (at most
 * MAX_CONTEXT characters each); the contexts, joined, are the only text a
 * plugin adds to the model's context. agy runs prompt hooks on a turn's first
 * PreInvocation only. `approval` hooks (Claude Code and Codex `PermissionRequest`)
 * print nothing: exiting 0 leaves the normal permission prompt in place.
 *
 * Fails open: an error prints nothing (agy: `{}`, as the audit hook does).
 * Headless runs and the reviewer/verifier roles run no plugin hook. A hook
 * that fails, times out, or prints something else is logged to
 * `logs/<YYYYMMDD>/plugins.jsonl` (stderr redacted).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { HOOKS } from '../harness/hooks.js';
import {
  agyInjectOutput,
  normalizeHookInput,
  parseHarness,
  toolEvent,
} from '../harness/input.js';
import { quietRun } from '../memory/extract-env.js';
import { runIfMain } from '../module-runner.js';
import { redactSecrets } from '../redact.js';
import { resolveCommand as platformCommand } from '../spawn.js';
import { readIfExists } from '../task/store.js';
import { HOOK_FILE, checkHook, resolveCommand, wiredEvents } from './hooks.js';
import {
  errorMessage as message,
  harnessesInUse,
  itemPath,
  readState,
} from './state.js';

export const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);
export const LOG_FILE = 'plugins.jsonl';
export const HOOK_TIMEOUT_MS = 5000;
const MAX_STDOUT = 64 * 1024;
const STDERR_TAIL = 2000;
// After a hook exits, how long to wait for its pipes: a process it left
// running can hold them open until the deadline.
const EXIT_GRACE_MS = 250;
const TOOL_EVENTS = new Set(['pre_tool', 'post_tool']);
/** The most one prompt hook adds to the model's context, in characters. */
export const MAX_CONTEXT = 4000;

/**
 * @typedef {import('./state.js').Harness} Harness
 * @typedef {import('../harness/hooks.js').HookSpec} HookSpec
 * @typedef {{ stdout: string, stderr: string, status?: number | null, signal?: string | null, timedOut?: boolean, error?: string }} RunResult
 */

/**
 * What the dispatcher prints when no hook denies: nothing, except `{}` for
 * agy (the no-op the audit hook prints there).
 *
 * @param {Harness} harness
 * @returns {string | null}
 */
export function noopOutput(harness) {
  return harness === 'agy' ? '{}' : null;
}

/**
 * Run one hook: write the payload to its stdin, collect its output, and
 * settle at `timeoutMs` whether or not it has exited (it is killed).
 *
 * On Windows a `.cmd`/`.bat` (a pnpm or npx shim, or a script in the hook
 * folder) runs through cmd.exe, as utils/spawn.js does for kyoten's own tools.
 *
 * @param {{ command: string, args: string[], cwd: string, input: string, timeoutMs: number, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, spawnFn: typeof spawn }} options
 * @returns {Promise<RunResult>}
 */
function runHook({
  command,
  args,
  cwd,
  input,
  timeoutMs,
  env,
  platform,
  spawnFn,
}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let grace;
    /** @param {Partial<RunResult>} result */
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ stdout, stderr, ...result });
    };
    /** @type {import('child_process').ChildProcessWithoutNullStreams | undefined} */
    let child;
    const timer = setTimeout(() => {
      child?.kill('SIGKILL');
      settle({ timedOut: true });
    }, timeoutMs);
    try {
      const resolved = platformCommand(command, args, { env, platform });
      child = spawnFn(resolved.bin, resolved.args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        ...resolved.options,
      });
    } catch (error) {
      // Refused at once: an argument cmd.exe cannot take, or a spawn EINVAL.
      settle({ error: message(error) });
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_STDOUT) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    child.on('error', (error) => settle({ error: error.message }));
    child.on('exit', (status, signal) => {
      grace = setTimeout(() => settle({ status, signal }), EXIT_GRACE_MS);
    });
    child.on('close', (status, signal) => settle({ status, signal }));
    // A hook that exits without reading its input must not fail the write.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * The reason in a `pre_tool` hook's answer, or null when it is not a deny.
 *
 * @param {string} stdout
 * @returns {string | null}
 */
function denyReason(stdout) {
  try {
    const answer = JSON.parse(stdout);
    return answer?.decision === 'deny' && typeof answer.reason === 'string'
      ? answer.reason
      : null;
  } catch {
    return null;
  }
}

/**
 * Trim a string to at most `max` UTF-16 code units without splitting a
 * surrogate pair or keeping lone surrogates that strict JSON parsers reject.
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncateContext(text, max) {
  let out = text.slice(0, max);
  if (
    text.length > max &&
    out.charCodeAt(max - 1) >= 0xd800 &&
    out.charCodeAt(max - 1) <= 0xdbff
  ) {
    out = out.slice(0, -1);
  }
  return out.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    '\uFFFD'
  );
}

/**
 * The context in a `prompt` hook's answer, or null when it is not one.
 *
 * @param {string} stdout
 * @returns {string | null}
 */
function promptContext(stdout) {
  try {
    const answer = JSON.parse(stdout);
    return typeof answer?.context === 'string'
      ? truncateContext(answer.context, MAX_CONTEXT)
      : null;
  } catch {
    return null;
  }
}

/**
 * Append problems to `logs/<YYYYMMDD>/plugins.jsonl`; logging never fails
 * the dispatcher.
 *
 * @param {string} rootDir
 * @param {Date} now
 * @param {Record<string, unknown>[]} entries
 */
function writeLog(rootDir, now, entries) {
  if (entries.length === 0) return;
  try {
    const dir = path.join(
      rootDir,
      'logs',
      now.toISOString().slice(0, 10).replace(/-/g, '')
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, LOG_FILE),
      entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''),
      'utf-8'
    );
  } catch {
    // fail open
  }
}

/**
 * Run the added hooks for one event and return what the dispatcher prints
 * (null for nothing).
 *
 * @param {{
 *   event: string,
 *   harness: Harness,
 *   input: unknown,
 *   rootDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   now?: Date,
 *   timeoutMs?: number,
 *   specs?: HookSpec[],
 *   platform?: NodeJS.Platform,
 *   spawnFn?: typeof spawn,
 * }} options
 * @returns {Promise<string | null>}
 */
export async function dispatch({
  event,
  harness,
  input,
  rootDir = ROOT_DIR,
  env = process.env,
  now = new Date(),
  timeoutMs = HOOK_TIMEOUT_MS,
  specs = HOOKS,
  platform = process.platform,
  spawnFn = spawn,
}) {
  const noop = noopOutput(harness);
  const normalized = normalizeHookInput(input, harness);
  if (quietRun(env, normalized.agent_type)) return noop;
  if (!wiredEvents(harness, specs).has(event)) return noop;
  if (
    event === 'prompt' &&
    harness === 'agy' &&
    typeof normalized.invocationNum === 'number' &&
    normalized.invocationNum !== 0
  ) {
    return noop;
  }
  /** @type {Record<string, unknown>[]} */
  const logs = [];
  const base = { at: now.toISOString(), harness, event };
  /** @type {import('./state.js').PluginState} */
  let state;
  try {
    state = readState(rootDir);
  } catch (error) {
    writeLog(rootDir, now, [
      { ...base, problem: 'state', detail: message(error).split('\n')[0] },
    ]);
    return noop;
  }
  if (!harnessesInUse(state).includes(harness)) return noop;

  const tool = TOOL_EVENTS.has(event) ? toolEvent(normalized) : null;
  const payload = JSON.stringify({
    event,
    harness,
    session: normalized.session_id ?? null,
    cwd: normalized.cwd ?? null,
    root: rootDir,
    ...(tool ? { tool } : {}),
    raw: input,
  });

  /** @type {Array<Promise<{ hook: string, result: RunResult }>>} */
  const runs = [];
  for (const name of Object.keys(state.hooks)) {
    /** @type {import('./hooks.js').HookFile | null} */
    let hook = null;
    /** @type {string} */
    let hookDir;
    try {
      hookDir = itemPath(rootDir, 'hook', name);
      const text = readIfExists(itemPath(rootDir, 'hook', name, HOOK_FILE));
      if (text === null)
        throw new Error(`plugins/hooks/${name}/${HOOK_FILE} is missing`);
      const checked = checkHook(text, hookDir, { onPath: () => true });
      if (!checked.hook) throw new Error(checked.problems.join('; '));
      hook = checked.hook;
    } catch (error) {
      logs.push({
        ...base,
        hook: name,
        problem: 'invalid',
        detail: message(error).split('\n')[0],
      });
      continue;
    }
    if (!hook.harnesses.includes(harness)) continue;
    for (const entry of hook.hooks) {
      if (entry.event !== event) continue;
      if (tool && !entry.tools?.includes(tool.kind)) continue;
      const { command, args } = resolveCommand(entry.run, hookDir);
      runs.push(
        runHook({
          command,
          args,
          cwd: hookDir,
          input: payload,
          timeoutMs,
          env,
          platform,
          spawnFn,
        }).then((result) => ({ hook: name, result }))
      );
    }
  }

  /** @type {string[]} */
  const reasons = [];
  /** @type {string[]} */
  const contexts = [];
  for (const { hook, result } of await Promise.all(runs)) {
    const stderr = redactSecrets(result.stderr.trim());
    const problem = result.error
      ? 'spawn'
      : result.timedOut
        ? 'timeout'
        : result.status !== 0
          ? 'exit'
          : null;
    if (problem) {
      logs.push({
        ...base,
        hook,
        problem,
        ...(result.status !== undefined ? { status: result.status } : {}),
        ...(result.signal ? { signal: result.signal } : {}),
        ...(result.error ? { detail: redactSecrets(result.error) } : {}),
        ...(stderr ? { stderr } : {}),
      });
      continue;
    }
    const answer = result.stdout.trim();
    if (answer === '' || (event !== 'pre_tool' && event !== 'prompt')) continue;
    const reason = event === 'pre_tool' ? denyReason(answer) : null;
    const context = event === 'prompt' ? promptContext(answer) : null;
    if (context !== null) {
      if (context.trim()) contexts.push(context);
    } else if (reason === null) {
      logs.push({
        ...base,
        hook,
        problem: 'output',
        ...(stderr ? { stderr } : {}),
      });
    } else {
      reasons.push(`[Plugin ${hook}] ${reason}`);
    }
  }
  writeLog(rootDir, now, logs);
  if (contexts.length > 0) {
    const text = contexts.join('\n');
    if (harness === 'agy') return JSON.stringify(agyInjectOutput(text));
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: text,
      },
    });
  }
  if (reasons.length === 0) return noop;
  const reason = reasons.join('\n');
  if (harness === 'agy') return JSON.stringify({ decision: 'deny', reason });
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

/* c8 ignore start - stdin/stdout wiring; tested through dispatch and a spawned run */
function main() {
  const argv = process.argv.slice(2);
  const harness = parseHarness(argv);
  const at = argv.indexOf('--event');
  const event = at >= 0 ? (argv[at + 1] ?? '') : '';
  /** @param {string | null} output */
  const finish = (output) => {
    if (output === null) process.exit(0);
    process.stdout.write(output, () => process.exit(0));
  };
  let data = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => {
    data += chunk;
  });
  process.stdin.on('error', () => finish(noopOutput(harness)));
  process.stdin.on('end', () => {
    /** @type {unknown} */
    let input;
    try {
      input = JSON.parse(data || '{}');
    } catch {
      finish(noopOutput(harness));
      return;
    }
    dispatch({ event, harness, input }).then(finish, () =>
      finish(noopOutput(harness))
    );
  });
}
/* c8 ignore stop */

runIfMain(import.meta.url, main);
