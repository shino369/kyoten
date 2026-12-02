# Design — kyoten v0.3.0: memory sync (`pnpm sync`)

Status: draft for approval (2026-12-02). Replaces `docs/DESIGN_kyoten-remote.md` from PR #56.
Items marked _(provisional)_ follow a recommendation the owner has not confirmed yet.

## 1. Goal

Every machine of mine is the same personal agent: memory, personalization, instructions, and
task summaries written on one machine reach the others. Off by default; needs a private git
repository that the owner sets up.

```
  Company Mac --(git fetch, receive)--+
                                      v
  Home PC <--(push / pull)--> private git vault (E2EE) <--> Laptop
```

Remote access (phone to machine) is a separate topic: it works with Tailscale and Herdr without
kyoten, and is not part of this design (see `NOTES_remote-access.md`).

## 2. Non-goals

No live transport or remote control: sync is asynchronous through git only. No multi-user or
team sharing. No new runtime dependency (Node built-ins only).

## 3. Trust model

- **Trusted:** the owner's own `full` devices. kyoten adds no approval step against one of them
  being compromised; such a device already owns its machine, and synced memory reaches every
  session anyway.
- **Not trusted:** the git host (sees only ciphertext and signed metadata), `receive` devices
  (cannot write), revoked devices, and the network.
- **Content risk, not device risk:** memory extraction can save injected text from web pages or
  tool output as a note. Instruction-like text arriving through sync is therefore held in the
  memory inbox, as today.
- **Not hidden by E2EE:** the git host sees device ids, batch sizes, and timing; the LLM
  providers still see prompts and code on each machine.

## 4. Design (PR #56)

### 4.1 Vault

A private git repository used as a dumb store:

- `devices.json` + `devices.json.sig`: the device registry, signed by the root key. Each entry:
  device id, name, Ed25519 and X25519 public keys, mode (`full` or `receive`), `revokedAt`, plus
  a registry epoch.
- `ops/<deviceId>/<seq>.enc.json`: one append-only stream per device. Each batch is encrypted to
  every enrolled, non-revoked device, signed by its author, and chained to the previous batch by
  hash (`seq`, `prevHash`).

No compartments and no zones. The root key is separate from device keys and has an offline
backup (`pnpm sync root export|import`); there is no root rotation. A leaked root key means
bootstrapping a new vault.

### 4.2 What syncs

| Syncs                                                       | Never syncs                               |
| ----------------------------------------------------------- | ----------------------------------------- |
| `user`-scope notes and all their ops (edits, archive, undo) | `machine`-scope notes (final rule)        |
| `repo`-scope notes for repos on the allowlist               | repo notes of repos not on the allowlist  |
| task digests (`t` ids), shown with the origin machine       | task folders (`tasks/`), logs, worktrees  |
| `personalization.json`, persona files                       | secrets (refused on write and on receive) |
| `memory/instructions.md`                                    | `memory/config.json`, the sync identity   |

- The repo allowlist matches a repo by name, by remote hash, or by `name#hash`; it is empty by
  default, so no repo notes leave a machine until the owner adds a repo.
- Recent tasks shows a synced digest with its machine (`t134 kyoten-v0-2 (home-pc)`), and
  `pnpm task reopen` on a task that lives elsewhere says where it is.
- Recall needs no machine identity, because another machine's `machine` notes never arrive.

### 4.3 Ids and ordering

- After `pnpm sync init`, new notes get device-scoped ids `m-<dev4>-<n>`; older notes keep `m<n>`
  locally and are exported as `m-<dev4>-<n>`. Enrollment rejects a device-tag collision.
- Ops carry a hybrid logical clock; replay applies adds first, then ops by clock, with
  last-writer-wins per field; a delete always wins. Remote clocks are clamped to now + 24 h.
- Locally there is still one `memory/log.jsonl`; received ops are appended with `syncedAt` and are
  never re-exported.

### 4.4 Receiving

A batch is refused when its author is unknown, revoked, or `receive`, when its signature, chain,
or path does not verify, or when the registry it was checked against is older than one already
seen. An op is refused when its device does not match the author, it touches a `machine` note,
an `add` uses an id the author does not own, or it carries a secret. Instruction-like text goes to
`memory/inbox.jsonl`. Every pull that changes memory takes an undo snapshot. A device enrolled
after earlier batches skips what it cannot decrypt and reads everything after.

### 4.5 Modes and triggers

- Modes per machine: `full` (push and pull), `receive` (pull only), `off`. A detected MDM
  enrollment suggests `receive`.
- Automatic _(provisional)_: a background pull at SessionStart and a push after extraction at
  SessionEnd, only when sync is not `off`. Failures are logged and shown as one line; they never
  block the session. Manual `pnpm sync pull|push` (with `--dry-run`) stays.
- The first push of a machine shows what would be sent (`--dry-run` output) and asks once.

### 4.6 Consolidation across machines

- The last consolidation time is shared through the vault (a small signed record), not kept per
  machine.
- Automatic weekly run: pull, run if the last run anywhere is more than a week old, push at once.
  The first machine that finds it due runs it.
- A manual `pnpm memory consolidate` always runs, after a warning when the last run was recent.
- A `receive` machine never runs it automatically; a manual run there warns that the result
  stays on that machine.
- If two machines overlap anyway, merges and archives are ordinary ops: nothing is lost and
  `pnpm memory undo` still works.

### 4.7 CLI

`pnpm sync init --vault <url> [--name] [--mode full|receive] [--bootstrap] [--repo-allowlist …]
[--root-key | --root-fingerprint | --trust-vault-root] [--new-device --force]`, `status`,
`mode`, `push|pull [--dry-run]`, `device list|add|revoke`, `root show|export|import`, and a way to
edit the repo allowlist (`pnpm sync repos add|rm|list`). Re-running `init` keeps the device
identity and root key.

### 4.8 Changes to PR #56

Remove: `COMPARTMENTS`, `ZONES`, `--zone`, `--compartments`, `syncComp`, per-compartment streams,
recipient selection, and receive checks; root rotation (`root rotate`, pending file,
`rootHistory`). Add: task digests and `instructions.md` in the sync set, the origin machine on
digests, the shared consolidation record and its rules, automatic triggers, the first-push
prompt, allowlist commands, and `--repo-allowlist` in help and `docs/cli.md`. Keep everything in
4.1–4.4 that already exists.

## 6. Releases and checks

- Review of the reworked #56, then a security audit before merge.
- `pnpm check` passes.
- Real devices: memory written on a `full` home PC reaches a `receive` company Mac; a task
  digest shows its origin machine; consolidation runs once across two machines.
- With sync off, no extra hook process or network traffic compared with v0.2.6.

## 7. Open decisions

1. Automatic sync triggers (4.5): SessionStart pull, SessionEnd push.
