#!/usr/bin/env node
/**
 * The detached worker that memory hooks start (queue.js kickWorker): it
 * extracts the queued sessions (extract.js), then consolidates when that is
 * due (consolidate.js), each under the worker lock, and exits.
 */
import { runIfMain } from '../module-runner.js';
import { runAutoPull, runAutoPush } from '../sync/auto.js';
import { readSyncMode } from '../sync/vault.js';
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
  const syncMode = readSyncMode(deps.rootDir);
  /** @type {import('./extract.js').Run | null} */
  let consolidated = null;
  let pushedAfterConsolidation = false;

  if (consolidationDue(deps.rootDir, { now: deps.now() })) {
    let stillDue = true;
    if (syncMode === 'full') {
      let pullOk = true;
      try {
        const pullRes = deps.syncPull
          ? deps.syncPull()
          : runAutoPull(deps.rootDir, { now: deps.now });
        if (
          pullRes &&
          typeof pullRes === 'object' &&
          'ok' in pullRes &&
          pullRes.ok === false
        ) {
          pullOk = false;
        }
      } catch {
        pullOk = false;
      }
      // Enforce "pull first" (design §4.6): skip automatic consolidation if pull failed.
      stillDue =
        pullOk && Boolean(consolidationDue(deps.rootDir, { now: deps.now() }));
    }
    if (stillDue) {
      consolidated = consolidateLocked(deps);
      if (
        syncMode === 'full' &&
        consolidated &&
        (consolidated.status === 'consolidated' ||
          consolidated.status === 'nothing')
      ) {
        pushedAfterConsolidation = true;
        try {
          const opts =
            typeof consolidated.at === 'string'
              ? { consolidationAt: consolidated.at }
              : undefined;
          if (deps.syncPush) deps.syncPush(opts);
          else runAutoPush(deps.rootDir, { now: deps.now, ...opts });
        } catch {
          // Push failure is logged and retried later; never crash the worker.
        }
      }
    }
  }

  // Automatic push after extraction at SessionEnd in `full` sync mode.
  if (syncMode === 'full' && !pushedAfterConsolidation) {
    try {
      if (deps.syncPush) deps.syncPush();
      else runAutoPush(deps.rootDir, { now: deps.now });
    } catch {
      // Push failure is logged and never crashes the worker.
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
