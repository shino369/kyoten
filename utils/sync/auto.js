#!/usr/bin/env node
/**
 * Automatic background sync triggers (design §4.5):
 * - SessionStart: detached background pull (`node utils/sync/auto.js pull`)
 *   when sync is in `full` or `receive` mode.
 * - SessionEnd (via `utils/memory/worker.js`): push after extraction when sync
 *   is in `full` mode and first push has been confirmed.
 *
 * Failures are logged to `memory/sync/auto.log` (secrets redacted) and surfaced
 * once as a single line on the next SessionStart; they never block a session.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTRACT_ENV } from '../memory/extract-env.js';
import { mainCheckout } from '../memory/repo.js';
import { readJsonOrNull } from '../memory/store.js';
import { runIfMain } from '../module-runner.js';
import { redactSecrets } from '../redact.js';
import { writeFileAtomic } from '../task/store.js';
import { ROOT_DIR } from '../workspace-config.js';
import {
  VAULT_LOCKED_RE,
  isFirstPushConfirmed,
  pullSync,
  pushSync,
  readSyncMode,
  syncDir,
} from './vault.js';

export const AUTO_STATUS_FILE = 'auto-status.json';
export const AUTO_LOG_FILE = 'auto.log';
export const AUTO_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'auto.js'
);

/**
 * @typedef {{
 *   action: 'pull' | 'push',
 *   ok: boolean,
 *   message: string,
 *   reason?: 'unconfirmed-first-push',
 *   at: string,
 *   shown: boolean,
 * }} AutoSyncStatus
 */

/** @param {string} rootDir */
const statusPath = (rootDir) => path.join(syncDir(rootDir), AUTO_STATUS_FILE);
/** @param {string} rootDir */
const logPath = (rootDir) => path.join(syncDir(rootDir), AUTO_LOG_FILE);

/** Maximum log line detail length stored in auto.log / auto-status.json. */
const MAX_LOG_MESSAGE_CHARS = 200;

/** @param {string} text */
const oneLine = (text) =>
  redactSecrets(text)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LOG_MESSAGE_CHARS);

/**
 * Read the last automatic sync status record, or null if absent.
 *
 * @param {string} rootDir
 * @returns {AutoSyncStatus | null}
 */
export function readAutoStatus(rootDir) {
  const data = /** @type {any} */ (readJsonOrNull(statusPath(rootDir)));
  if (
    !data ||
    typeof data !== 'object' ||
    (data.action !== 'pull' && data.action !== 'push') ||
    typeof data.ok !== 'boolean' ||
    typeof data.message !== 'string' ||
    typeof data.at !== 'string'
  ) {
    return null;
  }
  return {
    action: data.action,
    ok: data.ok,
    message: data.message,
    ...(data.reason === 'unconfirmed-first-push'
      ? { reason: 'unconfirmed-first-push' }
      : {}),
    at: data.at,
    shown: Boolean(data.shown),
  };
}

/**
 * Append an automatic sync outcome to `memory/sync/auto.log` and record it in
 * `memory/sync/auto-status.json`. Failures are marked `shown: false` so the
 * next SessionStart surfaces a fixed notice once without echoing untrusted text.
 *
 * @param {string} rootDir
 * @param {{ action: 'pull' | 'push', ok: boolean, message: string, reason?: 'unconfirmed-first-push', at?: string }} event
 */
