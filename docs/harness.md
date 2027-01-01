# The workspace harness

How this workspace makes coding agents (Claude Code, Codex, the DeepSeek harness, Antigravity CLI)
work the same way: start from the same rules, resume where the last session stopped, keep checking
their own work, and get an independent review before a coding task is closed.

The rules agents follow are in `AGENTS.md`. This document explains how the pieces fit together.
For command syntax and options, see the [CLI reference](cli.md).

## Design goals

- **One source of truth for every harness.** Rules live in `AGENTS.md`, task state in
  `tasks/<task>/state.json`, and both are reached through plain `pnpm` commands, so a weaker model
  in any harness can follow the same procedure. Hooks add convenience on top (in Claude Code, Codex,
  DSH, and Antigravity CLI: see "Four harnesses"); they are never the only way to do something.
- **Machines decide "done", not the agent's opinion.** Verify commands, lint, types, and a
  recorded review gate the work.
- **Independent review.** The agent that wrote the code never reviews it. A fresh agent reviews,
  another fresh agent tries to refute each finding, and only confirmed serious findings are fixed.
- **Bounded loops.** Every loop has an iteration cap, a no-progress rule, and a wall-clock cap.
  Reminders fire once, so nothing blocks forever.

## The big picture

```text
                    AGENTS.md (rules)  ·  .agents/skills/ (skills)  ·  .claude/agents/ (roles)
                                              │
         ┌────────────────────────────────────┼────────────────────────────────────┐
         ▼                                    ▼                                    ▼
   Claude Code session                 Codex / DSH session                Unattended runs
   hooks: SessionStart brief,          the same hooks, from               pnpm loop  (one worktree)
   Stop = inner loop + review          utils/harness/hooks.js             pnpm swarm (worktree per step)
   reminders, PreCompact note          (DSH: partly tested)               pnpm agent ask (one turn)
         │                                    │                                    │
         └────────────────────────────────────┼────────────────────────────────────┘
                                              ▼
                              pnpm task  (utils/task/ CLI)
                 tasks/<task>-<yymmdd>/ : plan.md · state.json · NOTES.md · reviews/
                                              │
                                              ▼
                 gates: pnpm task check · verify commands · review rounds · pnpm check
```

## Four harnesses

Claude Code is the first-class harness: `.claude/settings.json` is hand-written, and nothing there
is made slower or worse for the others. Codex, DSH, and Antigravity CLI (`agy`) run the same hook
scripts, started with `--harness codex|dsh|agy` and reading their payload through
`utils/harness/input.js`. The generated files are `.codex/hooks.json`,
`.codex/rules/workspace.rules`, `.codex/agents/*.toml`, `.dsh/hooks.json`,
`.dsh/workspace.patch.yml`, `.agents/hooks.json`, and `.agents/agents/*.md`.

**Verification status:**

- **Codex (tested live, 0.155):** task brief, Stop verify, patch formatting, audit entries, `rm`
  refused by rules, and `.env` patch refused by guard passed 7 of 7.
