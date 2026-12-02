/**
 * `pnpm memory undo`: revert the last job that changed the store (an
 * extraction run, a consolidation, an import, or a persona compaction)
 * from the snapshot it took
 * just before (snapshot.js), newest first, one job per call.
 *
 * Restoring the snapshot alone would also drop what was saved after the
 * job, so the log becomes the snapshot's log plus every later op except the
 * job's own (they carry the job's time) and ops on notes the job created.
 * When the job replaced the log (`import --replace`), later ops cannot be
 * kept and are counted as lost. Only the files the job could change are put
 * back: for an import, the settings, persona.md, instructions.md and any
 * per-agent personas the import changed; for compaction, the relevant persona;
 * for a consolidation the profile; an extraction changes notes only. The
 * state before the undo is kept as an `undo` snapshot,
 * which undo itself never picks.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { computeLogOpIds, readSyncUndoContext } from '../sync/vault.js';
import { formatLocal } from '../task/markdown.js';
import { readIfExists, withLock, writeFileAtomic } from '../task/store.js';
import { refreshAfterWrite } from './context.js';
import { PERSONA_KEYS, agentPersonaFile } from './personalize.js';
import {
  AGENTS_LOCAL_FILE,
  INSTRUCTIONS_FILE,
  legacyInstructionsFile,
} from './render.js';
import {
  SNAPSHOTS_DIR,
  SNAPSHOT_FILES,
  listSnapshots,
  markUndone,
  snapshotDir,
  takeSnapshot,
} from './snapshot.js';
import {
  CACHE_DIR,
  EDITABLE,
  LOG_FILE,
  MEMORY_DIR,
  NOTES_CACHE_FILE,
  compareHlc,
  maxHlcFromOps,
  memoryDir,
  nextHlc,
  parseLog,
  replay,
} from './store.js';

/**
 * The files each job may change, put back as they were. A file the job
 * created is removed, except the user's own (instructions.md, persona.md).
 */
const PERSONALIZATION_FILES = [
  `${MEMORY_DIR}/personalization.json`,
  `${MEMORY_DIR}/persona.md`,
  `${MEMORY_DIR}/${INSTRUCTIONS_FILE}`,
];
const RESTORED = {
  import: PERSONALIZATION_FILES,
  sync: PERSONALIZATION_FILES,
  // The core is rendered again below so later edits outside it survive.
  compact: PERSONALIZATION_FILES.slice(0, 2),
  consolidate: [`${MEMORY_DIR}/profile.md`],
  // A kyoten agent's persona (compaction or reset): its file alone.
  ...Object.fromEntries(
    PERSONA_KEYS.map((key) => [
      `persona-${key}`,
      [`${MEMORY_DIR}/${agentPersonaFile(key)}`],
    ])
  ),
};
const INSTRUCTIONS = `${MEMORY_DIR}/${INSTRUCTIONS_FILE}`;
const NEVER_REMOVED = [INSTRUCTIONS, `${MEMORY_DIR}/persona.md`];
const JOBS = {
  extract: 'extraction',
  consolidate: 'consolidation',
  import: 'import',
  sync: 'sync pull',
  compact: 'persona compaction',
  ...Object.fromEntries(
    PERSONA_KEYS.map((key) => [`persona-${key}`, `${key} persona change`])
  ),
};

/**
 * @typedef {import('./snapshot.js').SnapshotMeta} SnapshotMeta
 * @typedef {{ snapshot: SnapshotMeta, log: string, undone: number, kept: number, lost: number }} UndoPlan
 * @typedef {UndoPlan & { backup: string | null, warnings: string[] }} UndoResult
 */

/**
 * Analyze what undoing the newest job would change, including the indices of
 * ops removed from `current` so sync-enabled `full` machines can detect
 * already-pushed or synced ops and emit compensating ops instead of silently
 * rewriting local history.
 *
 * @param {string} rootDir
 */