export function logAutoEvent(rootDir, { action, ok, message, reason, at }) {
  const timestamp = at ?? new Date().toISOString();
  const clean = oneLine(message);
  const entry = {
    action,
    ok,
    message: clean,
    ...(reason ? { reason } : {}),
    at: timestamp,
    shown: ok,
  };
  const dir = syncDir(rootDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(logPath(rootDir), `${JSON.stringify(entry)}\n`, 'utf-8');
  if (ok) {
    const prev = readAutoStatus(rootDir);
    if (prev && !prev.ok && !prev.shown) {
      // Preserve an unshown failure notice until the next SessionStart surfaces it.
      return;
    }
  }
  writeFileAtomic(statusPath(rootDir), `${JSON.stringify(entry, null, 2)}\n`);
}

/**
 * Return a fixed single-line notice for the last unshown automatic sync failure
 * (or unconfirmed first push), marking it shown so it appears once. Never echoes
 * vault-controlled or git stderr text into the agent context.
 *
 * @param {string} rootDir
 * @returns {string | null}
 */
export function consumeSyncNotice(rootDir) {
  const mode = readSyncMode(rootDir);
  if (mode !== 'full' && mode !== 'receive') return null;
  const status = readAutoStatus(rootDir);
  if (!status || status.shown || status.ok) return null;
  try {
    writeFileAtomic(
      statusPath(rootDir),
      `${JSON.stringify({ ...status, shown: true }, null, 2)}\n`
    );
  } catch {
    // Best-effort mark; still return the notice without throwing.
  }
  if (status.reason === 'unconfirmed-first-push') {
    return '[Sync] First push needs confirmation. Run: pnpm sync push';
  }
  return `[Sync] Automatic ${status.action} failed. Details: memory/sync/auto.log, or run pnpm sync ${status.action}.`;
}

/**
 * Run a background pull when sync is active (`full` or `receive`). Skips
 * quietly when another sync operation holds the vault lock. Never throws.
 *
 * @param {string} rootDir
 * @param {{ pull?: (rootDir: string, opts?: { now?: Date, lockTimeoutMs?: number }) => any, now?: () => Date }} [deps]
 */
export function runAutoPull(
  rootDir,
  { pull = pullSync, now = () => new Date() } = {}
) {
  const mode = readSyncMode(rootDir);
  if (mode !== 'full' && mode !== 'receive') {
    return { ran: false, ok: true, reason: 'inactive' };
  }
  const timestamp = now();
  try {
    const result = pull(rootDir, { now: timestamp, lockTimeoutMs: 0 });
    logAutoEvent(rootDir, {
      action: 'pull',
      ok: true,
      message: `Pulled ${result?.applied ?? 0} op(s) across ${result?.batchesDecrypted ?? 0} batch(es).`,
      at: timestamp.toISOString(),
    });
    return { ran: true, ok: true, result };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (VAULT_LOCKED_RE.test(msg)) {
      return { ran: false, ok: true, reason: 'locked' };
    }
    logAutoEvent(rootDir, {
      action: 'pull',
      ok: false,
      message: `Auto pull failed: ${msg}`,
      at: timestamp.toISOString(),
    });
    return { ran: true, ok: false, error: oneLine(msg) };
  }
}

/**
 * Run an automatic push when sync is in `full` mode and first push has been
 * confirmed. Never throws.
 *
 * @param {string} rootDir
 * @param {{ push?: (rootDir: string, opts?: { now?: Date, consolidationAt?: string }) => any, now?: () => Date, consolidationAt?: string }} [deps]
 */
export function runAutoPush(
  rootDir,
  { push = pushSync, now = () => new Date(), consolidationAt } = {}
) {
  const mode = readSyncMode(rootDir);
  if (mode !== 'full') {
    return { ran: false, ok: true, reason: mode ?? 'inactive' };
  }
  const timestamp = now();
  if (!isFirstPushConfirmed(rootDir)) {
    logAutoEvent(rootDir, {
      action: 'push',
      ok: false,
      reason: 'unconfirmed-first-push',
      message: 'First push needs confirmation. Run: pnpm sync push',
      at: timestamp.toISOString(),
    });
    return { ran: false, ok: false, reason: 'unconfirmed-first-push' };
  }
  try {
    const result = push(rootDir, {
      now: timestamp,
      ...(consolidationAt ? { consolidationAt } : {}),
    });
    if (result?.pushed) {
      logAutoEvent(rootDir, {
        action: 'push',
        ok: true,
        message: result.batch
          ? `Pushed seq=${result.batch.seq} (${result.batch.ops} op(s)).`
          : 'Pushed shared consolidation record.',
        at: timestamp.toISOString(),
      });
    }
    return { ran: true, ok: true, result };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logAutoEvent(rootDir, {
      action: 'push',
      ok: false,
      message: `Auto push failed: ${msg}`,
      at: timestamp.toISOString(),
    });
    return { ran: true, ok: false, error: oneLine(msg) };
  }
}

/**
 * Start a detached background pull process so SessionStart never blocks.
 *
 * @param {{ rootDir: string, env?: NodeJS.ProcessEnv, spawn?: typeof nodeSpawn, execPath?: string }} options
 */
export function kickSyncPull({
  rootDir,
  env = process.env,
  spawn = nodeSpawn,
  execPath = process.execPath,
}) {
  const child = spawn(execPath, [AUTO_SCRIPT, 'pull'], {
    cwd: rootDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...env, [EXTRACT_ENV]: '1' },
  });
  child.on('error', () => {});
  child.unref();
}

/* c8 ignore start - detached background CLI entry; runAutoPull/runAutoPush are tested */
function main() {
  try {
    const action = process.argv[2];
    const rootDir = mainCheckout(ROOT_DIR);
    if (action === 'pull') runAutoPull(rootDir);
    else if (action === 'push') runAutoPush(rootDir);
  } catch {
    // Detached fail-open: never surface unhandled errors.
  }
  process.exit(0);
}

runIfMain(import.meta.url, main);
/* c8 ignore stop */
