/**
 * The hook manifest: every hook this workspace runs, once, with where it
 * goes in each harness. One script per behavior; each harness starts it with
 * `--harness <name>` and reads its payload through utils/harness/input.js.
 *
 * - Claude Code: `.claude/settings.json` stays hand-written (Claude is the
 *   first-class harness); `pnpm harness check` compares its hooks with this
 *   manifest and never rewrites it.
 * - Codex: `pnpm harness sync` writes `.codex/hooks.json` from it.
 * - DSH: its Claude hooks bridge reads a Claude-format file that
 *   `pnpm harness sync` writes from it.
 * - Antigravity CLI (`agy`): `pnpm harness sync` writes `.agents/hooks.json`
 *   in Antigravity's named-hook schema.
 *
 * Within an event, the order of entries does not matter (Claude Code runs
 * matching hooks in parallel), so comparisons ignore it. Pure; no I/O.
 */
/** SessionStart sources every harness sends on a (re)started session. */
export const SESSION_SOURCES = 'startup|resume|clear|compact';
/** Antigravity file-edit tool names across model families. */
export const AGY_EDIT_MATCHER =
  'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|notebook_edit';
/** Antigravity tools the guard hook checks (shell, read, edit). */
export const AGY_GUARD_MATCHER = `run_command|read_file|view_file|${AGY_EDIT_MATCHER}`;
const AGY_TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

/**
 * @typedef {import('./input.js').Harness} Harness
 * @typedef {{ event: string, matcher?: string, timeout?: number }} Placement
 * @typedef {{ id: string, script: string, args?: string[], timeout: number } & Partial<Record<Harness, Placement[]>>} HookSpec
 *   script: path from the workspace root; timeout: seconds (a placement may
 *   override it)
 * @typedef {{ event: string, matcher: string | null, command: string, timeout: number | null }} HookEntry
 * @typedef {{ type: 'command', command: string, timeout?: number }} CommandHook
 * @typedef {{ matcher?: string, hooks: CommandHook[] }} HookGroup
 * @typedef {{ description?: string, hooks: Record<string, HookGroup[]> }} HooksConfig
 * @typedef {Record<string, Record<string, CommandHook[] | HookGroup[]>>} AgyHooksConfig
 */

/** Claude Code tools a plugin tool hook sees (shell, edit, read). */
export const PLUGIN_CLAUDE_TOOL_MATCHER =
  'Bash|Edit|Write|MultiEdit|NotebookEdit|Read';
/** DSH tools a plugin tool hook sees: the guard's list. */
export const PLUGIN_DSH_TOOL_MATCHER =
  'bash|pwsh|read|edit|write|apply_patch|str_replace_editor';

/**
 * The fixed entries that run `kyoten plugin` hooks (utils/plugins/dispatch.js),
 * one per plugin event. They go last in HOOKS, so every existing entry keeps
 * its position (Codex keys hook trust by position). agy gets PostToolUse,
 * Stop, and PreInvocation: how it combines a second PreToolUse handler with
 * the guard is unverified.
 *
 * @type {HookSpec[]}
 */
