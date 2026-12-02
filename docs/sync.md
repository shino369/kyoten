# Memory Sync (`pnpm sync`)

`pnpm sync` keeps your personal agent consistent across machines through a private git repository you own. Everything written to the vault is end-to-end encrypted and signed using Node.js native `node:crypto` (zero runtime dependencies, off by default).

See [cli.md](cli.md) for the complete command reference.

## What Syncs

| Syncs                                                          | Never syncs                               |
| -------------------------------------------------------------- | ----------------------------------------- |
| `user`-scope notes and all their ops (edits, archive, deletes) | `machine`-scope notes                     |
| `repo`-scope notes for repos on the local allowlist            | repo notes of repos not on the allowlist  |
| task digests (`t` ids), shown with their origin machine        | task folders (`tasks/`), logs, worktrees  |
| `memory/personalization.json` and persona files                | secrets (refused on write and on receive) |
| `memory/instructions.md`                                       | `memory/config.json`, sync identity keys  |

- **Origin machine on task digests:** synced digests appear in Recent tasks with their source machine (for example, `t-a1b2-1 kyoten-v0-3 (home-pc, 2026-12-01)`). Running `pnpm task reopen` on a task created elsewhere tells you which machine holds its folder.
- **Repository allowlist:** empty by default, so no `repo`-scope notes leave a machine until you opt in. Entries match a repository by name, by remote hash, or by `name#hash`.

## Vault Layout

Your private git repository acts as a dumb store:

- `devices.json` + `devices.json.sig`: device registry signed by the vault root Ed25519 key (device ids, names, Ed25519/X25519 public keys, enrolled mode `full` or `receive`, revocation timestamps, and registry epoch).
- `ops/<deviceId>/<seq>.enc.json`: one append-only stream per device. Each batch is encrypted to every enrolled, non-revoked device (ephemeral X25519 + HKDF-SHA256 + ChaCha20-Poly1305), signed by its author's Ed25519 key, and hash-chained (`seq`, `prevHash`).
- `consolidation/<deviceId>.json`: small per-device signed record of the last consolidation timestamp across machines (per-device files avoid merge conflicts).

## Quick Start

### 1. Initialize your first machine (vault owner)

Create an empty private git repository, then bootstrap it from your primary personal machine:

```bash
pnpm sync init --vault git@github.com:<you>/kyoten-vault.git --name home-pc --mode full --bootstrap
pnpm sync root export --out /path/to/offline-backup/vault-root.enc.json --passphrase-env KYOTEN_SYNC_PASSPHRASE
pnpm sync root show
pnpm sync push
```

The first push previews what would be sent (`--dry-run` output) and asks once before pushing. Pass `--yes` to confirm non-interactively.

### 2. Join a second or corporate machine

On the joining machine, pin the vault root using `--root-fingerprint` or `--root-key` from `pnpm sync root show` (detected MDM enrollment automatically defaults `--mode` to `receive`):

```bash
pnpm sync init --vault https://github.com/<you>/kyoten-vault.git --name work-mac --mode receive --root-fingerprint <16-hex-from-owner>
```

Copy `memory/sync/device-pub.json` to a machine holding the root key and enroll it (enrollment defaults to `receive`; add `--mode full` only for trusted personal machines):

```bash
pnpm sync device add --pubkey /path/to/device-pub.json --mode receive
```

Then pull on the joining machine:

```bash
pnpm sync pull --dry-run
pnpm sync pull
```

A device enrolled after earlier batches skips historical batches it cannot decrypt and reads everything pushed after enrollment.

## Modes and Automatic Triggers

Switch a machine's local mode at any time with `pnpm sync mode full|receive|off`:

- **`full`**: pushes and pulls.
- **`receive`**: pulls only; pushing is refused both locally and by peers checking the signed registry.
- **`off`**: completely disabled (no background hook processes and no network traffic).

When sync is not `off`:

