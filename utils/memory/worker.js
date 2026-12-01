#!/usr/bin/env node
/**
 * The detached worker that memory hooks start (queue.js kickWorker): it
 * extracts the queued sessions (extract.js), then consolidates when that is
 * due (consolidate.js), each under the worker lock, and exits.
 */
import { runIfMain } from '../module-runner.js';
import { pullSync, pushSync, readSyncMode } from '../sync/vault.js';
import { consolidateLocked, consolidationDue } from './consolidate.js';
import { defaultExtractDeps, runWorker } from './extract.js';

/**
 * @typedef {import('./extract.js').ExtractDeps & {
 *   syncPull?: () => unknown,
 *   syncPush?: (opts?: { consolidationAt?: string }) => unknown,
 * }} WorkerDeps
 */

/**
 * @param {WorkerDeps} deps
 * @returns {import('./extract.js').Run[] | null} null while another worker runs
 */
export function work(deps) {
  const runs = runWorker(deps);
  if (runs === null) return null;
  if (!consolidationDue(deps.rootDir, { now: deps.now() })) return runs;
  const syncMode = readSyncMode(deps.rootDir);
  if (syncMode === 'full') {
    try {
      if (deps.syncPull) deps.syncPull();
      else pullSync(deps.rootDir, { now: deps.now() });
    } catch {
      // Pull failure must never crash the detached worker; continue best-effort.
    }
    if (!consolidationDue(deps.rootDir, { now: deps.now() })) return runs;
  }
  const consolidated = consolidateLocked(deps);
  if (
    syncMode === 'full' &&
    consolidated &&
    (consolidated.status === 'consolidated' ||
      consolidated.status === 'nothing')
  ) {
    try {
      const opts =
        typeof consolidated.at === 'string'
          ? { consolidationAt: consolidated.at }
          : undefined;
      if (deps.syncPush) deps.syncPush(opts);
      else pushSync(deps.rootDir, { now: deps.now(), ...opts });
    } catch {
      // Push failure is retried later; never crash the worker.
    }
  }
  return [...runs, consolidated].filter((run) => run !== null);
}

/* c8 ignore start - the detached entry point; work is tested */
function main() {
  try {
    work(defaultExtractDeps());
  } catch {
    // Detached, with nobody to tell: the queue keeps its entries for the
    // next session's catch-up.
  }
  process.exit(0);
}
/* c8 ignore stop */

runIfMain(import.meta.url, main);