function analyzeUndo(rootDir) {
  const snapshots = listSnapshots(rootDir);
  const snapshot = snapshots.find(
    (meta) => meta.reason !== 'undo' && !meta.undone
  );
  if (!snapshot) return null;
  const undoneSnapshots = snapshots.filter(
    (meta) => meta.reason !== 'undo' && Boolean(meta.undone)
  );
  const undoneSnapshotIds = new Set(undoneSnapshots.map((meta) => meta.id));
  const before =
    readIfExists(
      path.join(snapshotDir(rootDir, snapshot.id), MEMORY_DIR, LOG_FILE)
    ) ?? '';
  const current = readIfExists(path.join(memoryDir(rootDir), LOG_FILE)) ?? '';
  const appended = current.startsWith(before);
  const beforeOps = appended ? parseLog(before).ops : [];
  const { ops } = parseLog(appended ? current.slice(before.length) : current);
  if (snapshot.reason === 'compact' || snapshot.reason.startsWith('persona-')) {
    // A compaction has no note operations, even at the snapshot's time.
    return {
      plan: { snapshot, log: current, undone: 0, kept: ops.length, lost: 0 },
      current,
      currentOps: [...beforeOps, ...ops],
      removedIndices: /** @type {number[]} */ ([]),
    };
  }
  /** @param {import('./store.js').Op} op */
  const target = (op) => (op.op === 'add' ? op.note?.id : op.id);
  /** @param {import('./store.js').Op} op @param {SnapshotMeta} meta */
  const fromSnapshot = (op, meta) =>
    meta.reason === 'sync' ? op.syncedAt === meta.at : op.at === meta.at;
  /** @param {import('./store.js').Op} op */
  const fromJob = (op) => fromSnapshot(op, snapshot);
  /** @param {import('./store.js').Op} op */
  const fromAlreadyUndone = (op) =>
    (typeof op.undoSnapshot === 'string' &&
      undoneSnapshotIds.has(op.undoSnapshot)) ||
    undoneSnapshots.some((meta) => fromSnapshot(op, meta));
  const undoneCreated = new Set(
    ops
      .filter(
        (op) =>
          op.op === 'add' &&
          undoneSnapshots.some((meta) => fromSnapshot(op, meta))
      )
      .map(target)
  );
  const created = new Set(
    ops.filter((op) => fromJob(op) && op.op === 'add').map(target)
  );
  /** @type {import('./store.js').Op[]} */
  const kept = [];
  /** @type {number[]} */
  const removedIndices = [];
  let undone = 0;
  let lost = 0;
  ops.forEach((op, idx) => {
    const absIdx = appended ? beforeOps.length + idx : idx;
    if (fromJob(op)) {
      undone += 1;
      removedIndices.push(absIdx);
    } else if (
      appended &&
      (fromAlreadyUndone(op) || undoneCreated.has(target(op)))
    ) {
      // Already cancelled by a prior compensating undo; exclude from target replay
      // while still tracking it as removed from `plan.log` so unpushed compensating
      // ops are never erased by a log rewrite.
      removedIndices.push(absIdx);
    } else if (appended && !created.has(target(op))) {
      kept.push(op);
    } else {
      lost += 1;
      removedIndices.push(absIdx);
    }
  });
  return {
    plan: {
      snapshot,
      log: before + kept.map((op) => `${JSON.stringify(op)}\n`).join(''),
      undone,
      kept: kept.length,
      lost,
    },
    current,
    currentOps: appended ? [...beforeOps, ...ops] : ops,
    removedIndices,
  };
}

/**
 * Build append-only compensating ops that transform `currentOps`'s replayed
 * state into `targetOps`'s replayed state with strictly newer HLCs so undo
 * propagates across E2EE sync peers.
 *
 * @param {{
 *   currentOps: import('./store.js').Op[],
 *   targetOps: import('./store.js').Op[],
 *   deviceId: string,
 *   lastHlc: string | null,
 *   now: Date,
 *   undoSnapshot: string,
 * }} params
 * @returns {import('./store.js').Op[]}
 */
