#!/usr/bin/env node
/**
 * SessionStart hook: inject the task resume brief.
 *
 * Fires on startup, resume, /clear, and after compaction. When a task is
 * active it adds `pnpm task status` output as context, so a fresh session
 * knows the goal and the next step without being told. With no active task it
 * lists open tasks to pick from. Either way it adds one `Tools:` line from the
 * machine's tool registry (`pnpm tools`), so the session knows which other
 * agents and CLIs it can call. When kyoten started the session from inside
 * another git repository (`KYOTEN_CALLER_DIR`), one more line says how to
 * work on it from this workspace.
 *
 * Fails open: any error means no output and exit 0.
 */
import fs from 'fs';
import path from 'path';
import {
  agyInjectOutput,
  normalizeHookInput,
  parseHarness,
} from '#utils/harness/input.js';
import { samePath } from '#utils/kyoten/home.js';
import { handleHook as handleMemoryHook } from '#utils/memory/hook.js';
import { findGitDirs } from '#utils/memory/repo.js';
import { runIfMain } from '#utils/module-runner.js';
import { sessionBrief } from '#utils/task/cli.js';
import { defaultDeps } from '#utils/task/deps.js';
import {
  pruneSessions,
  readActive,
  readSession,
  touchSession,
  writeSession,
} from '#utils/task/store.js';
import { toolsLine } from '#utils/tools/format.js';
import { readRegistry } from '#utils/tools/registry.js';
import { ROOT_DIR } from '#utils/workspace-config.js';

/**
 * @typedef {{ source?: string, session_id?: string, conversationId?: string, hookEventName?: string, transcriptPath?: string, cwd?: string }} HookInput
 * @typedef {{ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: string } }} StandardHookOutput
 * @typedef {StandardHookOutput | import('#utils/harness/input.js').AgyInjectOutput} HookOutput
 */

/**
 * @template {import('#utils/harness/input.js').Harness} [H='claude']
 * @param {HookInput | undefined} input
 * @param {{ rootDir?: string, harness?: H, brief?: typeof sessionBrief, tools?: (rootDir: string) => string | null, caller?: (rootDir: string) => string | null }} [options]
 *   brief gets the deps and the session id
 * @returns {(H extends 'agy' ? import('#utils/harness/input.js').AgyInjectOutput : StandardHookOutput) | null}
 */
export function processHookInput(
  input,
  {
    rootDir = ROOT_DIR,
    harness = /** @type {H} */ ('claude'),
    brief = sessionBrief,
    tools = registryLine,
    caller = callerLine,
  } = {}
) {
  const normalized = normalizeHookInput(input, harness);
  const session = normalized.session_id ?? null;
  let text;
  try {
    bindNewSession(rootDir, session);
    text = brief(defaultDeps({ rootDir }), session);
  } catch (error) {
    text = `[Task] Could not read the active task — ${error}`;
  }
  const toolText = tools(rootDir);
  const callerText = caller(rootDir);
  const workspaceText = workspaceLine(rootDir, harness, normalized.cwd);
  const rolesText = agyRolesLine(rootDir, harness);

  const source = normalized.source ?? 'startup';
  const parts = [];
  if (text) {
    parts.push(
      text,
      text.startsWith('[Task] No active task')
        ? `(Injected on session ${source}. If the user asks to resume work, switch to the matching task first.)`
        : `(Task brief injected on session ${source}. If the user's request is about this task, continue from "Next step"; its verify loop and notes apply to this session once a pnpm task command changes the task. Refresh with: pnpm task status.)`
    );
  }
  if (toolText) parts.push(toolText);
  if (callerText) parts.push(callerText);
  if (workspaceText) parts.push(workspaceText);
  if (rolesText) parts.push(rolesText);
  if (harness === 'agy') {
    /** @type {import('#utils/harness/input.js').AgyInjectOutput['injectSteps']} */
    const injectSteps = parts.length
      ? agyInjectOutput(parts.join('\n')).injectSteps
      : [];
    try {
      // The configured command already identifies this event. Include both
      // startup contexts in its response, including when stdin omits the name.
      const memory = handleMemoryHook(
        { ...normalized, hook_event_name: 'SessionStart' },
        { harness: 'agy', rootDir }
      );
      if (memory) injectSteps.push(...memory.injectSteps);
    } catch {
      // The task brief is still useful if a memory file is unreadable.
    }
    return /** @type {any} */ (injectSteps.length ? { injectSteps } : null);
  }
  if (!parts.length) return null;
  return /** @type {any} */ ({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: parts.join('\n'),
    },
  });
}

/**
 * Give a new session a dormant binding to the workspace default task (or to
 * no task), so later changes to `tasks/.active` by other sessions do not move
 * it, and its hooks stay off until it works on a task. A resumed or compacted
 * session keeps its binding. Stale bindings are pruned here.
 *
 * @param {string} rootDir
 * @param {string | null} session
 */