- **Antigravity CLI (tested live, `agy` 1.5.14 on Windows):** all 6 hook events (`SessionStart`,
  `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), guard deny/allow,
  subagent discovery (`.agents/agents/*.md`), `stream-json` headless read/write/isolated calls, and
  transcript parsing verified live.
- **DSH (partly tested, `dsh web` 0.2.2-rc.3 on Windows):** read `AGENTS.md` (and the former
  `AGENTS.local.md`),
  saw skills, ran `pnpm task`, and ran SessionStart, UserPromptSubmit, PreToolUse/PostToolUse
  (guard, audit, memory triggers), and Stop (exit 0). `auto_format` has not run in DSH yet.

### Behavior matrix

✅ same behavior · 🟡 close equivalent · ❌ gap

| Behavior                       | Claude Code                     | Codex                                                                           | DSH (partly tested)                                                             | Antigravity CLI (`agy`)                                                                                   |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `AGENTS.md` rules              | ✅ through `@AGENTS.md`         | ✅ native (under 32 KiB)                                                        | ✅ native                                                                       | ✅ native (24,000-byte per-file cap; tested in CI)                                                        |
| Memory core block              | ✅ SessionStart hook            | ✅ SessionStart hook                                                            | ✅ SessionStart hook                                                            | ✅ SessionStart hook (`injectSteps`)                                                                      |
| Memory recall                  | ✅                              | ✅ a failed command is a PostToolUse with a non-zero exit                       | 🟡 prompt and triggers; failures only if the output shows an exit code          | 🟡 prompt (`PreInvocation` turn 0) & failures (`PostInvocation` transcript); no PreToolUse trigger inject |
| Memory extraction              | ✅ SessionEnd                   | ✅ SessionEnd (3 s cap, queues only) and `condenseCodex` on the rollout         | ❌ no SessionEnd                                                                | 🟡 no SessionEnd; `SessionStart` catch-up queues idle transcripts (`condenseAgy`) + `pnpm memory extract` |
| Task brief at session start    | ✅ SessionStart                 | ✅ SessionStart                                                                 | ✅ SessionStart                                                                 | ✅ SessionStart (`injectSteps`)                                                                           |
| `pnpm task` knows the session  | ✅ `CLAUDE_CODE_SESSION_ID`     | ✅ `CODEX_THREAD_ID`                                                            | ✅ `DSH_SESSION_ID` (equal to the hook's `session_id`: unverified)              | ✅ `ANTIGRAVITY_CONVERSATION_ID`                                                                          |
| Inner loop, review reminders   | ✅ Stop, `--reset` on a prompt  | ✅ same                                                                         | ✅ same; ignores DSH's "Background subagent … finished" notice                  | ✅ Stop (`decision: "continue"`), `--reset` on `PreInvocation` (`invocationNum === 0`)                    |
| Wait for a reviewer            | ✅ `background_tasks`           | 🟡 by instruction: `wait_agent` before the turn ends                            | 🟡 a subagent always runs in the background; wait for its notice by instruction | ✅ `Stop` checks `fullyIdle === false` while background subagents run                                     |
| Reviewer and verifier roles    | ✅ `.claude/agents/*.md`        | ✅ generated `.codex/agents/*.toml`                                             | 🟡 the prompt says to follow `.claude/agents/<role>.md`                         | ✅ generated `.agents/agents/*.md` (`invoke_subagent`)                                                    |
| Compaction checkpoint in NOTES | ✅ PreCompact                   | ✅ PreCompact                                                                   | ❌ no event; AGENTS.md says to note before you stop                             | ❌ no PreCompact event; AGENTS.md says to note before you stop                                            |
| Context-usage warnings         | ✅ transcript usage             | ✅ rollout `token_count`, with the real window size                             | ❌ hooks get no transcript                                                      | ✅ `PLANNER_RESPONSE` tokens in `transcript_full.jsonl` (`PreInvocation` turn 0)                          |
| Format after edits             | ✅ PostToolUse `Edit\|Write`    | 🟡 queued at PreToolUse of `apply_patch`, formatted at the next tool or at Stop | ✅ PostToolUse on its edit tools                                                | ✅ PostToolUse on its edit tools                                                                          |
| Audit log of tool calls        | ✅                              | ✅ edits are logged from PreToolUse                                             | ✅                                                                              | ✅ PostToolUse (`*`)                                                                                      |
| Command guardrails             | ✅ `permissions.deny` and `ask` | ✅ generated rules (`forbidden`, `prompt`)                                      | 🟡 `guard.js` on `bash\|pwsh` (deny, or ask)                                    | 🟡 `guard.js` on `run_command` (deny, or ask)                                                             |
| Secret files                   | ✅ `Read` and `Edit` deny       | 🟡 `guard.js` refuses patches to them; reads by instruction                     | 🟡 `guard.js` on `read`, `edit`, `write`                                        | 🟡 `guard.js` on `read_file`/`view_file` and edit tools                                                   |
| Skills                         | ✅ `.claude/skills` links       | ✅ native `.agents/skills`                                                      | ✅ native `.agents/skills`                                                      | ✅ native `.agents/skills`                                                                                |
| Path-scoped rules              | ✅ `.claude/rules`              | 🟡 AGENTS.md §7 says to read them                                               | 🟡 same                                                                         | 🟡 same (CLI loads `AGENTS.md`/`GEMINI.md` only)                                                          |
| Workflows                      | ✅ `.claude/workflows`          | 🟡 `pnpm swarm`, `pnpm loop --review`                                           | 🟡 same                                                                         | 🟡 same (plus native `run_workflow` / `pnpm swarm` / `pnpm loop --review`)                                |
| Headless runs                  | ✅                              | ✅                                                                              | ✅ the adapter adds `--patch`                                                   | ✅ `stream-json` I/O with `--settings` permissions                                                        |

Notes:

- **Codex formatting.** Codex sends only PreToolUse for a shell-run `apply_patch`. That hook queues
  the patch's files (`utils/harness/format.js`, in `tasks/.sessions/`). The next PostToolUse
  formats them, and the Stop hook formats what is left before it verifies, so the pre-commit hook
  does not reject the files. Paths outside the workspace are skipped.
- **Guardrails.** Claude Code enforces `.claude/settings.json` `permissions` itself, so the guard is
  not wired there. Codex gets shell rules from `.codex/rules/workspace.rules` and path checks on
  patches from `.claude/hooks/guard.js`. DSH and Antigravity have no project-level command rules
  file, so `guard.js` also covers their shell commands and protected reads/edits. For Antigravity,
  `guard.js` must always emit an explicit `{"decision":"allow"}` when allowing a call (an empty
  `{}` causes Antigravity to deny it). Like Claude's rules, this is a guardrail, not a sandbox.
- **Windows PowerShell in Codex.** When Codex cannot split a script such as
  `git diff -- README.md`, it can check its own absolute PowerShell executable path. The
  [execpolicy host declarations](https://github.com/openai/codex/blob/main/codex-rs/execpolicy/README.md)
  in the generated rules turn off basename fallback for `pwsh.exe` and `powershell.exe`.
  This also affects other basename rules for these executables. Direct names, with and
  without the suffix, and their RTK forms still have forbidden prefixes. There is no blanket
  allow. The original script reaches PowerShell unchanged.
- **Trust the Windows guard.** In a trusted project, review the `PreToolUse` hook in
  `/hooks` and start a new session after rule changes. The guard inspects the submitted
  command before wrapping, including explicit absolute paths and commands in pipelines
  and script blocks. It leaves simple approval requests to native prompts. An embedded
  or ambiguous approval request is refused with instructions to submit it separately.
  If the hook is disabled or does not run, its checks on absolute paths and compound
  commands are unavailable. One static location change checks reads against both the
  initial and requested directories. Use absolute paths or separate reads after a
  dynamic or repeated location change. A running guard denies Windows shell requests if it cannot
  read the workspace settings. Keep sandbox and approval controls enabled.
- **Antigravity hook timing & payloads.** Antigravity sends camelCase fields (`conversationId`,
  `transcriptPath`, `hookEventName`, `lastUserInput`, `toolCall: { name, args }`) and runs hooks
  with cwd `.agents/`, so generated commands use `node ../<script> --harness agy`.
  The configured `SessionStart` handler uses its registered event name and returns the task brief
  and memory context in a single `injectSteps` response (without `systemMessage.metadata`, because
  `agy` 1.5.14 panics when a `systemMessage` carries a non-empty `metadata` map). `Stop` accepts
  the CLI's `NO_TOOL_CALL` and the public documentation's `model_stop` as normal completion. The
  task loop limits retries across continuations.
  `PreInvocation` resets `invocationNum` to `0` at the start of every user turn, so prompt-scoped
  hooks (`context_monitor`, `task_loop --reset`, memory prompt recall) act only on `invocationNum === 0`.
  The context monitor warns once per crossing of 20%, 40%, and 60% for each session, and
  re-arms a threshold when usage drops below it. Warning state lives under
  `tasks/.sessions/.context/` and uses the session retention period. At 40%, Antigravity's warning
  advises finishing the current unit or saving progress before compacting or clearing. Waiting on
  a heavy subagent can evict a warm prefix cache. Memory recall still uses `PreInvocation`.
  Antigravity does not pass a subagent's role name in hook payloads, so clean-context enforcement
  for `reviewer`/`verifier` subagents relies on the role prompts (headless `pnpm loop --review`
  runs them in isolated read-only mode).
- **Subagent ids.** In Codex, `CODEX_THREAD_ID` of a subagent is its own thread, while hooks see
  the root's id, so a subagent's `pnpm task` command acts on the default task unless it passes
  `--task`.

### Starting an agent: kyoten

`kyoten [claude|codex|dsh|dscc|agy]` (`pnpm kyoten …` in a clone, `npx kyoten …` without one)
starts the agent with the workspace root as its working directory and adds what each harness
needs: dsh gets its profile and `--patch .dsh/workspace.patch.yml`, `dscc` runs Claude Code on the
DeepSeek API from a profile kept outside the workspace, and claude, dscc, codex, and agy get
`--add-dir=<repo>` when kyoten was started inside another git repository. It sets
`KYOTEN_AGENT`, `KYOTEN_HOME`, and `KYOTEN_CALLER_DIR` (and `KYOTEN_ADD_DIR`) for the hooks, and
never adds permission flags. `kyoten run <script>` runs a workspace script from any folder. Without a
clone it creates a workspace from the snapshot of one commit shipped in the npm package
(`~/.kyoten`, a git repository that `kyoten update` merges new snapshots into). Details:
`docs/kyoten.md`.

### Setup per harness

| Harness         | Once                                                                                                                                                                                     | After a change                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Claude Code     | `pnpm workspace:setup`                                                                                                                                                                   | nothing                                                                                       |
| Codex           | open `codex` in this folder and trust the project (without it Codex ignores `.codex/`), then run `/hooks` to trust the hooks                                                             | run `/hooks` again when `pnpm harness sync` changed a hook; rules apply from the next session |
| DSH             | install the bridge in each profile you start (below), then always start at the workspace root with `dsh <profile> --patch .dsh/workspace.patch.yml`: DSH has no project config           | nothing; `pnpm loop`, `pnpm swarm`, and `pnpm agent ask` pass `--patch` themselves            |
| Antigravity CLI | open `agy` in this folder and trust the workspace (recorded in `~/.gemini/antigravity-cli/settings.json`); `.agents/hooks.json`, `.agents/agents/`, `.agents/skills/` load automatically | nothing (run `pnpm harness sync` after changing hooks or roles)                               |

`pnpm workspace:setup` runs `pnpm harness sync`. When Codex is installed it prints a
`harness-codex` line (a warning if the checkout is not trusted). When DSH is installed it prints a
`harness-dsh` line with the launch and install commands (it cannot check the bridge plugin yet).
When Antigravity CLI (`agy`) is installed it prints a `harness-agy` line checking
`trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`.

**DSH bridge install.** `dsh plugin` installs into one profile (`$DSH_HOME/profiles/<name>`):
`headless` for `pnpm agent ask`, `pnpm loop`, and `pnpm swarm`, `web` for `dsh web`, `tui` for
the terminal UI. Install the bridge and the two peers it imports, at the version `dsh --version`
prints (tested: 0.2.2-rc.3), into each profile you start:

```bash
dsh plugin --profile web add @deepseek-ai/dsh-hooks-claude-code@0.2.2-rc.3 \
  @deepseek-ai/dsh-hook-protocol@0.2.2-rc.3 @deepseek-ai/dsh-llm@0.2.2-rc.3
```

Do not install it unpinned: its `latest` tag (0.0.1-rc.5) lags behind the runtime, and DSH refuses
it. After a DSH upgrade, install the matching set again.

**DSH hook commands.** `.dsh/hooks.json` runs `node "${CLAUDE_PROJECT_DIR}/<script>"`, not Claude
Code's `node "$CLAUDE_PROJECT_DIR"/<script>`. On Windows DSH runs hooks with `pwsh -Command`, where
`$CLAUDE_PROJECT_DIR` and `${CLAUDE_PROJECT_DIR}` are PowerShell variables, not the env var the
bridge sets, so they expand to empty and Node looks for `C:\utils\…`. The patch sets the bridge's
`projectDir` to `!!js process.cwd()` (the launch dir, which `configPath` is relative to as well),
and the bridge replaces the braced token with it when it reads the config, so every shell gets one
quoted path. Both an absolute `projectDir` and the `!!js process.cwd()` form ran on Windows with
`dsh web` 0.2.2-rc.3; with the latter, the SessionStart brief was injected and every hook in the
test exited 0.

DSH hooks fail open: a hook that cannot start, or a config the bridge cannot read, only logs a
warning, so a broken command turns the guard off without a sign. The path is part of each command,
so `pnpm agent ask`, `pnpm loop`, and `pnpm swarm` refuse to start DSH from a directory whose path
has `$`, a backtick, or `"` (or `\` on macOS and Linux), and `pnpm workspace:setup` warns about
it. Pass `--patch` only for a checkout you trust: its `!!js` runs inside DSH at boot, like the hook
commands it loads.

### Changing a hook, a permission, or a role

1. **Hook.** Edit `.claude/settings.json` and the manifest `utils/harness/hooks.js` together (the
   manifest lists each hook with its event and matcher per harness), then run `pnpm harness sync`.
   Commit the generated `.codex/`, `.dsh/`, and `.agents/` files.
2. **Permission.** Edit `permissions` in `.claude/settings.json`, then `pnpm harness sync`. It
   regenerates `.codex/rules/workspace.rules`; `guard.js` reads the same file for DSH, Antigravity,
   and Codex patches.
3. **Role.** Edit `.claude/agents/<role>.md`, then `pnpm harness sync`. It regenerates
   `.codex/agents/<role>.toml` and `.agents/agents/<role>.md` and applies the selected level to the
   five roles below. For other roles, Haiku, Sonnet, and Opus map to Codex reasoning efforts low,
   medium, and high, and to Antigravity tiers flash, flash, and pro.
   The Antigravity file targets `agy` CLI and maps the role's Claude tools to the verified CLI names
   (`Read` → `read_file`, `Edit` → `edit_file`, `Write` → `write_file`, `Bash` → `run_command`;
   `Grep` and `Glob` are covered by `run_command`), because an omitted `tools:` defaults to `[]`
   there and an unmapped name can hang the subagent (note: Antigravity App/IDE uses different tool
   names such as `view_file`/`replace_file_content`, so these generated files are for `agy` CLI).
   `mainAgent: false` keeps roles out of `/agents`'s primary-agent switcher while exposing them to
   `invoke_subagent`. Check a changed mapping in an interactive `agy` session before merging.

`pnpm harness check` fails on a stale role or generated file, and when the `hooks` in
`.claude/settings.json` differ from the manifest. It never rewrites `.claude/settings.json`.
`pnpm workspace:check` runs it, so drift is caught.

Those steps change kyoten itself (tracked files, merged on update). For your own hooks and
subagents use `pnpm plugin` instead ([plugins](plugins.md)): it keeps them in git-ignored
`plugins/`, and the `plugins-*` manifest entries, last in every event, run them through one
dispatcher (`utils/plugins/dispatch.js`). `roleFiles` skips the `plugin--*` agent files it writes,
so `pnpm harness sync` and `check` leave them alone.

### Native subagent level

The level applies to `planner`, `reviewer`, `verifier`, `security-reviewer`, and
`trilingual-translator` when launched as native subagents.

| Level     | Claude Code              | Codex                       | Antigravity CLI |
| --------- | ------------------------ | --------------------------- | --------------- |
| `default` | Sonnet                   | Parent model, medium effort | Parent model    |
| `high`    | Parent model (`inherit`) | Parent model and effort     | Parent model    |

Use `pnpm harness level` to read the selected level, `pnpm harness level high` to opt into
inheritance, and `pnpm harness level default` to restore the shipped defaults. Start a new harness
session after switching. The setting lives in the checkout's Git-ignored `.kyoten/harness/level`
file. `high` modifies the tracked Claude and Codex role definitions locally. Switch back to
`default` before a commit that stages role files or a clone's `git pull`; `kyoten update` now handles
`high` by itself (it sets the role files aside, updates, and applies the level again). `pnpm harness sync`
reapplies the saved level after pulling changes or editing a role prompt. Use a single-line
`model` field in the managed Claude roles.

Antigravity's Markdown `model` field accepts tiers. The five roles use `inherit` at both levels
so you can select Gemini 4 Hydrogen with `/model` in the parent session, or launch it with
`agy --model gemini-4-hydrogen-medium`. Antigravity supplies Hydrogen by default on some plans.
[Subagent model tiers](https://antigravity.google/docs/subagents#frontmatter-configuration-yaml) ·
[Model availability](https://antigravity.google/docs/models)

The `test-runner` uses Haiku, low effort, and the Flash tier. Headless `pnpm task review run`
and `pnpm loop --review` use their own reviewer and triage model settings.

### What stays Claude-only

| Feature                                                    | Why                                                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Workflows (`.claude/workflows`)                            | They need Claude's workflow runtime; `pnpm swarm` and `pnpm loop --review` do the same unattended            |
| Path-scoped rules (`.claude/rules`)                        | Only Claude loads them by path; the others get an instruction in AGENTS.md                                   |
| Named `background_tasks` waiting                           | Claude's Stop lists running subagents by role; Antigravity checks `fullyIdle`; Codex/DSH wait by instruction |
| Permission kinds other than Bash, Read, and Edit           | Web fetch domains and MCP tools have no equivalent in the Codex rules or the guard                           |
| PreCompact (DSH, Antigravity); transcript/SessionEnd (DSH) | Neither DSH nor Antigravity has PreCompact; DSH has no transcript or SessionEnd (Antigravity uses catch-up)  |

### Known limits of the guardrails

The Codex rules and the guard hook are guardrails, like Claude Code's own permissions: they stop
mistakes and obvious misuse, not a determined agent. The security audit of this setup accepted
these limits:

- **The rules can be edited by the agent they bind.** The guard reads `.claude/settings.json` on
  every call, and `pnpm harness sync` writes the Codex rules from it, so an agent that edits
  that file (or `.codex/`, `.dsh/`) loosens its own later calls. Claude Code has the same
  exposure: its agents can edit `settings.json` too. Review changes to these files like code.
- **Codex finds the hook scripts from the git top level of the session's folder**
  (`$(git rev-parse --show-toplevel)`). Start Codex in this workspace (any subfolder works).
  Started inside another repository, Codex loads that repository's `.codex/` instead, so these
  hooks do not run there at all.
- **Session ids are not a security boundary.** `TASK_SESSION` names any session, and
  `CODEX_THREAD_ID` and `DSH_SESSION_ID` win over Claude Code's id: a `claude` started by hand
  from a Codex or DSH shell acts as that session in `pnpm task`. `pnpm loop`, `swarm`, and
  `agent ask` strip these ids from the agents they start.
- **Shell read checks are limited.** The Windows Codex guard checks static path arguments to
  `Get-Content`, `Select-String` and common aliases against the read rules, before and after
  symlink resolution. This includes literal members of mixed arrays and simple paths
  returned by nested `Get-Item` and `Join-Path` expressions. The guard does not evaluate
  code, expand variables or resolve arbitrary aliases. Other programs and harnesses may
  have no shell read checks. AGENTS.md §1 applies in every case.
- **Command wrappers are matched only when known.** An agent set up for
  [rtk](https://github.com/rtk-ai/rtk) runs every command as `rtk <cmd>` or `rtk proxy <cmd>`
  (`apply_patch` too). The command guard (DSH) skips `rtk`, its flags, and a pass-through
  subcommand (`proxy`, `bypass`, `err`, `test`, `summary`), and opens `rtk run …`. The generated
  Codex rules cover `rtk [flag] [pass-through] <cmd>` with at most one flag, and ask before every
  `rtk run` (a prefix rule cannot see inside it). Another wrapper of this kind needs the same
  treatment.
- **Any shell command that names `apply_patch` and holds a patch counts as an edit**, whatever
  wraps it (`env`, `true &&`, a subshell, `rtk run`), so the guard checks the patch's paths. This
  over-detects on purpose: an `echo` of a patch is checked too.
- **The formatter runs Prettier outside the sandbox, with the repository's own config.** It
  formats files in this workspace and in the session task's `--repo` repository (edits anywhere
  else are left alone), running Prettier in the innermost of those roots so its ignore files
  apply. Prettier loads that repository's config, which can be code (`prettier.config.js`,
  plugins). This adds no new trust: the Stop hook already runs the task's verify commands, such
  as `pnpm --dir <repo> check`, outside the sandbox. For the same reason the `repo` in a task's
  `state.json` is trusted as `pnpm task` wrote it; an agent that edits `state.json` can change the
  verify commands as well.
- **DSH on Windows: a hook cannot start a child process with pipes** under the default
  `workspace-write` sandbox. Hooks follow the deployment policy (`DSH_PERMISSION_MODE`), not the
  session preset, and the restricted token forbids creating named pipes, so the child fails with
  `EPERM`. kyoten's plugin hooks and the memory auto-pull's git call fail open there; start DSH
  with `DSH_PERMISSION_MODE=danger-full-access` to run them, at the cost of an unconfined agent.
- **A file from a refused patch may still be formatted.** Codex runs its PreToolUse hooks
  together, so the formatter queues a patch's files while the guard refuses it. Formatting
  rewrites only whitespace and layout, never reads the file out, and a missing file is skipped.

## Building blocks

### 1. Instructions

| File                       | Read by                 | Holds                                                    |
| -------------------------- | ----------------------- | -------------------------------------------------------- |
| `AGENTS.md`                | every harness           | prohibitions, start-here steps, commands, task procedure |
| `CLAUDE.md`                | Claude Code             | `@AGENTS.md` + hooks, subagents, workflows               |
| `.claude/rules/*.md`       | Claude (path-scoped)    | script and testing rules; AGENTS.md points others there  |
| `.agents/skills/<name>/`   | every harness           | skills (`.claude/skills/` are links to these)            |
| `.claude/agents/<role>.md` | Claude (subagents), all | role prompts: planner, reviewer, verifier, …             |

### 2. Tasks: the shared state

Anything that takes more than one session or produces files is a task:

```text
tasks/<name>-<yymmdd>/          # git-ignored: tasks are personal to the machine
├── plan.md        # human doc: goal, acceptance, decisions; Steps block generated from state.json
├── state.json     # machine state: steps, verify commands, loop, kind, quality — only via pnpm task
├── NOTES.md       # append-only log: Done / State / Next / Open per session
├── reviews/       # BRIEF_ and REVIEW_ files of review rounds
├── loop/ swarm/   # logs of unattended runs
└── tmp/ scripts/ docs/ studies/ translated/
```

Every command takes `--task <name>`, `--agent <name>`, and `--json`. Several agents can share one
plan: `pnpm task claim` hands each a different ready step (dependencies done) under a lock file.

**Which task a command acts on.** Several sessions often work in one checkout at once, so the
active task is per session: `tasks/.sessions/<id>.json` (the id is `$TASK_SESSION`, else the
harness's own id, which its hooks also receive: Codex's `$CODEX_THREAD_ID`, DSH's `$DSH_SESSION_ID`,
Antigravity's `$ANTIGRAVITY_CONVERSATION_ID`, then Claude Code's `$CLAUDE_CODE_SESSION_ID`; `pnpm
loop`, `swarm`, and `agent ask` do not pass these to the agents they start). The `SessionStart` hook
binds a new session, dormant, to the default task (`tasks/.active`); `new` and `switch` move the
binding (and the default); the first `pnpm task` command that changes a task engages it. The
`Stop`, `PreCompact`, and context-monitor hooks act only on an engaged task, so a session that
only talks, or works on something else, never runs another task's verify or writes into its notes.
A session bound to no task (none was active when it started) or to a task that is gone has no
current task: its `pnpm task` and `pnpm memory` commands do not follow `tasks/.active` when another
session moves it; `pnpm task switch <name>` (or `reopen`, `new`, `--task <name>`) picks one. A
caller without a session id, or a session with no binding yet, uses `tasks/.active`, as before.

**The task's repository.** `--repo <path>` (on `new`, `init`, or `set`) records the git
repository the task works in, when that is not this workspace. The brief's `Git:` line, NOTES
`State:` lines, the start commit, and the review scope then come from it. The brief warns when the
branch differs from the one the last note recorded.

**Steps** are `todo`, `in_progress`, `blocked` (the agent cannot go on), `waiting` (on the user or
someone else: never the agent's next step, does not hold back a review, keeps the task open), or
`done`. `waiting --gate` is a wait that does hold back the review, for the user's approval of a
design before any code: the Stop hook does not ask for a review and `pnpm task review` refuses
until the step moves on. `pnpm task step <id> remove -m "why"` drops a step added by mistake.

### 3. Resume

`pnpm task status` prints a brief: goal, progress, next step, steps waiting on someone else, last
verify, the task's repository and git state, and the last note. The `SessionStart` hook (Claude
Code, Codex, DSH, Antigravity) injects the session's task's brief on startup, resume, `/clear`, and
compaction, plus a `Tools:` line. The `PreCompact` hook (Claude Code, Codex) appends a mechanical checkpoint to that task's `NOTES.md` once the
session has worked on it. A new session checks the brief's `Git:` line (a `!` marks a branch that
differs from the last note's), then continues from `Next`.

### 4. Gates

| Gate               | Checks                                                                                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm task check`  | ESLint, Prettier, `tsc` on the task's own code (workspace configs skip `tasks/`); globals per runtime: Node, browser, web extension |
| `pnpm task verify` | `task check` (once the task has code), then the task's verify commands                                                              |
| review rounds      | a clean-context review, triaged; must-fix/high must be fixed                                                                        |
| `pnpm task done`   | last verify passed; code tasks: the review gate below                                                                               |
| git hooks          | Prettier + ESLint on staged files, Conventional Commit messages                                                                     |
| `pnpm check`       | the workspace gate: typecheck, lint, format, tests with a 95% coverage floor                                                        |

### 5. Loops

| Loop                   | Where                              | Runs until                                                       |
| ---------------------- | ---------------------------------- | ---------------------------------------------------------------- |
| Inner (`task_loop.js`) | inside a Claude session            | fast verify passes; cap `--loop-max` (5); same failure 3× → halt |
| Outer (`pnpm loop`)    | headless, one git worktree         | verify passes; `--max` 5, `--stall` 2, 60 min                    |
| Swarm (`pnpm swarm`)   | headless, worktree per step        | every step merged into `swarm/<task>` and final verify passes    |
| Quality (see below)    | inner hook or `pnpm loop --review` | review round limit (2), or nothing changed since the last review |

The inner loop's count resets only on a pass, `pnpm task set --loop on`, or a prompt you type —
never on a Stop event. It does not re-run a verify that already passed on the same work: each pass
records a fingerprint of the verify commands, the working trees of the workspace and the task's
repository, and every file in the task folder a verify can read (code by content; fixtures, docs,
translations, and scratch by size and time; not the task records, `reviews/`, logs, or dependency
and generated folders), and a stop with the same fingerprint lets the session go quietly. Failures always run again. It decides from the task's state on disk, under the task
lock, so a change another agent makes while verify runs (the loop turned off, a review recorded)
is kept. Unattended runs never touch the main checkout: from it, `pnpm loop` creates
`../<repo>-wt/<task>` on branch `loop/<task>` and copies the task folder there. You review the
result and copy or merge it back yourself.

### 6. Tools and other agents

`pnpm tools scan` records what this machine has in `tools/local.json` (git-ignored), checked
against `tools/catalog.json`. `pnpm agent ask --agent codex "…"` runs one read-only turn of another
agent and saves the exchange in the task's `tmp/`. `--agent dscc` runs the `claude` CLI against the
DeepSeek profile (from `kyoten dscc`), so a cross-model review needs no Anthropic login; a missing
profile fails with `Fix: kyoten dscc --set-key`, and the profile's token stays in the child
process environment, never in the command line or the saved record. `pnpm loop`, `pnpm swarm`, and
the review loop use the same adapters (`utils/loop/adapters.js`): fixed argument arrays, prompt on
stdin, no shell.
Every headless child gets `MEMORY_EXTRACT=1`, so the workspace's memory hooks stay silent in it: no
injected core block, persona, or recalled notes, and its session is never queued for extraction into
memory. Once `pnpm memory init` has retired a legacy `AGENTS.local.md` and `CLAUDE.local.md`,
nothing loads memory natively, so reviews and fixes start with a clean context, also from the
workspace root (`pnpm agent ask`).

| Agent  | Write mode (fixers)                                                          | Read mode (reviewers, `agent ask`)                                        |
| ------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| claude | `-p --permission-mode acceptEdits`                                           | `-p --permission-mode plan`                                               |
| codex  | `exec --sandbox workspace-write`                                             | `exec --sandbox read-only`                                                |
| dsh    | `--permission-mode workspace-write`                                          | `--permission-mode read-only`                                             |
| dscc   | the `claude` CLI on the DeepSeek profile: `-p --permission-mode acceptEdits` | the same CLI in plan mode: `-p --permission-mode plan`                    |
| agy    | `stream-json --mode accept-edits --settings …` (worktree command grants)     | `stream-json --settings …` (inspection grants, `write_file(*)` deny rule) |

The Antigravity read-mode settings omit automatic grants for checkout scripts, including `pnpm`
commands. Write mode grants workspace verification commands. Its deny rules cover workspace setup
and memory through `pnpm`, `pnpm run`, and their direct Node.js entry points.
Effective permissions depend on the installed version and worktree trust. The workspace guard hook
requires a trusted worktree.

#### Live conversations

Start a named session for follow-up questions. Each send goes to the same process.
Run the commands in the same workspace and task. In another terminal, add
`--task <name>` to each command if the current task differs.

```bash
pnpm agent start agy --name reviewer --max-turns 8
pnpm agent send reviewer "Review the queue in utils/agent/session.js" --wait
pnpm agent send reviewer "How would you test the second issue?" --wait
pnpm agent sessions
pnpm agent stop reviewer
```

| Start with         | Connection                        | Managed runtime                                                               |
| ------------------ | --------------------------------- | ----------------------------------------------------------------------------- |
| `agy`              | One stream-json process           | The inspection grants and protected paths used by `agent ask`                 |
| `codex`            | A dedicated App Server over stdio | One ephemeral, read-only thread with approvals disabled                       |
| `dsh`              | ACP over stdio                    | A new session in the installed ACP profile with the read-only workspace patch |
| `claude` or `dscc` | Claude Code stream-json           | Plan mode with Read, Glob and Grep. The dscc profile uses its own provider    |

Use installed, trusted CLIs and profiles. Treat `--bin`, the local tool registry and the
worker's launch environment (including `PATH` and `SystemRoot`) as trusted local configuration.
A custom `--bin` must implement the same protocol and restrictions. Messages travel over
stdin. Native executables receive separate arguments. Windows `.cmd` and `.bat` shims use
the system `cmd.exe` with checked, quoted arguments, ignoring custom `ComSpec` settings.

Live Codex disables browser, app, plugin and delegation features and disables configured
MCP servers on the new thread. DSH uses an ACP profile overlay that blocks MCP tool
calls and runs recognized tool requests through kyoten's workspace guard. Both still
require trusted profiles. Read-only sandboxing limits writes and can allow reads outside
the project. Keep sensitive files inaccessible to the provider account. An input rejected
by the worker before delivery consumes no turn and leaves the other messages queued.

Startup launches a process, while authentication and quota are sometimes
checked only on the first turn. Managed workers have no write option. They drop parent
session identifiers and disable kyoten memory hooks. Messages can still reach the model
provider and the harness can retain its own history. Never send credentials. Keep answers
as untrusted input and independently check any proposed action.

Omit `--wait` to get a message ID immediately. Run `pnpm agent wait reviewer <message-id>`
as the original sender to retrieve its answer later. Use `-` to read a message from stdin
or `--json` for automation. A missing name never starts a new conversation.

**Attach an existing working session.** In an interactive harness with a session ID,
run `pnpm agent attach emma`. An ordinary terminal needs a distinct `TASK_SESSION`
to attach. The following exchange requires two terminals.

```bash
# Sender
pnpm agent send emma "Which tests should I run?" --wait

# Attached session
pnpm agent inbox emma --wait
pnpm agent reply emma <message-id> "Run the queue tests first."
```

An attached inbox is pulled explicitly. Use `--wait` to wait up to one minute by
default or add `--timeout-min <n>` for up to 30 minutes. It does not wake a UI, type into an existing
terminal or start a second model. Only the attached session can read that inbox and
reply. Ordinary terminals without a session ID share one sender identity. Identity and
task routing prevent accidental mix-ups within a trusted OS account. They cannot isolate
hostile processes running as the same user.

Kyoten keeps messages in worker memory. Windows uses a named pipe with a private
descriptor under the user's AppData directory. Other systems use a Unix socket
in a private directory under a short, user-owned `XDG_RUNTIME_DIR` or `/tmp`.
Use the same runtime directory across terminals. A starting session appears in the listing and
can be stopped before the harness finishes its handshake.
Each worker accepts up to 20 messages by default, queues at most 16 and limits each
message to 64 KiB. Use `--max-turns`, `--timeout-min` and `--idle-min` at startup
to change the turn limit, the five-minute deadline including queue time and the
15-minute idle expiry. Provider billing still applies. A turn limit counts requested
messages, not tokens or money. At the limit, answers remain readable until idle
expiry or stop. `pnpm agent stop --all` closes only sessions in the selected scope.
Stop and expiry discard the inbox and replies. If an in-flight turn times out or
the worker disconnects, its outcome can be unknown. Check before resending.
Kyoten never automatically retries a message.

### 7. Memory

Personal memory (`pnpm memory`, `utils/memory/`) is machine-local and gitignored: `memory/` holds
an append-only op log of notes (`log.jsonl`), rebuildable caches, and `instructions.md`, your own
instructions for every agent. The memory hook renders the core block from it at every session
start, on every harness: your instructions, exactly one persona (the agent's own, else the
default), and the memory (profile, pinned notes, recent task digests; at most 3,000 characters by
default, with the instructions and persona outside that budget, so every agent gets the same
memory). Nothing is written to the checkout; `pnpm memory core [--for <agent>]` prints the block.
Older checkouts kept it in `AGENTS.local.md` (imported by `CLAUDE.local.md`), which Claude Code
and DSH loaded natively next to the hook's persona; `pnpm memory init` moves the instructions to
`memory/instructions.md` and the two files to `tasks/.trash/`, and until then the hook adds a
one-line notice. Rules for agents: AGENTS.md §13.

```text
 write paths                                   read paths
 A  agent: pnpm memory add (in the moment)     every session: core block from the SessionStart hook
 B  extraction after a session (Claude Code)   per prompt / before a command / after a failure:
 C  pnpm task done: task digest, --learn         hook → BM25F recall over tags and text (often nothing)
 D  consolidation (weekly; profile)            fallback without hooks: pnpm memory recall "…"
```

- **Recall** is lexical (BM25F over tags and text, `Intl.Segmenter` for Japanese and Chinese) with
  a gate, so unrelated prompts inject nothing. A note needs one distinctive match, two text
  matches, or a tag match plus another matched query word, so a word that is common in the
  store still recalls when the prompt matches more than one word. At most 4 notes, 1,200
  characters, once per session; a repeated prompt keeps its top notes instead of walking down
  the ranking, and prompt matches come before task-goal matches. Tags written at save time carry
  the synonyms and other languages.
- **Personalization** (`pnpm memory personalize`) renders at the top of the core block and
  applies to every message to the user, progress notes between tool calls included. The core
  block loads once per session, so the hook also adds one `[Persona]` line, with the language, at
  each typed prompt. A persona written in another language needs `--language`: without it,
  agents answer in the language the user writes in (`pnpm memory status` says so). In Claude
  Code, `"language": "<name>"` in `.claude/settings.local.json` adds a system-prompt rule; it
  also asks for code comments in that language and changes session titles.
- **Language guard** (`utils/memory/language_guard.js`, Stop, Claude Code and Codex). A reply that
  slips out of the Language tends to be copied by the next turns (in this checkout's transcripts,
  2026-11-21..27: 62-67% of replies after an English reply were English, 6% after a Japanese one),
  so the guard catches the first slip. It checks only the workspace's languages besides English,
  Japanese and Chinese (as in the README), and only when it is turned on with
  `pnpm memory personalize --guard ja|zh`: a field of its own in `personalization.json`, not
  rendered into the core block, so the guard never guesses a language from the free-text Language.
  Older kyoten versions refuse a `personalization.json` with this field, so turn it on after every
  checkout that shares `memory/` is updated, and run `pnpm memory personalize --guard off` before
  going back to an older version. When it is set and the reply has at least 40 letters of prose
  (letters of any script; fenced and indented code blocks, including those inside list items, code
  spans, URLs, POSIX and Windows paths, and `>` quotes removed before the first 20,000 characters of
  prose are measured) of which under 20% are in that script, it blocks once with a one-line rewrite
  request. The reply is the Stop input's `last_assistant_message`; in Claude Code, when that is
  missing, the last assistant message in the transcript's tail (never an earlier one: no text there
  means no reply). The stop right after its own block passes: a per-session mark under
  `memory/cache/language-guard/` together with `stop_hook_active`, so it never loops, and a rewrite
  that was interrupted does not exempt the next turn (any stop it does not block, a stop without
  reply text included, clears the mark). It writes and prunes only its own mark files (regular files
  named `<session id>.json`), and passes when `memory/`, `memory/cache`, or that folder is a link.
  It adds nothing to a reply already in that language and passes while personalization is off, in
  headless runs (`MEMORY_EXTRACT`), for the reviewer and verifier, and on any error. DSH and
  Antigravity send no reply text at Stop, so it is not registered there.
- **Pause personalization.** `pnpm memory personalize --off` pauses the workspace's saved
  response settings across sessions. The memory hooks report the paused state on session start
  and at each typed prompt. You can still edit, audit, and compact the saved persona while it
  is paused. Run `pnpm memory personalize --on` and start a new session to load the saved settings
  again. `pnpm memory status` shows both the personalization and automatic saving states.
- **Per-agent personas.** Each agent kyoten starts can have its own persona:
  `pnpm memory personalize --for <claude|codex|dsh|dscc|agy> --persona "…"` (or `--persona-file`) writes
  `memory/persona.<agent>.md` (`dsh` and `dscc` are independent), in the format of `memory/persona.md`.
  Only the persona differs: the call-me, language, tone, and other settings stay the default
  ones, and the same 1,500-character limit applies to the whole. `--for` also takes `--show`,
  `--compact [--dry-run]`, and `--audit` (same checks and agent choice as the default persona),
  and `--reset`, which removes the file (kept in `tasks/.trash/` and a snapshot; `pnpm memory
undo` restores it). kyoten sets `KYOTEN_AGENT=<claude|codex|dsh|dscc|agy>` in the agent's
  environment, and the hook reads it, so no shared file is rewritten at launch and a second
  session of another agent in the same home is unaffected. When the variable is missing, or names
  an agent of another harness (inherited from a parent agent), the hook uses its `--harness`
  (`claude`, `codex`, `dsh`, `agy`). Codex needs this: its TUI connects to a shared
  app-server daemon by default, and hooks inherit the daemon's environment, not kyoten's, so
  `KYOTEN_AGENT` never reaches them. At SessionStart, when personalization
  is on and the agent's file exists, every harness gets the core block with that persona in place
  of the default one, so a session sees exactly one persona. Without the file the default persona
  applies, and with `personalize --off` none does. An agent
  not started by kyoten gets its harness's file, so a plain `claude` uses `persona.claude.md`
  (and dscc without kyoten does too). `pnpm memory` lists the agent personas, and
  `pnpm memory core --for <agent>` shows the block an agent gets. The hook reads the file at
  each session start, so a hand edit applies to the next session without `pnpm memory init`
  (unlike `memory/persona.md`). A file the checks refuse (over the limit, or text that looks like
  a secret) is ignored without a warning, and the agent falls back to the default persona;
  `pnpm memory` still lists it, so set it through `--for <agent> --persona-file` to see the error.
- **Persona compaction and audit.** `pnpm memory personalize --compact` shortens a persona
  to fit, then audits the result in a second fresh session. `--audit` checks the original
  persona without writing files. The persona comes from `--persona` or `--persona-file`,
  then from the body of `memory/persona.md`, then from the stored settings. Both commands
  leave HTML comments out of the prompts. The agent calls use a temporary directory and
  a restricted permission profile, with memory hooks disabled. Claude disables built-in
  and MCP tools. Codex denies local filesystem access, disables shell, image, web, and
  connector tools, and checks that no MCP servers are configured before sending a prompt.
  It uses the default model configuration with the current login. DSH loads a profile
  overlay that denies tool execution before reading the prompt. Antigravity passes `--settings`
  with `toolPermission: "strict"` and all tool categories denied (`command(*)`, `write_file(*)`,
  `read_file(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`). Use `--agent codex`, `--agent dsh`,
  or `--agent agy` to select another installed agent.
  - **Must-fix** findings cover changes to task behavior, attempts to override agent
    instructions, and use of the persona's voice in artifacts such as commits and reviews.
  - **High** findings cover recurring costs such as minimum response lengths or fixed sign-offs.
  - **Medium** and **low** findings cover voice-neutral lore, inconsistent language, and
    rules the renderer already supplies.

  A must-fix or high finding blocks the write and saves the draft to
  `memory/persona.candidate.md`. `--compact --dry-run` saves a draft there for inspection.
  A successful compaction keeps the existing comments and records a snapshot for
  `pnpm memory undo`.

- **Hooks:** one script, `utils/memory/hook.js`, for Claude Code (`.claude/settings.json`), Codex
  (`.codex/hooks.json`, trusted once with `/hooks`), DSH (`.dsh/hooks.json`; recall only), and
  Antigravity (`.agents/hooks.json`; core block, prompt recall on turn 0, failure recall on
  `PostInvocation`). It fails open and stays silent for the reviewer and verifier roles where the
  harness reports `agent_type`.
  Use repeatable `--cue` flags on a note for short prompt phrases that should get priority.
  `--trigger-mode block` gives Claude Code and Codex the note as the denial reason on the first
  matching command per session; a reason shows at most 4 notes, so with more matching notes the
  retry is denied again until each has been shown, then it proceeds. Other harnesses retain their
  recall behavior. A blocking trigger needs a run of at least 4 characters besides spaces between
  `*`s. Older notes with shorter blocking patterns stay available in recall and backups. The
  command hook ignores those patterns. Use `pnpm memory edit <id>` to change the trigger mode
  or blocking patterns of an existing note.
- **Extraction (B)** (Claude Code, Codex, and Antigravity; DSH has no SessionEnd or transcript):
  SessionEnd (or `SessionStart` idle catch-up in Antigravity, using `condenseAgy`) queues the
  session; a detached worker reads what the transcript gained, condenses it (prompts, final
  replies, failed commands; secrets left out), and makes one read-only call without tools, on the
  session's own agent CLI (claude, codex, dsh, or agy; `pnpm memory set --extract-agent <agent>`
  overrides, `default` restores), for ADD/UPDATE/DELETE ops on the related notes. If a proposed
  addition resembles a note outside the prompt, a follow-up call checks for a duplicate.
  `--extract-model`
  pairs with the configured agent (claude by default; cleared when switching `--extract-agent`
  alone). Claude and dscc use Haiku by default. Codex and Antigravity may reuse their session model.
  DSH chooses its model in its profile. `--extract-agent dscc` opts into DeepSeek through the
  configured dscc profile.
  Consolidation runs on the current session's CLI (claude, codex, dsh, or agy), on the agent
  `--extract-agent` assigns, or on an explicit manual `--agent <claude|codex|dsh|agy|dscc>`. A
  manual run with conflicting session markers and no known caller or configured agent requires
  `--agent`. Consolidation never inherits the last run's agent. Persona compaction and audit
  accept an explicit `--agent` and otherwise follow the memory configuration and session. Codex
  needs zero configured MCP servers. A missing CLI or failed check prints commands for switching
  agents. The next session announces saved notes, consolidation failures, and waiting
  `memory/inbox.jsonl` items, and warns when consolidation is due but turned off for the current
  session. Secrets are refused.
  Every run records its provider side: `dscc` (Claude Code on DeepSeek), `agy` (Google), or
  `normal` (anything else); journal lines from before sides were recorded read as `unknown`.
  The `claude` CLI sends a transcript to the provider its environment names. When extraction uses
  the default Claude CLI, dscc sessions are extracted by dscc workers and other sessions by workers outside
  dscc. A mismatching entry stays queued for a matching worker without recording an attempt.
  `pnpm memory set --auto-extract <agent>=on|off|default` controls background extraction.
  Antigravity defaults off and its transcripts stay queued until the user opts in or chooses
  another extraction agent. `pnpm memory extract [<session>] --force` overrides the extraction
  policy once. Saving pauses and provider restrictions still apply.
  `pnpm memory set --auto-consolidate <agent>=on|off|default` controls automatic consolidation.
  Claude, Codex, and DSH default on. Antigravity and dscc default off. A bare `default` resets
  all settings for the selected policy.
  When auto-consolidation is off for the resolved agent, background and default manual runs defer
  with a Fix line (reporting any foreign or unknown note sides from the selected notes' history);
  `pnpm memory set --auto-consolidate <agent>=on` opts in, or
  `pnpm memory consolidate --allow-cross-side` (or `--force`) runs once. Consolidation is paused
  while saving is off everywhere (`pnpm memory off`; it stays due and runs once saving is back on);
  a manual `pnpm memory consolidate` then refuses with a Fix line unless `--force` (a `--dry-run`
  is always allowed and never calls a model). Codex and Antigravity reuse the last run's model
  only for the same agent and provider side. `pnpm memory status` shows both per-agent policies, any sides that need `--allow-cross-side` while an agent is off, and
  whether consolidation is off for the current session.
  Consolidation rotates batches of similar notes and can archive old task digests and stale,
  unused facts after taking a snapshot. Use `pnpm memory recall <query> --archived` to search
  those notes and `pnpm memory restore <id>` to return one to active recall. Export and import
  preserve the archive tier. Suggested scope changes are listed in `pnpm memory inbox` for review.
  Memory jobs build their isolation arguments without a double quote, so they start through
  Windows `.cmd` shims (which refuse `"`): Codex gets bare or single-quoted TOML values, and Claude
  and Antigravity each get a relative path to their settings file in the job's temporary folder.
- **Safety:** every write path refuses text matching `utils/redact.js`; notes are framed as facts;
  `pnpm workspace:check` fails if a memory file is tracked.
- **Worktrees:** the store stays in the main checkout and the hook reads it from there. `pnpm loop`
  and `pnpm swarm` refuse to reuse a worktree that still holds a legacy `AGENTS.local.md` or
  `CLAUDE.local.md`, which Claude Code and DSH would load natively.
- **Export and import** (`pnpm memory export` / `import`): one `.tar.gz` with a checksummed
  manifest, validated (paths, entry types, checksums) before anything is written; imports merge
  and take a snapshot first. The personalization part carries the per-agent personas
  (`memory/persona.<claude|codex|dsh|dscc|agy>.md`); an import sets only the missing ones (`--replace`
  overwrites, `--dry-run` lists them), and older archives without them still import.

## The quality loop (code tasks)

A **code task** (`pnpm task new … --verify "<tests>"`, or `--kind code`) starts with the inner loop
on and goes through this cycle:

```text
plan ─▶ build test-first ─▶ e2e (if required) ─▶ review round N ─▶ triage ─▶ record
                                                      ▲                         │
                                                      │   CONFIRMED must-fix/high → fix: steps
                                                      └──── fix test-first ◀────┘
                                   stop after round 2's fixes, or when a round confirms nothing to fix
```

1. **`pnpm task review`** opens round N (only when every step is done and verify is green;
   `--force` for an early review). It writes `reviews/BRIEF_<task>-rN.md`, which has the goal,
   plan, standards files, the files in scope, the severity rubric, and earlier refuted or fixed
   findings. It also writes an empty findings table in `reviews/REVIEW_<task>-rN.md`. The scope:
   - a task with a `--repo`: the git changes in that repository;
   - else the task's own code in its folder (no git: `tasks/` is ignored): code in any language
     (an allowlist of extensions and names such as `Dockerfile`) and its config, `docs/` included,
     minus `scripts/`, whose helpers would otherwise hide the work they support. Prose, data, and
     images never count as code, so a design doc in `docs/` keeps a workspace task on its git
     changes;
   - else the git changes in the workspace; else the task's scripts.

   The brief marks scope files `pnpm task check` does not lint or format (other languages, pages
   in `docs/`) and lists the folder's code the scope leaves out (helper scripts, or the folder
   beside a git scope). Never in a scope or that list: dot-folders, dependency and build folders
   (`node_modules`, `venv`, `dist`, `build`, `coverage`, …), file kinds outside the allowlist, and
   config named like credentials (`credentials.json`, `secrets.yaml`, a service-account key), which
   a reviewer agent must not read. Code is reviewed whatever its name (`secrets.py`, `tokens.ts`):
   a hardcoded key is found only by reading the code.

   Git changes count from the commit the task started from (recorded by `pnpm task new`, `init`,
   or `set --repo`) when that commit is in HEAD's history after the branch point, so work that was
   already on the branch (another task's) is not reviewed again, or when the work is on the
   default branch itself. Otherwise they count from the branch point with the default branch
   (`origin/HEAD` as last fetched, else `main`). An explicit `--base` is used as given
   (`--base main` reviews the whole branch). `--folder` reviews the task folder instead, and later
   rounds stay on it (for an open task whose earlier round went to git; `pnpm task reopen` already
   lets the next round choose again). An empty scope refuses to open a round.

2. **Reviewer** (`.claude/agents/reviewer.md`): a fresh agent that works from the brief only. Each
   finding needs a concrete failure scenario: inputs or state → wrong result.
3. **Triage** (the "Triage mode" of `.claude/agents/verifier.md`): another fresh agent tries to
   refute each row. CONFIRMED only when the scenario really happens; unsure means REFUTED. It may
   lower an inflated severity.
4. **`pnpm task review record`** validates the table and turns each CONFIRMED must-fix or high
   finding into a step `fix: <claim> (<file:line>; <id>)`. Medium and low are recorded only.
5. The fixes are made test-first and the steps marked done; then round N+1 if the code changed.

| Severity | Meaning                                                                      | Fixed? |
| -------- | ---------------------------------------------------------------------------- | ------ |
| must-fix | Wrong behavior, data loss, a security hole, or an acceptance criterion unmet | yes    |
| high     | A design or architecture problem that will cause bugs or blocks the goal     | yes    |
| medium   | A real but local problem                                                     | no     |
| low      | Cleanup, naming, style                                                       | no     |

**Run a round.** `pnpm task review run` opens or resumes a round, runs a clean-context
review, triages any findings in a separate fresh session, and records the result. The default
`oneshot` mode uses a self-contained pack with zero tools. The pack prioritizes production
changes and uses the incremental patch on round 2 when available. The triage pack includes
relevant hunks and bounded source windows. `PACK_<task>-rN.md` and `RUN_<task>-rN.md` contain the
redacted reviewer input and execution telemetry. Antigravity telemetry includes tool calls and
cache hit rate based on cached plus uncached prompt tokens.

- The caller's provider is used by default. Choose another with `--reviewer` or
  `KYOTEN_REVIEWER`. Triage defaults to the reviewer provider and can be set with `--triage`
  or `KYOTEN_TRIAGE`. Each call starts a fresh session. Antigravity can only be invoked from
  Antigravity or a plain terminal. Claude defaults to Sonnet for review and Haiku for triage.
  The reviewer and triage flags and their `KYOTEN_*` equivalents can select a model or effort.
  The task command has a two-minute total budget by default, adjustable with `--timeout-min`.
- Zero findings skips triage. `--triage none` leaves a round with findings open for manual
  triage. `--no-record` leaves recording to the caller. `--mode read` allows the agents to load
  the brief and its evidence on demand. For native reviews, use `pnpm task review` and give
  only the brief path to the reviewer and triage subagents, then run `pnpm task review record`.
- Codex `oneshot` review checks configuration layers for active MCP servers before sending the
  pack. It skips the user layer, like `codex exec --ignore-user-config`, and checks managed
  requirements for Apps and Plugins. Project MCP settings and user overrides of cloud
  authentication or routing prevent this check from verifying the review's configuration.
- `pnpm loop <task> --agent <a> --review` uses the same review and triage prompts after verify
  passes and fixes confirmed must-fix/high findings. Select `--reviewer dscc` to opt into DeepSeek
  through Claude Code, or use `--no-oneshot-review` to allow read-only inspection. The loop logs
  the same usage telemetry.

**The `done` gate.** `pnpm task done` refuses any task with a step not done (drop out-of-scope
steps with `pnpm task step <id> done -m "dropped: …"`), and a code task until:

- at least one review round has been recorded (after a `pnpm task reopen`: one since the
  reopen; reopening also clears the last verify and allows two more rounds);
- no round is still open;
- every CONFIRMED must-fix/high finding is fixed;
- with `e2e: required`, a verify command mentions `e2e` or `playwright` (a name match only).

`--force` overrides it (only with the user's agreement), and the NOTES entry lists what was skipped.

## Example: a coding task, start to finish

Goal: a small CLI that converts CSV to JSON, kept in the task folder.

**1. Create the task.**

```bash
pnpm task new csv-cli --goal "CLI that converts CSV to JSON" \
  --step "Parser with quoted fields" --step "CLI flags and errors" \
  --verify "pnpm exec vitest run --root tasks/csv-cli-261118"
```

`--verify` makes it a code task: loop on, `kind: code`, quality state `build — review round 0/2`.

**2. Build test-first.** `pnpm task step s1 start`, write `parser.test.js` (failing), then
`parser.js`. When Claude tries to stop with a failing test or an ESLint error, the Stop hook runs
`pnpm task check` + the tests and sends the failure back. Once green: `pnpm task step s1 done -m "…"`.
Same for s2.

**3. Review round 1.** All steps are done and verify is green, so the Stop hook blocks once:
"run review round 1/2". Claude runs `pnpm task review`, then a `reviewer` subagent on the brief.
The reviewer adds two rows:

| file:line            | severity | claim                                | failure scenario                   |
| -------------------- | -------- | ------------------------------------ | ---------------------------------- |
| tasks/…/parser.js:18 | high     | commas inside quotes split the field | `"a,b",c` → 3 columns instead of 2 |
| tasks/…/cli.js:5     | low      | `opts` is a vague name               | reading the code                   |

**4. Triage.** A `verifier` subagent runs the scenario and marks row 1 CONFIRMED ("ran
parse('\"a,b\",c'): 3 fields"). It marks row 2 REFUTED ("naming preference").

**5. Record and fix.** `pnpm task review record` creates
`s3. fix: commas inside quotes split the field (tasks/…/parser.js:18; r1-1)`. Claude adds a failing
test for `"a,b",c`, fixes the parser, verify goes green, and it runs `pnpm task step s3 done`.

**6. Round 2.** The code changed, so the hook asks for round 2. The new reviewer finds nothing
serious, or finds only a medium issue, which is recorded. The loop is complete, and the hook writes
a NOTES entry. If round 2 had confirmed a high finding, it would be fixed, and the loop would stop
there regardless: 2 rounds is the limit.

**7. Close.** `pnpm task note --done "…" --next "…" --open "<recorded medium/low>"`, then
`pnpm task done`.

**The same thing unattended:**

```bash
pnpm loop csv-cli --agent claude --review --reviewer codex --timeout-min 120
```

Claude fixes, Codex reviews and triages read-only, in `../<repo>-wt/csv-cli-261118`. The real run of
this command on `live-notifier-261117` (a Chrome extension) took 38 minutes:

- the build loop fixed the lint and type errors in 1 iteration;
- round 1 found 7 problems, and 6 must-fix/high fixes were made;
- round 2 found 5 problems, and 3 fixes were made;
- it then stopped at the limit, with 3 medium findings recorded.

## Example: a general task

A translation, a study, or docs: `pnpm task new translate-post --goal "…"` with no `--verify`, or
`--kind general`. It has the same plan, notes, and resume, but no check, no review gate, and the loop
stays off unless you turn it on. `pnpm task done` needs every step done and, if the task has verify
commands, the last verify to have passed.

## Limits and gotchas

- **`tasks/` is git-ignored.** Task-folder code is never committed. Unattended runs copy the task
  folder into their worktree, and you copy it back.
- **`pnpm swarm` and the `implement-plan` workflow refuse tasks with code in their folder** (in any
  language, `docs/` included). The swarm moves work between workers only through git commits and
  merges, so that code would never reach other workers. Put product code that needs parallel
  workers in a git-tracked place, or use `pnpm loop`.
- **Only must-fix and high findings get fixed, in at most 2 rounds.** Everything else goes to
  NOTES "Open". That is deliberate: reviews always find something, and unbounded rounds burn time
  on style.
- **Reminders fire once.** If an agent cannot run subagents, it says so and stops. The loop never
  traps it. While a round is open and a `reviewer` or `verifier` subagent still runs in the
  background (the Stop input's `background_tasks`), the stop goes through silently and the reminder
  is kept: the agent's completion notice starts a new turn, and the stop after it reminds as usual.
- **The review starts only when every step is done.** `pnpm task review` refuses otherwise (unless
  `--force`), and `pnpm loop --review` stops with `steps-open`.
- **Severity only goes down in triage.** `pnpm loop --review` rejects a triage that raises one; when
  you triage by hand, it is the verifier role's rule, not a check.
- **Role limits are prompts.** The reviewer and verifier subagents have Edit (for the findings
  table only) by instruction, not by enforcement. The headless reviewers run read-only.
- **Deleting files.** `rm` is denied to agents; `pnpm task rm <path>…` moves files inside the
  workspace or the task's repository to `tasks/.trash/<time>/` for 7 days instead, so agents clean
  up without stopping to ask. It refuses `.git`, the task records, secrets, and folders that hold
  a `.git` or secrets.
- **Tasks in another repository** (`--repo`) work interactively; `pnpm loop` and `pnpm swarm`
  refuse them, because their worktrees are of this workspace.
- **Memory recall is lexical.** Specific tags with synonyms and other languages increase matches.
  For notes that must surface on a common phrase, add a cue. Once a store reaches the reference
  size, the evidence normalization stops growing with the collection.
- **Hooks differ per harness.** See the matrix in "Four harnesses". Where a harness lacks a hook
  event, it gets the same state through `pnpm task status`, and the same enforcement through git
  hooks and the `done` gate. Codex needs a one-time trust (`/hooks`); Antigravity needs the
  workspace trusted; DSH needs the bridge plugin in each profile and `--patch` (partly tested).

## Where the code lives

| Path                           | What                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `utils/task/`                  | `pnpm task`: state, store (locks, atomic writes, sessions), brief, check, review, quality, inner loop, trash |
| `utils/loop/`                  | `pnpm loop`: adapters, worktree, driver (verify loop), review-loop                                           |
| `utils/swarm/`                 | `pnpm swarm`: dispatcher, worker processes, git helpers                                                      |
| `utils/agent/`, `utils/tools/` | `pnpm agent ask`, `pnpm tools`                                                                               |
| `utils/memory/`                | `pnpm memory`: store, tokenizer, recall, render, hook, extraction, export/import, personalization            |
| `.claude/hooks/`               | session_start, pre_compact, task_loop, context_monitor, audit_logger, auto_format, guard                     |
| `utils/harness/`               | `pnpm harness`: hook manifest, hook input parsing, Codex format queue, permissions, Codex/Antigravity roles  |
| `.codex/`, `.dsh/`, `.agents/` | generated by `pnpm harness sync`: hooks, rules, roles, the DSH overlay                                       |
| `.claude/agents/`              | role prompts (planner, reviewer, verifier, …)                                                                |
| `.claude/workflows/`           | Claude workflows: implement-plan                                                                             |
| `templates/task/`              | plan.md, NOTES.md, REVIEW.md, STUDIES.md templates                                                           |
