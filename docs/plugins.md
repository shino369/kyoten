# kyoten plugins

`kyoten plugin` (`pnpm plugin` inside the workspace) manages your own skills, subagents, and hooks
for every harness. They live in git-ignored places, so `kyoten update`, `git pull`, and
`pnpm harness sync` never revert them, conflict with them, or block on them.

| Kind    | Format                                                | Kept in                                                                  | Reaches                                                      |
| ------- | ----------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `skill` | a skill folder with `SKILL.md`                        | `.agents/skills/<name>/` (an added one also in `skills-lock.local.json`) | every harness                                                |
| `agent` | a Claude Code agent file (like `.claude/agents/*.md`) | `plugins/agents/<name>.md`                                               | Claude Code, Codex, agy (rendered as `plugin--<name>` files) |
| `hook`  | a folder with `hook.json` and its scripts             | `plugins/hooks/<name>/`                                                  | the harnesses `hook.json` lists, where the event is wired    |

There is no bundle format: a repository or folder can hold any number of items, and `add` picks
them by name. An item is on as soon as it is added and off when it is removed. kyoten's own skills,
roles, and hooks are built in: `list` shows built-in skills, and built-in skill and role names are
reserved.

Items run with your rights, like any hook. Add only what you trust. Agents ask you before they run
`kyoten plugin add`, `remove`, or `harness`, or edit `plugins/`, `.kyoten/plugins.json`, or
`skills-lock.local.json` (`.claude/settings.json` `permissions.ask`, mirrored to Codex, DSH, and
agy).

## Commands

```text
kyoten plugin list [--skill|--agent|--hook]
kyoten plugin add (--url <repo> | --dir <folder>) [--skill <name>…] [--agent <name>…] [--hook <name>…]
kyoten plugin remove [--skill <name>…] [--agent <name>…] [--hook <name>…]
kyoten plugin harness <claude,codex,dsh,agy>|all
kyoten plugin sync
kyoten plugin run <hook> [args…]
```

- `--url` takes `https://…` (no user or token in it), `ssh://…`, `git@<host>:<path>`, or
  `owner/repo` for GitHub. `--dir` is a local folder; a relative path is from where you typed the
  command.
- Names are lowercase words joined by single hyphens, at most 64 characters. `--skill`, `--agent`,
  and `--hook` take one or more names (space- or comma-separated).
- A skill from `--url` goes through the skills.sh install, as `pnpm skills:add` did, and is recorded
  in `skills-lock.local.json`. Everything else is copied: a URL is cloned once (`git clone --depth 1`,
  no submodules), and only the named items are copied out and checked before anything lands.
- `remove` moves the files to `tasks/.trash/` for 7 days. It refuses a folder that holds a `.git` or
  a file that looks like a secret (`.env*`, `*.pem`, `*.key`, `credentials.json`, `secrets/`).
- `harness` sets which harnesses you use (all four by default). Agent files follow at once; hooks
  follow at their next event; skills are in every harness.
- `sync` installs missing skills from both locks, links them for Claude Code, and re-writes agent
  files. `pnpm workspace:setup` runs the agent part and only warns on a problem.
- `run <hook> [args…]` runs the optional `"cli"` command declared in an added hook's `hook.json`
  from your current working directory, forwarding every argument after `<hook>` untouched and
  setting `KYOTEN_PLUGIN_DIR` and `KYOTEN_ROOT`.
- `--json` gives machine-readable output; `list` exits 1 only when `.kyoten/plugins.json` cannot be
  read, the other commands exit 1 when anything was refused.

`pnpm skills:add`, `skills:install`, `skills:link`, `skills:check`, and `skills:update` still work
for this release and print the `kyoten plugin` command that replaces them.

## Agents

`plugins/agents/<name>.md` is a Claude Code agent file. Its `name` must equal the file name and may
not be a built-in role's. Only these frontmatter keys are accepted, one `key: value` line each:
`name` and `description` (both required), `tools` (plain tool names, comma-separated), `model`,
`skills`. A
key the Codex and agy renderers would drop (`disallowedTools`, `permissionMode`) or a line they would
misread (a comment, a YAML list) could give those roles more rights than the Claude one, so it is
refused.

```markdown
---
name: sql-reviewer
description: Reviews SQL migrations for locking and data loss
tools: Read, Grep, Glob
model: sonnet
---

Review the migration in the prompt. …
```