- **SessionStart**: starts a detached background pull. Any failure is logged to `memory/sync/auto.log` and shown once as a single line on the next session start; it never blocks the session.
- **SessionEnd**: after background memory extraction finishes on a `full` machine (once the first push has been confirmed), pushes new changes automatically.

Manual `pnpm sync pull` and `pnpm sync push` (both with `--dry-run`) remain available at any time.

## Managing the Repo Allowlist

Opt repositories in or out at init time with `--repo-allowlist <list>`, or manage them later:

```bash
pnpm sync repos list
pnpm sync repos add kyoten
pnpm sync repos add my-app#a1b2c3d4e5f6
pnpm sync repos rm kyoten
```

## Consolidation Across Machines

- The last consolidation time is stored in signed per-device `consolidation/<deviceId>.json` records in the vault rather than tracked independently per machine.
- On an automatic weekly run (`full` machines only), the worker pulls first, runs consolidation only if the last run anywhere is more than a week old, and pushes the updated notes and signed record right away.
- `receive` machines never run automatic consolidation. Running `pnpm memory consolidate` manually there warns that the result stays local.
- Manual `pnpm memory consolidate` always runs, printing a warning when a recent consolidation already ran locally or on another machine.

## Root Key Backup and Re-Initialization

- **Offline backup:** keep an encrypted backup of the vault root key (`pnpm sync root export --out <file> --passphrase-env <VAR>` or `--passphrase-stdin`). Restore admin authority onto another initialized machine with `pnpm sync root import --in <file> --passphrase-stdin`.
- **No root rotation:** if the root private key is leaked, bootstrap a new vault instead.
- **Safe re-init:** re-running `pnpm sync init --vault <url>` on an initialized machine keeps the existing device identity, root key, and cursors. Replacing the device identity or switching to an unrelated vault requires `--new-device --force` (or `--force`).

## Receive-Side Protections and Recovery

- Batches from unknown, revoked, or `receive`-mode devices are refused.
- Invalid signatures, broken hash chains, path mismatches, registry rollbacks, and stream truncation fail closed.
- Non-digest `machine`-scope notes and secrets are refused on both write and receive.
- Instruction-like notes and prompt-injection overrides in personas or `instructions.md` are quarantined into `memory/inbox.jsonl` instead of entering active context.
- Every pull that modifies local memory takes a snapshot (`reason: 'sync'`), so `pnpm memory undo` reverts it cleanly. On `full` machines, undoing already-synced changes appends compensating ops so the revert propagates to peers on the next push.
- Revoke a lost or retired device with `pnpm sync device revoke <device-id>` so future batches exclude its key and peers ignore any further writes from it. **Also revoke that device's git credentials** (SSH key, PAT, or credential token) on the git host so it can no longer push or roll back files in the vault repository.

## IDs, Ordering, and Trust Model

- **IDs and causal ordering:** After `pnpm sync init`, new notes receive device-scoped IDs (`m-<dev4>-<n>` / `t-<dev4>-<n>`). Legacy `m<n>`/`t<n>` notes stay untouched locally and map cleanly on export (and keep their mapping across `--new-device` re-keying while unpushed notes are re-homed). Ops carry a Hybrid Logical Clock (`hlc`); replay applies adds first, then ops by clock with per-field last-writer-wins (deletes beat normal concurrent edits, while compensating undo ops can revive deleted notes; remote clocks are clamped to `now + 24 h`). `personalization.json`, per-agent personas, and `instructions.md` converge via per-artifact HLC/LWW, and overlapping consolidations guard against text loss with base/keeper text hashes.
- **Trusted:** Your own `full` devices.
- **Not trusted:** The git host (sees ciphertext and signed metadata only), `receive` devices (cannot write), revoked devices, and the network.
- **Content risk:** Memory extraction can capture injected text from web pages or tool output, so instruction-like text arriving through sync is quarantined into `memory/inbox.jsonl`.
- **Not hidden by E2EE:** The git host still observes device IDs, batch sizes, and push timing; LLM providers still see prompts and code on each machine.