function buildCompensatingOps({
  currentOps,
  targetOps,
  deviceId,
  lastHlc,
  now,
  undoSnapshot,
}) {
  const currentNotes = new Map(
    replay(currentOps).notes.map((note) => [note.id, note])
  );
  const targetNotes = new Map(
    replay(targetOps).notes.map((note) => [note.id, note])
  );
  const logMax = maxHlcFromOps(currentOps);
  let hlc =
    logMax && (!lastHlc || compareHlc(logMax, lastHlc) > 0) ? logMax : lastHlc;
  const at = now.toISOString();
  const nowMs = now.getTime();
  const stamp = () => {
    hlc = nextHlc(hlc, nowMs, deviceId);
    return {
      at,
      opId: `${deviceId}-${nowMs}-${crypto.randomUUID().slice(0, 8)}`,
      device: deviceId,
      hlc,
      undoSnapshot,
    };
  };

  /** @type {import('./store.js').Op[]} */
  const compensating = [];
  const allIds = new Set([...currentNotes.keys(), ...targetNotes.keys()]);
  for (const id of allIds) {
    const cur = currentNotes.get(id);
    const tgt = targetNotes.get(id);
    if (!tgt) {
      if (cur && cur.status !== 'deleted') {
        compensating.push({
          op: 'delete',
          id,
          ...stamp(),
          why: 'reverted by memory undo',
          source: { via: 'user' },
        });
      }
      continue;
    }
    if (!cur) {
      if (tgt.status !== 'deleted') {
        compensating.push({
          op: 'add',
          ...stamp(),
          note: {
            id: tgt.id,
            text: tgt.text,
            scope: tgt.scope,
            repo: tgt.repo,
            ...(tgt.repoHash ? { repoHash: tgt.repoHash } : {}),
            type: tgt.type,
            tags: tgt.tags,
            ...(tgt.cues !== undefined ? { cues: tgt.cues } : {}),
            triggers: tgt.triggers,
            ...(tgt.triggerMode !== undefined
              ? { triggerMode: tgt.triggerMode }
              : {}),
            source: tgt.source,
            pinned: tgt.pinned,
            supersedes: tgt.supersedes,
            ...(tgt.checked === null ? { checked: null } : {}),
            ...(tgt.archived !== undefined ? { archived: tgt.archived } : {}),
          },
        });
      }
      continue;
    }
    if (cur.status === 'deleted' && tgt.status === 'deleted') continue;
    if (cur.status !== 'deleted' && tgt.status === 'deleted') {
      compensating.push({
        op: 'delete',
        id,
        ...stamp(),
        why: tgt.why || 'reverted by memory undo',
        source: { via: 'user' },
      });
      continue;
    }
    // Sync peers refuse demoting a shared note to `machine` scope; delete it instead.
    if (cur.scope !== 'machine' && tgt.scope === 'machine') {
      compensating.push({
        op: 'delete',
        id,
        ...stamp(),
        why: 'reverted to machine-local scope by memory undo',
        source: { via: 'user' },
      });
      continue;
    }
    if (cur.status === 'deleted') {
      compensating.push({
        op: 'restore',
        id,
        ...stamp(),
        undelete: true,
      });
    } else if (cur.status === 'archived' && tgt.status === 'active') {
      compensating.push({
        op: 'restore',
        id,
        ...stamp(),
      });
    }
    /** @type {Record<string, unknown>} */
    const diff = {};
    for (const key of EDITABLE) {
      const cVal = cur[/** @type {keyof typeof cur} */ (key)];
      const tVal = tgt[/** @type {keyof typeof tgt} */ (key)];
      if (JSON.stringify(cVal) === JSON.stringify(tVal)) continue;
      if (key === 'cues') {
        diff.cues = tgt.cues ?? [];
      } else if (key === 'triggerMode') {
        diff.triggerMode = tgt.triggerMode ?? 'inject';
      } else if (key === 'repoHash') {
        diff.repoHash = tgt.scope === 'repo' ? (tgt.repoHash ?? null) : null;
      } else {
        diff[key] = tVal;
      }
    }
    if (Object.keys(diff).length > 0) {
      compensating.push({
        op: 'update',
        id,
        ...stamp(),
        set: diff,
        source: { via: 'user' },
      });
    }
    if (cur.pinned !== tgt.pinned) {
      compensating.push({
        op: 'pin',
        id,
        ...stamp(),
        pinned: tgt.pinned,
      });
    }
    if (cur.status !== 'archived' && tgt.status === 'archived') {
      compensating.push({
        op: 'archive',
        id,
        ...stamp(),
      });
    }
  }
  return compensating;
}

/**
 * What undoing the newest job would do; writes nothing.
 *
 * @param {string} rootDir
 * @returns {UndoPlan | null} null when there is nothing to undo
 */
export function planUndo(rootDir) {
  return analyzeUndo(rootDir)?.plan ?? null;
}

/**
 * Undo the newest job (see the module comment).
 *
 * @param {string} rootDir the checkout that holds memory/
 * @param {{ now?: Date, dryRun?: boolean }} [options]
 * @returns {UndoResult | null} null when there is nothing to undo
 */