`kyoten plugin sync` (and `add`, `harness`, setup) writes it as `.claude/agents/plugin--<name>.md`,
`.codex/agents/plugin--<name>.toml`, and `.agents/agents/plugin--<name>.md` for the harnesses in use.
The registered name stays `<name>`. Start a new session to pick up a new or changed agent. DSH has
no agent files: tell a DSH agent to follow `plugins/agents/<name>.md`.

`plugin--*` names in those three folders belong to kyoten plugin. Do not edit them: an edited one is
moved to the trash at the next sync, and so is any other `plugin--*` file it did not write. If a
kyoten release adds a built-in role with your agent's name, the sync takes your agent's files out
and `list` reports the clash.

## Hooks

`plugins/hooks/<name>/hook.json`:

```json
{
  "schema": 1,
  "name": "no-prod-db",
  "description": "Refuse psql against the production database",
  "harnesses": ["claude", "codex", "dsh"],
  "hooks": [
    { "event": "pre_tool", "tools": ["shell"], "run": ["node", "guard.js"] }
  ]
}
```

| Field           | Rule                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`        | `1`                                                                                                                                                                                                                    |
| `name`          | the folder name                                                                                                                                                                                                        |
| `description`   | optional string                                                                                                                                                                                                        |
| `harnesses`     | one or more of `claude`, `codex`, `dsh`, `agy` (`dscc` counts as `claude`)                                                                                                                                             |
| `hooks[].event` | `pre_tool`, `post_tool`, `stop`, `prompt`, or `approval`                                                                                                                                                               |
| `hooks[].tools` | tool events only: any of `shell`, `edit`, `read` (default: all three)                                                                                                                                                  |
| `hooks[].run`   | argv, no shell, run with the hook folder as the working directory. `run[0]` is `node` (the Node running kyoten), a file in the hook folder, or a command on `PATH` (on Windows a `.cmd`/`.bat` runs through `cmd.exe`) |
| `cli`           | optional argv for `kyoten plugin run <hook> [args…]` (same rules as `hooks[].run`, run from the caller's working directory; a `node <file>` script inside the hook folder is resolved automatically)                   |

Unknown keys are errors, so a typo is reported instead of silently doing nothing. Edits to
`hook.json` or the scripts apply at the next event.

### Where each event runs

| Event       | Claude Code                                                     | Codex                             | DSH                                                                           | agy                                     |
| ----------- | --------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------- |
| `pre_tool`  | `PreToolUse` `Bash\|Edit\|Write\|MultiEdit\|NotebookEdit\|Read` | `PreToolUse` `Bash\|apply_patch`  | `PreToolUse` `bash\|pwsh\|read\|edit\|write\|apply_patch\|str_replace_editor` | not yet                                 |
| `post_tool` | `PostToolUse`, same tools                                       | `PostToolUse` `Bash\|apply_patch` | `PostToolUse`, same tools                                                     | `PostToolUse` (shell, read, edit tools) |
| `stop`      | `Stop`                                                          | `Stop`                            | `Stop`                                                                        | `Stop`                                  |
| `prompt`    | `UserPromptSubmit`                                              | `UserPromptSubmit`                | `UserPromptSubmit`                                                            | a turn's first `PreInvocation`          |
| `approval`  | `PermissionRequest`                                             | `PermissionRequest`               | not yet                                                                       | not yet                                 |

Codex reads files through the shell, so a `read` subscription never runs there. `list` shows every
place a hook can never run. `approval` runs the moment Claude Code or Codex asks the user to allow a
tool call (in Codex, trust the hook with `/hooks` after it changes); the hook's `raw` carries
`tool_name`, `tool_input`, and `permission_mode`. DSH's hooks bridge has no approval event, so
echan's native DSH plugin announces DSH approvals instead.

### Input and output

A hook gets one JSON object on stdin:

```json
{
  "event": "pre_tool",
  "harness": "codex",
  "session": "…",
  "cwd": "…",
  "root": "/Users/me/.kyoten",
  "tool": { "kind": "shell", "name": "Bash", "command": "psql …", "files": [] },
  "raw": {}
}
```

`tool` is there on tool events; `raw` is the harness payload as received (on `prompt`, it includes
the unredacted user prompt, so do not log or forward `raw` verbatim).

A `pre_tool` hook that wants to stop the call prints one JSON object and exits 0:

```json
{ "decision": "deny", "reason": "prod DB is off limits; ask the user" }
```

Any deny wins, and the reasons reach the agent joined, each prefixed `[Plugin <name>]`.

A `prompt` hook may add a note to the model's context for this turn (at most 4000 characters):

```json
{ "context": "[E-chan] Her desktop avatar is on; …" }
```

The notes of all prompt hooks are joined with newlines and passed as the CLI's extra context
(`additionalContext` in Claude Code, Codex, and DSH; an injected system message in agy). Avoid
echoing untrusted external text verbatim into `context`, because it enters the model's context
without extra framing. That is the
only way a plugin hook reaches the model: `post_tool`, `stop`, and `approval` hooks print nothing.
An `approval` hook exits 0 silently to leave the normal permission prompt in place; printing a
decision there is ignored. The hooks of
one event run in parallel, each stopped after 5 seconds. A hook that exits non-zero or times out,
or a `pre_tool` or `prompt` hook that prints something else, counts as no answer and is logged to
`logs/<YYYYMMDD>/plugins.jsonl` (stderr redacted).

Plugin hooks never run in kyoten's headless runs (`pnpm agent ask`, `pnpm loop`, `pnpm swarm`,
review rounds, memory jobs) or, where the harness names them, for the `reviewer` and `verifier`
roles. In DSH and agy, which do not name a subagent's role, tool hooks — and `prompt` hooks in agy —
also run for subagents.

### Example: no psql against production

`plugins/hooks/no-prod-db/guard.js`:

```js
let data = '';
process.stdin.on('data', (chunk) => (data += chunk));
process.stdin.on('end', () => {
  const { tool } = JSON.parse(data);
  if (/\bpsql\b.*\bprod\b/.test(tool?.command ?? '')) {
    process.stdout.write(
      JSON.stringify({
        decision: 'deny',
        reason: 'prod DB is off limits; ask the user',
      })
    );
  }
});
```

Then `kyoten plugin add --dir plugins/hooks/no-prod-db --hook no-prod-db` (a hook you wrote in
place is added from where it is).

### Example: a notice when the agent stops

```json
{
  "schema": 1,
  "name": "stop-notice",
  "harnesses": ["claude", "codex", "dsh"],
  "hooks": [{ "event": "stop", "run": ["node", "notify.js"] }]
}
```

`notify.js` can run `osascript -e 'display notification "Agent stopped"'` on macOS, `notify-send`
on Linux, or a PowerShell toast on Windows (with `child_process.spawnSync`).

### Testing a hook by hand

```bash
echo '{"event":"pre_tool","tool":{"kind":"shell","command":"psql prod"}}' \
  | node plugins/hooks/no-prod-db/guard.js