export function bindNewSession(rootDir, session) {
  if (!session) return;
  // Touch before pruning: a resumed session is in use, however long it slept.
  touchSession(rootDir, session);
  pruneSessions(rootDir);
  if (readSession(rootDir, session)) return;
  writeSession(rootDir, session, {
    task: readActive(rootDir),
    engaged: false,
  });
}

/**
 * The registry's one-line summary; null when it cannot be read (fail open).
 *
 * @param {string} rootDir
 * @returns {string | null}
 */
export function registryLine(rootDir) {
  try {
    return toolsLine(readRegistry(rootDir));
  } catch {
    return null;
  }
}

/**
 * The kyoten hint: kyoten starts every agent in the workspace and passes the
 * directory it was started from as KYOTEN_CALLER_DIR. When that directory is
 * in another git repository, the session should know how to work on it.
 * Null otherwise, or on any error (fail open). Only reads the filesystem.
 *
 * @param {string} rootDir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function callerLine(rootDir, env = process.env) {
  const dir = env.KYOTEN_CALLER_DIR;
  if (!dir) return null;
  try {
    const repo = findGitDirs(dir)?.top;
    if (!repo || samePath(repo, rootDir)) return null;
    const task = `pnpm task new <name> --goal "…" --repo "${repo}" (or pnpm task set --repo for the current task)`;
    const added = env.KYOTEN_ADD_DIR;
    if (added && samePath(added, repo)) {
      return `[kyoten] Started from ${repo}, a git repository outside this workspace. kyoten added it to this session (--add-dir), so its files are readable and writable here. For multi-step work on it, still use a task: ${task}.`;
    }
    return `[kyoten] Started from ${repo}, a git repository outside this workspace. If the user's request is about it, work on it through a task: ${task}.`;
  } catch {
    return null;
  }
}

/**
 * DSH's Web UI runs a session in whichever workspace the user chose, while
 * the hooks (from the workspace patch) act on this workspace. Null unless a
 * DSH session's cwd is another folder.
 *
 * @param {string} rootDir
 * @param {import('#utils/harness/input.js').Harness} harness
 * @param {unknown} cwd  the hook input's cwd
 * @returns {string | null}
 */
export function workspaceLine(rootDir, harness, cwd) {
  if (harness !== 'dsh' || typeof cwd !== 'string' || !cwd) return null;
  if (samePath(cwd, rootDir)) return null;
  return `[Workspace] This DSH session's workspace is ${cwd}, not ${rootDir}: the hooks, tasks, and memory act on ${rootDir}, while AGENTS.md and skills come from ${cwd}. Tell the user before acting: to use this workspace's rules, choose ${rootDir} in the DSH Web UI (Choose workspace).`;
}

/**
 * Antigravity CLI guidance for running workspace roles through built-in
 * subagents (`research` / `self`) instead of custom agents (`.agents/agents/*`
 * or `define_subagent`, which incur ~4x quota since agy 1.5.17).
 *
 * @param {string} rootDir
 * @param {import('#utils/harness/input.js').Harness} harness
 * @returns {string | null}
 */
export function agyRolesLine(rootDir, harness) {
  if (harness !== 'agy') return null;
  if (!fs.existsSync(path.join(rootDir, '.claude', 'agents'))) return null;
  return '[Roles] In agy, never use custom agents (.agents/agents/* or define_subagent: 4x quota). Run roles (planner, reviewer, verifier, security-reviewer, test-runner, trilingual-translator) via invoke_subagent with TypeName "research" (security-reviewer, test-runner) or "self" (reviewer, verifier, planner, trilingual-translator) and pointer prompt: "Act as the <role> role: read and follow .claude/agents/<role>.md (ignore its frontmatter and SessionStart persona/memory). Tool limits: <limits>. Input: <path>."';
}

/* c8 ignore start - stdin/stdout wiring; logic is tested through processHookInput */
function main() {
  const harness = parseHarness(process.argv.slice(2));
  let data = '';
  process.stdin.setEncoding('utf-8');
  process.stdin.on('data', (chunk) => {
    data += chunk;
  });
  const failOpen = () => {
    if (harness === 'agy') {
      process.stdout.write('{}', () => process.exit(0));
      return;
    }
    process.exit(0);
  };
  process.stdin.on('end', () => {
    try {
      const output = processHookInput(data.trim() ? JSON.parse(data) : {}, {
        harness,
      });
      if (output || harness === 'agy') {
        process.stdout.write(JSON.stringify(output ?? {}), () =>
          process.exit(0)
        );
        return;
      }
    } catch {
      failOpen();
      return;
    }
    process.exit(0);
  });
  process.stdin.on('error', failOpen);
}
/* c8 ignore stop */

runIfMain(import.meta.url, main);