export const PLUGIN_HOOKS = [
  {
    id: 'plugins-pre-tool',
    script: 'utils/plugins/dispatch.js',
    args: ['--event', 'pre_tool'],
    timeout: 10,
    claude: [{ event: 'PreToolUse', matcher: PLUGIN_CLAUDE_TOOL_MATCHER }],
    codex: [{ event: 'PreToolUse', matcher: 'Bash|apply_patch' }],
    dsh: [{ event: 'PreToolUse', matcher: PLUGIN_DSH_TOOL_MATCHER }],
  },
  {
    id: 'plugins-post-tool',
    script: 'utils/plugins/dispatch.js',
    args: ['--event', 'post_tool'],
    timeout: 10,
    claude: [{ event: 'PostToolUse', matcher: PLUGIN_CLAUDE_TOOL_MATCHER }],
    codex: [{ event: 'PostToolUse', matcher: 'Bash|apply_patch' }],
    dsh: [{ event: 'PostToolUse', matcher: PLUGIN_DSH_TOOL_MATCHER }],
    agy: [{ event: 'PostToolUse', matcher: AGY_GUARD_MATCHER }],
  },
  {
    id: 'plugins-stop',
    script: 'utils/plugins/dispatch.js',
    args: ['--event', 'stop'],
    timeout: 10,
    claude: [{ event: 'Stop' }],
    codex: [{ event: 'Stop' }],
    dsh: [{ event: 'Stop' }],
    agy: [{ event: 'Stop' }],
  },
  {
    // agy runs PreInvocation before every model call; the dispatcher answers
    // only a turn's first one (invocationNum 0).
    id: 'plugins-prompt',
    script: 'utils/plugins/dispatch.js',
    args: ['--event', 'prompt'],
    timeout: 10,
    claude: [{ event: 'UserPromptSubmit' }],
    codex: [{ event: 'UserPromptSubmit' }],
    dsh: [{ event: 'UserPromptSubmit' }],
    agy: [{ event: 'PreInvocation' }],
  },
  {
    // Claude Code and Codex ask the user to allow a tool call; the hook exits
    // silently, so the normal permission prompt stays. The DSH hooks bridge
    // and agy have no approval hook event.
    id: 'plugins-approval',
    script: 'utils/plugins/dispatch.js',
    args: ['--event', 'approval'],
    timeout: 10,
    claude: [{ event: 'PermissionRequest' }],
    codex: [{ event: 'PermissionRequest' }],
  },
];

