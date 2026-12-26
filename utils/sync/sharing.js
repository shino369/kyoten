/** Shared note projection and publication boundaries. */
import { isTaskDigest, normalizeInput } from '../memory/store.js';

/**
 * A note may alternate between private and shared many times. Check the
 * scope at the time of each edit, even when a single push covers all of them.
 * @param {import('../memory/store.js').Op[]} ops
 */
export function sharingHistory(ops) {
  const privateIds = new Set();
  const hidden = new Set();
  const promotions = new Set();
  // A late reader never had a deleted note. Its original author may need
  // to supply a new base after a peer undo or a conditional delete losing
  // its precondition to an earlier, offline edit.
  const recoveries = new Map();
  for (const op of ops) {
    const id = op.op === 'add' ? op.note?.id : op.id;
    const scope = op.op === 'add' ? op.note?.scope : op.set?.scope;
    if (scope === 'machine' && !isTaskDigest(op.note)) privateIds.add(id);
    if ((scope === 'user' || scope === 'repo') && privateIds.delete(id))
      promotions.add(op);
    if (privateIds.has(id)) hidden.add(op);
    if (op.op === 'delete' || (op.op === 'restore' && op.undelete)) {
      recoveries.delete(id);
      if (
        (op.op === 'delete' && op.source?.via === 'consolidate') ||
        (op.op === 'restore' && op.syncedAt)
      )
        recoveries.set(id, op);
    }
  }
  return { hidden, promotions, recoveries };
}

/**
 * Never send a stored note object wholesale. This allowlist is the same
 * for a new recipient, a promoted note and a newly restored note.
 * @param {import('../memory/store.js').Note} note
 * @param {string} id
 * @param {string|null} [repoHash]
 */
export function sharedFields(note, id, repoHash) {
  const { unchecked, ...fields } = normalizeInput({
    ...note,
    unchecked: note.checked === null,
  });
  return {
    ...fields,
    id,
    ...(unchecked ? { checked: null } : {}),
    ...(note.scope === 'repo' && repoHash ? { repoHash } : {}),
  };
}

/** Fields that can have changed while private, including cleared values.
 * @param {ReturnType<typeof sharedFields>} note */
export function republishedFields(note) {
  return {
    scope: note.scope,
    repo: note.repo,
    repoHash: note.repoHash ?? null,
    text: note.text,
    type: note.type,
    tags: note.tags,
    triggers: note.triggers,
    cues: note.cues ?? [],
    triggerMode: note.triggerMode ?? 'inject',
  };
}
