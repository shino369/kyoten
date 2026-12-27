# Memory Sync (`pnpm sync`)

`pnpm sync` keeps your personal agent consistent across machines through a private Git repository you own. Vault batches use Node.js native `node:crypto` for end-to-end encryption and signatures. Sync is off by default. Optional phone approval uses SimpleWebAuthn and local QR tools.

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

Use [phone passkey approval](#phone-passkey-approval) to join with a QR code and Git read access. For manual enrollment, follow the steps below.

On the joining machine, pin the vault root using `--root-fingerprint` or `--root-key` from `pnpm sync root show` (detected MDM enrollment automatically defaults `--mode` to `receive`):

```bash
pnpm sync init --vault https://github.com/<you>/kyoten-vault.git --name work-mac --mode receive --root-fingerprint <16-hex-from-owner>
```

On the full vault owner, pull first and publish any changes you want to share **before** enrolling the new device. Review the push preview before proceeding. Copy only the joining machine's `memory/sync/device-pub.json` to the owner and confirm the public keys and device identity with the person adding it. Enrollment defaults to `receive`. Choose `--mode full` only for trusted personal machines.

```bash
pnpm sync pull
pnpm sync push --dry-run
pnpm sync push
pnpm sync device add --pubkey /path/to/device-pub.json --mode receive --with-current
```

Then pull on the joining machine:

```bash
pnpm sync pull --dry-run
pnpm sync pull
```

Use `--with-current` to include the owner's current shared notes and settings in the same vault commit as enrollment. Omitting it keeps the original behavior of sharing future batches only. Update the owner and joining device before using this feature. Older readers can advance past a snapshot they do not understand.

### Repair an already enrolled device

If the original add was inaccessible, later edits can have a missing target. On the owner, pull and finish any pending push, then preview and send a fresh snapshot to the active device ID shown by `pnpm sync device list`.

```bash
pnpm sync device seed <device-id> --dry-run
pnpm sync device seed <device-id>
```

Run `pnpm sync pull` on the recipient. This fills missing notes with their original IDs. Existing notes, including local deletions, are preserved. Repeating a seed does not create duplicates. Settings retain their published clocks and follow the usual conflict and quarantine checks. If the owner never received a note, it cannot supply that note. A seed cannot undo conflicting edits already made on a receiver.

The owner signs a current-state snapshot and encrypts it to that device alone. The original encrypted history and its recipient lists stay intact. The snapshot includes eligible notes, including archived notes, allowed task digests and notes already accepted from a now-retired device. The owner still rejects unreceived batches from revoked devices. The snapshot excludes deleted notes, prior versions, ordinary machine notes, the free-form profile, and repositories outside the owner's current allowlist. The snapshot is based on the owner's locally known, published state. Review sharing scopes on all full devices first. A change still private to another computer cannot be inferred by the owner.

Normal future pushes continue to share changes with all active devices. Receive mode restricts writing. It does not limit the categories that a recipient can decrypt. A pull shows how many batches were addressed elsewhere, how many operations were skipped, and how many of those had missing targets. A dry run counts candidate operations before the final store checks.

If the owner's local vault has uncommitted changes or commits missing from the remote, snapshot publication stops before it updates the registry or advances the sync cursor. Resolve the pending changes or failed push in the vault checkout before retrying.

### Changes after enrollment

- Switching a note to `machine` keeps subsequent drafts local. It cannot retract copies already shared. When the note returns to a shared scope or moves out of a repository, the publication includes its pin and archive state, cues and blocking triggers. It supersedes earlier offline deletions under the same ID. Later edits and deletions still apply.
- Re-enabling repository sharing does not publish drafts superseded by an approved replacement. If a replacement goes into quarantine, its pin and restore actions stay unapplied too. Upgrade all devices before relying on these re-publication rules.
- A snapshot preserves the clocks of individual fields and the preconditions of consolidated text. An earlier offline correction can still invalidate a merge. An explicit pin wins against concurrent automatic archival.
- If undo or a late correction brings back a previously deleted note, the device that owns the note ID can supply its current contents on its next push. For an undo performed elsewhere, let the original device pull and push. If it is unavailable, an active owner that has the restored note can use `device seed` to fill a missing ID.

## Phone passkey approval

This optional path replaces copying `device-pub.json` by hand. A phone approves a specific
request on the owner's private HTTPS page. The **main PC** holds the vault signing key
and updates the signed registry. The **new PC** creates its own keys. The **phone** gets
the request details and uses WebAuthn. It does not join the vault or receive any notes.

| Computer or phone | Needs access to                            | Does                                             |
| ----------------- | ------------------------------------------ | ------------------------------------------------ |
| Main PC           | Git read/write and the private tailnet     | Runs the approval page and signs enrollment      |
| Phone             | The main PC's Tailscale Serve HTTPS origin | Scans a request and verifies the user            |
| New PC, QR path   | Git read access only for enrollment        | Displays a QR code and polls the signed registry |

Use this path only where your organization permits the vault, its contents and QR transfer.
**Transport and permission are independent.** A corporate PC can use the QR path without
Tailscale or Git write access. `receive` prevents publishing, but still allows reading future
shared batches. A device granted `full` also needs independent Git write permission to push.
Pairing never grants repository access or transfers Git credentials.

### Set up the main PC and phone once

1. Use a full owner with a current, clean vault checkout. Pull, preview and publish any
   intended changes first. Keep a root backup offline. Install workspace dependencies
   with `pnpm install --frozen-lockfile`.
2. Choose an unused HTTPS port on a private [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)
   host. Restrict tailnet access to trusted clients. Keep this origin dedicated to the approval page.
   Check existing routes with `tailscale serve status` before configuring a reverse proxy.
   For example, run the following on the main PC, using your actual HTTPS origin.

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:8734
pnpm sync pair serve --origin https://main.example.ts.net:9443 --setup
```

3. Scan the **setup QR** in the main PC's terminal with the phone's camera. Verify the
   HTTPS address before opening it. The QR carries the single-use setup code in a URL
   fragment. The page removes the fragment and waits for you to tap **Create passkey**.
   Keep the QR and code private. If the terminal cannot display the QR, open the same
   address manually and enter the setup code. Bookmark only the address without the code.
4. On **Confirm on your PC**, compare the last 10 characters of the passkey ID
   with those on the main PC. Type `YES` on the PC only if they match.
   Complete setup within five minutes. If the phone disconnects, check
   the main PC for `Passkey registered.` before starting over.
5. Keep the owner command running while pairing devices. On subsequent starts use the same
   command without `--setup`. The listener binds to `127.0.0.1` on port 8734 by default.
   Use `--port` to change that internal port and adjust the proxy target. HTTP localhost
   origins are only for testing on one computer. Never use Funnel or publish the service
   to the public internet.

### Pair a new PC without Tailscale

Use **Scan QR code** inside the saved phone page for this second QR. On the new PC run the following command with a Git URL
you independently trust. Keep credentials in the Git credential manager.

```bash
pnpm sync pair --vault https://github.com/OWNER/kyoten-vault.git --name Office --with-current
```

<p align="center">
  <img src="./images/kyoten-pair-computer.png" width="280" alt="Pair a computer screen showing the vault fingerprint and the Scan QR code button" />
  <img src="./images/kyoten-pair-review.png" width="280" alt="Review request for Office showing receive-only access, both fingerprints and the shared memory scope" />
</p>

In this [example from a test vault](https://github.com/shino369/kyoten/releases/tag/v0.4.0),
**Office** requests **Receive only** access to current shared notes and settings plus future
changes. Use the fingerprints shown on your own devices.

1. Enter the 16-digit hexadecimal **vault fingerprint** displayed on the phone when prompted.
   The phone groups digits in fours. Its copy button copies the exact value without spaces.
   This is a public identifier. You can also supply it with `--root-fingerprint`. If a
   different full device is the owner, specify the owner ID from the page with `--owner-id`.
2. Open the local SVG link on the PC. On the phone choose **Scan QR code**, or select an
   image of the code. Decoding runs on the phone. The QR carries public device details
   and a short-lived proof bound to the vault, registry revision, owner and access choices.
3. Compare the computer name, both fingerprints, access and initial sharing scope. Reject
   unexpected requests. Approve the matching one with the registered passkey. The new PC checks
   the signed registry before enabling sync and pulling. Keep the PC clocks synchronized.
4. With the QR path, rejection appears on the phone. Cancel the waiting command on the PC
   with Ctrl+C or let it time out after five minutes. It cannot read unpublished decisions.
   Closing the command alone does not withdraw an already displayed request.

Omitting `--with-current` shares future batches only. The optional snapshot contains current
shared notes and settings and excludes deleted bodies, prior edits and local profiles.
Default access is `receive`. Use `--mode full` only on a trusted personal machine and
confirm the additional permission on the phone.

**Optional direct connection.** If the new PC already has tailnet access, add
`--via https://main.example.ts.net:9443` instead of entering the vault fingerprint.
The exact HTTPS address must already be trusted. Enter the resulting eight-character
code under **Use a direct connection code** on the phone. A short code selects a request.
Approval still requires the passkey. The new PC has one minute to prove that it holds
the device keys. The five-minute approval window starts after this proof. Direct
requests have their own limits so the owner can still scan a QR code.

### Stop, reset and recover

- Stop the listener with Ctrl+C. If you created the example proxy solely for this feature,
  remove that route with `tailscale serve --https=9443 off`. No push service runs on the phone.
- The owner keeps one registered public credential in `memory/sync/approver.json`.
  A standard passkey can sync to other devices. This grants approval to the credential
  and does not guarantee possession of one particular phone. See the
  [WebAuthn verification requirements](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion).
- If you lose access to the phone or change origins, stop the listener, run
  `pnpm sync pair reset --yes` locally on the owner and repeat setup. Reset does not
  revoke devices. Check `pnpm sync device list` and revoke any unwanted devices separately.
- Ctrl+C cancels the local wait on either route. Check the signed device list if the
  owner may have already approved. Cancellation cannot revoke a grant.
- Only one `sync init` or `sync pair` can set up the same workspace at a time.
  An unconfirmed join stays in `off` mode and keeps its device identity for retry.
  If the initial pull fails after enrollment, sync returns to `off`. Fix the pull error
  and check the signed device list before retrying. Check this list after a failed push too.
  If enrollment succeeded, verify the keys and scope, set the granted mode with
  `pnpm sync mode receive` or `pnpm sync mode full` and run `pnpm sync pull`.
  If the registry changed, refresh the owner with `pnpm sync pull` and generate a fresh
  request. Manual device enrollment and offline root recovery remain available.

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
- A receiver builds a profile directly from active user preferences and facts on each render. Pinned notes already have their own section. Machine notes stay local. Manual `pnpm memory consolidate` in receive mode reports the derived view without a model call or edits, even with `--force`. Local edits and automatic merges targeting received notes, and replacement imports over those notes, are blocked. Explicit undo of a pull remains available.
- A full device with no local profile gets the same immediate fallback. Generated profiles carry the local sync device ID. A profile marked for a different device is ignored for display and future rewrites. Older unmarked files remain local until the next rewrite. Full devices keep their usual manual consolidation and recent-run warning.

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