/** @type {HookSpec[]} */
export const HOOKS = [
  {
    id: 'task-brief',
    script: '.claude/hooks/session_start.js',
    timeout: 10,
    claude: [{ event: 'SessionStart', matcher: SESSION_SOURCES }],
    codex: [{ event: 'SessionStart', matcher: SESSION_SOURCES }],
    dsh: [{ event: 'SessionStart', matcher: SESSION_SOURCES }],
    // The combined handler can spend 15 seconds on three Git queries and
    // also needs the former stand-alone memory hook's 5-second budget.
    agy: [{ event: 'SessionStart', timeout: 20 }],
  },
  {
    id: 'memory',
    script: 'utils/memory/hook.js',
    timeout: 5,
    claude: [
      { event: 'SessionStart', matcher: SESSION_SOURCES },
      { event: 'SessionEnd' },
      { event: 'UserPromptSubmit' },
      { event: 'PreToolUse', matcher: 'Bash' },
      { event: 'PostToolUseFailure', matcher: 'Bash' },
    ],
    // Codex reports a failed command as PostToolUse with its exit code.
    codex: [
      { event: 'SessionStart', matcher: SESSION_SOURCES },
      // Codex clamps SessionEnd hooks to 3 s: enough to queue the session.
      { event: 'SessionEnd', timeout: 3 },
      { event: 'UserPromptSubmit' },
      { event: 'PreToolUse', matcher: 'Bash' },
      { event: 'PostToolUse', matcher: 'Bash' },
    ],
    // DSH (bridge): no SessionEnd, so no extraction.
    dsh: [
      { event: 'SessionStart', matcher: SESSION_SOURCES },
      { event: 'UserPromptSubmit' },
      { event: 'PreToolUse', matcher: 'bash|pwsh' },
      { event: 'PostToolUse', matcher: 'bash|pwsh' },
    ],
    // Antigravity: PreInvocation (invocationNum === 0) is per-turn prompt recall;
    // PostInvocation inspects failed run_command steps in the transcript. No
    // PreToolUse (allow reasons are not shown to the model) and no SessionEnd
    // (task-brief runs SessionStart catch-up for idle transcripts).
    agy: [{ event: 'PreInvocation' }, { event: 'PostInvocation' }],
  },
  {
    id: 'guard',
    script: '.claude/hooks/guard.js',
    timeout: 5,
    // Claude Code enforces .claude/settings.json permissions itself. Codex
    // uses .codex/rules/workspace.rules plus the guard for patch paths
    // and the original Windows command before PowerShell wrapping.
    codex: [{ event: 'PreToolUse', matcher: 'Bash|apply_patch' }],
    dsh: [
      {
        event: 'PreToolUse',
        matcher: 'bash|pwsh|read|edit|write|apply_patch|str_replace_editor',
      },
    ],
    agy: [{ event: 'PreToolUse', matcher: AGY_GUARD_MATCHER }],
  },
  {
    id: 'compact-note',
    script: '.claude/hooks/pre_compact.js',
    timeout: 10,
    claude: [{ event: 'PreCompact' }],
    codex: [{ event: 'PreCompact' }],
  },
  {
    id: 'task-loop',
    script: '.claude/hooks/task_loop.js',
    timeout: 300,
    claude: [{ event: 'Stop' }],
    // In Codex it also formats the files edits queued (see format below).
    codex: [{ event: 'Stop' }],
    dsh: [{ event: 'Stop' }],
    agy: [{ event: 'Stop' }],
  },
  {
    id: 'language-guard',
    script: 'utils/memory/language_guard.js',
    timeout: 5,
    // Needs last_assistant_message in the Stop input: Claude Code (also
    // dscc) and Codex send it; the DSH bridge and Antigravity do not.
    claude: [{ event: 'Stop' }],
    codex: [{ event: 'Stop' }],
  },
  {
    id: 'task-loop-reset',
    script: '.claude/hooks/task_loop.js',
    args: ['--reset'],
    timeout: 5,
    claude: [{ event: 'UserPromptSubmit' }],
    codex: [{ event: 'UserPromptSubmit' }],
    dsh: [{ event: 'UserPromptSubmit' }],
    agy: [{ event: 'PreInvocation' }],
  },
  {
    id: 'context-monitor',
    script: '.claude/hooks/context_monitor.js',
    timeout: 5,
    claude: [{ event: 'UserPromptSubmit' }],
    // Codex records the window in its rollout; DSH gives hooks no transcript.
    codex: [{ event: 'UserPromptSubmit' }],
    agy: [{ event: 'PreInvocation' }],
  },
  {
    id: 'audit',
    script: '.claude/hooks/audit_logger.js',
    timeout: 10,
    claude: [{ event: 'PostToolUse', matcher: '*' }],
    // Codex sends only PreToolUse for a shell-run apply_patch.
    codex: [
      { event: 'PreToolUse', matcher: 'Bash|apply_patch' },
      { event: 'PostToolUse', matcher: '*' },
    ],
    dsh: [{ event: 'PostToolUse', matcher: '*' }],
    agy: [{ event: 'PostToolUse', matcher: '*' }],
  },
  {
    id: 'format',
    script: '.claude/hooks/auto_format.js',
    timeout: 30,
    claude: [{ event: 'PostToolUse', matcher: 'Edit|Write' }],
    // DSH: its edit tools report after the edit, as in Claude Code.
    dsh: [
      {
        event: 'PostToolUse',
        matcher: 'edit|write|apply_patch|str_replace_editor',
      },
    ],
    // Codex: queue a patch's files at PreToolUse, format them at the next
    // PostToolUse (any tool); task-loop formats what is left at Stop.
    codex: [
      { event: 'PreToolUse', matcher: 'Bash|apply_patch' },
      { event: 'PostToolUse', matcher: '*' },
    ],
    agy: [{ event: 'PostToolUse', matcher: AGY_EDIT_MATCHER }],
  },
  // Last, so every entry above keeps its position (Codex hook trust).
  ...PLUGIN_HOOKS,
];

/**
 * The shell command that runs a hook in a harness.
 *
 * - Claude Code sets `$CLAUDE_PROJECT_DIR`.
 * - DSH runs hooks with `pwsh -Command` on Windows, where `$NAME` and
 *   `${NAME}` are PowerShell variables, not the env var the bridge sets, so
 *   they expand to empty. The bridge replaces the braced token with its
 *   `projectDir` (set in the patch, utils/harness/cli.js) when it reads the
 *   config, so the shell gets one quoted path; bash also expands the token
 *   from the env var if it is left.
 * - Codex sets no project dir and runs hooks in the session's cwd, so its
 *   commands find the script from the git top level (a worktree's own copy
 *   in a worktree).
 * - Antigravity runs hooks with cwd set to the directory containing
 *   `.agents/hooks.json` (`.agents/`), via `sh -c` on Unix and `cmd /c` on
 *   Windows, so `../<script>` reaches the checkout root portably.
 *
 * @param {Harness} harness
 * @param {Pick<HookSpec, 'script' | 'args'>} spec
 * @returns {string}
 */