export function undoLast(rootDir, { now = new Date(), dryRun = false } = {}) {
  const dir = memoryDir(rootDir);
  if (!fs.existsSync(dir)) return null;
  const result = withLock(
    dir,
    () => {
      const analyzed = analyzeUndo(rootDir);
      const plan = analyzed?.plan ?? null;
      if (!analyzed || !plan || dryRun)
        return plan && { ...plan, backup: null, warnings: [] };
      const from = snapshotDir(rootDir, plan.snapshot.id);
      const restoreTargets = Array.isArray(plan.snapshot.changedFiles)
        ? plan.snapshot.changedFiles.filter((file) =>
            SNAPSHOT_FILES.includes(file)
          )
        : [
            ...(RESTORED[
              /** @type {keyof typeof RESTORED} */ (plan.snapshot.reason)
            ] ?? []),
            ...((plan.snapshot.reason === 'import' ||
              plan.snapshot.reason === 'sync') &&
            Array.isArray(plan.snapshot.importedPersonas)
              ? PERSONA_KEYS.filter((key) =>
                  /** @type {string[]} */ (
                    plan.snapshot.importedPersonas
                  ).includes(key)
                ).map((key) => `${MEMORY_DIR}/${agentPersonaFile(key)}`)
              : []),
          ];
      // Read what to put back before the backup snapshot may prune old ones.
      const restore = restoreTargets.map((file) => ({
        file,
        content: plan.snapshot.files.includes(file)
          ? fs.readFileSync(path.join(from, file))
          : file === INSTRUCTIONS &&
              plan.snapshot.files.includes(AGENTS_LOCAL_FILE)
            ? // A snapshot from an older kyoten kept them in AGENTS.local.md.
              legacyInstructionsFile(
                fs.readFileSync(path.join(from, AGENTS_LOCAL_FILE), 'utf-8')
              )
            : null,
      }));
      const backup = takeSnapshot(rootDir, {
        reason: 'undo',
        now,
        detail: `before undoing ${plan.snapshot.id}`,
      }).id;

      let nextLog = plan.log;
      const syncCtx = readSyncUndoContext(rootDir);
      if (syncCtx && analyzed.removedIndices.length > 0) {
        const opIds = computeLogOpIds(analyzed.currentOps, syncCtx.deviceId);
        const pushedSet = new Set(
          Array.isArray(syncCtx.pushedOpIds)
            ? syncCtx.pushedOpIds
            : opIds.slice(0, syncCtx.pushedLogOps)
        );
        const touchesSyncedHistory = analyzed.removedIndices.some(
          (idx) =>
            typeof analyzed.currentOps[idx]?.syncedAt === 'string' ||
            typeof analyzed.currentOps[idx]?.undoSnapshot === 'string' ||
            pushedSet.has(opIds[idx])
        );
        if (touchesSyncedHistory) {
          const compensating = buildCompensatingOps({
            currentOps: analyzed.currentOps,
            targetOps: parseLog(plan.log).ops,
            deviceId: syncCtx.deviceId,
            lastHlc: syncCtx.lastHlc,
            now,
            undoSnapshot: plan.snapshot.id,
          });
          const sep =
            analyzed.current && !analyzed.current.endsWith('\n') ? '\n' : '';
          nextLog =
            analyzed.current +
            sep +
            compensating.map((op) => `${JSON.stringify(op)}\n`).join('');
        }
      }
      writeFileAtomic(path.join(dir, LOG_FILE), nextLog);
      for (const { file, content } of restore) {
        const target = path.join(rootDir, file);
        if (content !== null) writeFileAtomic(target, content);
        else if (
          plan.snapshot.reason === 'compact' ||
          plan.snapshot.reason.startsWith('persona-') ||
          !NEVER_REMOVED.includes(file)
        ) {
          fs.rmSync(target, { force: true });
        }
      }
      fs.rmSync(path.join(dir, CACHE_DIR, NOTES_CACHE_FILE), { force: true });
      markUndone(rootDir, plan.snapshot.id, now);
      return { ...plan, backup, warnings: /** @type {string[]} */ ([]) };
    },
    { label: 'Memory' }
  );
  if (result?.backup) result.warnings.push(...refreshAfterWrite(rootDir));
  return result;
}

/**
 * @param {number} n
 * @param {string} one
 * @param {string} many
 */
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {UndoResult | null} result
 * @returns {string[]}
 */
export function formatUndo(result) {
  if (!result) {
    return [
      'Nothing to undo: no extraction, consolidation, import, or persona compaction left to revert.',
    ];
  }
  const { snapshot, undone, kept, lost, backup } = result;
  const job =
    JOBS[/** @type {keyof typeof JOBS} */ (snapshot.reason)] ?? snapshot.reason;
  const when = formatLocal(new Date(snapshot.at), { withTime: true });
  const what = `the ${job} of ${when}${snapshot.detail ? ` (${snapshot.detail})` : ''}`;
  const parts = [
    count(undone, 'change reverted', 'changes reverted'),
    count(kept, 'later change kept', 'later changes kept'),
    ...(lost > 0
      ? [
          `${count(lost, 'later change lost', 'later changes lost')} (${lost === 1 ? 'it touched a note' : 'they touched notes'} the job created, or the store was replaced)`,
        ]
      : []),
  ].join('; ');
  if (backup === null) {
    return [`Would undo ${what}: ${parts}. Nothing was changed.`];
  }
  return [
    `Undid ${what}: ${parts}.`,
    `The state before the undo: ${MEMORY_DIR}/${SNAPSHOTS_DIR}/${backup}`,
    ...result.warnings.map((warning) => `Warning: ${warning}`),
  ];
}