```

## Notes per harness

- **Codex** trusts hooks by their position. The kyoten plugin entries come after every
  built-in one, so run `/hooks` in Codex once after the release that adds them (and again after the
  one that added `prompt`); adding or changing plugins later needs no new trust.
- **DSH** runs hooks through its Claude hooks bridge, as for kyoten's own hooks. A `post_tool`
  hook also sees a call that a `pre_tool` hook denied (DSH reports the denial as a tool error).
- **DSH on Windows:** hooks run under the deployment sandbox policy, not the session's preset, and
  the default `workspace-write` sandbox cannot create the pipes the dispatcher gives each hook. So
  every plugin hook fails with `spawn EPERM` (logged to `plugins.jsonl`, nothing runs). Start DSH
  with `DSH_PERMISSION_MODE=danger-full-access` for plugin hooks to run, which leaves the agent
  unconfined too. macOS and Linux are not affected.
- **agy** runs plugin hooks on `PostToolUse`, `Stop`, and a turn's first `PreInvocation`
  (`PreToolUse` is not wired yet).

## Files and backup

| Path                     | What                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `plugins/`               | your agents and hooks (git-ignored)                                                      |
| `.kyoten/plugins.json`   | the harness setting, where each agent and hook came from, and the agent files sync wrote |
| `skills-lock.local.json` | skills added from a URL                                                                  |

`kyoten backup` does not include them yet: copy `plugins/`, `.kyoten/plugins.json`, and
`skills-lock.local.json` yourself.