export function hookCommand(harness, { script, args = [] }) {
  const program = {
    claude: `node "$CLAUDE_PROJECT_DIR"/${script}`,
    codex: `node "$(git rev-parse --show-toplevel)/${script}"`,
    dsh: `node "\${CLAUDE_PROJECT_DIR}/${script}"`,
    agy: `node ../${script}`,
  }[harness];
  return [program, ...args, '--harness', harness].join(' ');
}

/**
 * Every hook entry a harness should have, in manifest order.
 *
 * @param {Harness} harness
 * @param {HookSpec[]} [specs]
 * @returns {HookEntry[]}
 */
export function hookEntries(harness, specs = HOOKS) {
  return specs.flatMap((spec) =>
    (spec[harness] ?? []).map((placement) => ({
      event: placement.event,
      matcher: placement.matcher ?? null,
      command: hookCommand(harness, spec),
      timeout: placement.timeout ?? spec.timeout,
    }))
  );
}

/**
 * A harness's hooks in the Claude settings format (`hooks.<Event>[].hooks[]`)
 * that Codex's hooks.json and the DSH bridge also read: events in manifest
 * order, and consecutive entries with the same matcher in one group. Null
 * when the harness has no hooks.
 *
 * @param {Harness} harness
 * @param {{ specs?: HookSpec[], description?: string }} [options]
 * @returns {HooksConfig | null}
 */
export function renderHooksConfig(
  harness,
  { specs = HOOKS, description } = {}
) {
  const entries = hookEntries(harness, specs);
  if (entries.length === 0) return null;
  /** @type {Record<string, HookGroup[]>} */
  const hooks = {};
  for (const entry of entries) {
    const groups = (hooks[entry.event] ??= []);
    const last = groups.at(-1);
    // Manifest entries always have a timeout (HookSpec.timeout is required).
    /** @type {CommandHook} */
    const hook = {
      type: 'command',
      command: entry.command,
      timeout: /** @type {number} */ (entry.timeout),
    };
    if (last && (last.matcher ?? null) === entry.matcher) {
      last.hooks.push(hook);
    } else {
      groups.push({
        ...(entry.matcher === null ? {} : { matcher: entry.matcher }),
        hooks: [hook],
      });
    }
  }
  return { ...(description === undefined ? {} : { description }), hooks };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The command hooks in a Claude-format config (`.claude/settings.json`,
 * `.codex/hooks.json`), flattened. Malformed parts and non-command hooks are
 * skipped.
 *
 * @param {unknown} config
 * @returns {HookEntry[]}
 */
export function readHookEntries(config) {
  const hooks = isObject(config)
    ? /** @type {Record<string, unknown>} */ (config).hooks
    : null;
  if (!isObject(hooks)) return [];
  return Object.entries(/** @type {Record<string, unknown>} */ (hooks)).flatMap(
    ([event, groups]) =>
      (Array.isArray(groups) ? groups : []).flatMap((group) =>
        isObject(group) && Array.isArray(group.hooks)
          ? group.hooks
              .filter(
                (/** @type {any} */ hook) =>
                  hook?.type === 'command' && typeof hook.command === 'string'
              )
              .map((/** @type {any} */ hook) => ({
                event,
                matcher:
                  typeof group.matcher === 'string' ? group.matcher : null,
                command: hook.command,
                timeout: typeof hook.timeout === 'number' ? hook.timeout : null,
              }))
          : []
      )
  );
}

/**
 * Render Antigravity's `.agents/hooks.json` format: each manifest spec becomes
 * a top-level named hook (`{ [id]: { Event: ... } }`). Tool events
 * (`PreToolUse`, `PostToolUse`) use `{ matcher, hooks }` groups; lifecycle
 * events (`SessionStart`, `PreInvocation`, `PostInvocation`, `Stop`) use flat
 * arrays of command hooks. Null when no spec targets `agy`.
 *
 * @param {{ specs?: HookSpec[] }} [options]
 * @returns {AgyHooksConfig | null}
 */
export function renderAgyHooksConfig({ specs = HOOKS } = {}) {
  /** @type {AgyHooksConfig} */
  const config = {};
  for (const spec of specs) {
    const placements = spec.agy ?? [];
    if (placements.length === 0) continue;
    /** @type {Record<string, CommandHook[] | HookGroup[]>} */
    const named = {};
    for (const placement of placements) {
      /** @type {CommandHook} */
      const hook = {
        type: 'command',
        command: hookCommand('agy', spec),
        timeout: placement.timeout ?? spec.timeout,
      };
      if (AGY_TOOL_EVENTS.has(placement.event)) {
        const groups = /** @type {HookGroup[]} */ (
          named[placement.event] ??= []
        );
        const matcher = placement.matcher ?? null;
        const last = groups.at(-1);
        if (last && (last.matcher ?? null) === matcher) last.hooks.push(hook);
        else {
          groups.push({
            ...(matcher === null ? {} : { matcher }),
            hooks: [hook],
          });
        }
      } else {
        const list = /** @type {CommandHook[]} */ (
          named[placement.event] ??= []
        );
        list.push(hook);
      }
    }
    config[spec.id] = named;
  }
  return Object.keys(config).length > 0 ? config : null;
}

/**
 * Flatten an Antigravity `.agents/hooks.json` config into `HookEntry[]`.
 * Disabled hooks (`enabled: false`), malformed entries, and non-command hooks
 * are skipped.
 *
 * @param {unknown} config
 * @returns {HookEntry[]}
 */
export function readAgyHookEntries(config) {
  if (!isObject(config)) return [];
  /** @param {any} hook */
  const isCommand = (hook) =>
    isObject(hook) &&
    (hook.type === undefined || hook.type === 'command') &&
    typeof hook.command === 'string';
  return Object.values(/** @type {Record<string, unknown>} */ (config)).flatMap(
    (spec) => {
      if (!isObject(spec) || spec.enabled === false) return [];
      return Object.entries(spec).flatMap(([event, value]) => {
        if (!Array.isArray(value)) return [];
        if (AGY_TOOL_EVENTS.has(event)) {
          return value.flatMap((group) =>
            isObject(group) && Array.isArray(group.hooks)
              ? group.hooks
                  .filter(isCommand)
                  .map((/** @type {any} */ hook) => ({
                    event,
                    matcher:
                      typeof group.matcher === 'string' ? group.matcher : null,
                    command: hook.command,
                    timeout:
                      typeof hook.timeout === 'number' ? hook.timeout : null,
                  }))
              : []
          );
        }
        return value.filter(isCommand).map((/** @type {any} */ hook) => ({
          event,
          matcher: null,
          command: hook.command,
          timeout: typeof hook.timeout === 'number' ? hook.timeout : null,
        }));
      });
    }
  );
}

/** @param {HookEntry} entry */
const entryKey = (entry) =>
  JSON.stringify([entry.event, entry.matcher, entry.command, entry.timeout]);

/**
 * Entries `expected` has that `actual` lacks, and the reverse; order does not
 * matter, duplicates count.
 *
 * @param {HookEntry[]} expected
 * @param {HookEntry[]} actual
 * @returns {{ missing: HookEntry[], extra: HookEntry[] }}
 */
export function diffEntries(expected, actual) {
  const extra = [...actual];
  const missing = expected.filter((entry) => {
    const index = extra.findIndex((e) => entryKey(e) === entryKey(entry));
    if (index === -1) return true;
    extra.splice(index, 1);
    return false;
  });
  return { missing, extra };
}
