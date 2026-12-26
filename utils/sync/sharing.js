/** Shared note projection and publication boundaries. */
import { isTaskDigest, normalizeInput } from '../memory/store.js';

/** Publication is a historical fact, independent of today's repo allowlist.
 * @param {import('../memory/store.js').Op} op Already pushed or received. */
export function publishedNoteId(op) {
  if (
    op.op === 'add' &&
    (op.note?.scope !== 'machine' || isTaskDigest(op.note))
  )
    return typeof op.note?.id === 'string' ? op.note.id : undefined;
  if (
    op.op === 'update' &&
    (op.republished || op.set?.scope === 'user' || op.set?.scope === 'repo')
  )
    return op.id;
}

/**
 * A note may alternate between private and shared many times. Check the
 * scope at the time of each edit, even when a single push covers all of them.
 * @param {import('../memory/store.js').Op[]} ops
 * @param {(name:string|null,hash:string|null)=>boolean} allowed
 * @param {(index:number)=>boolean} published
 */
export function sharingHistory(ops, allowed, published) {
  const privateIds = new Set();
  const hidden = new Set();
  const promotions = new Set();
  // A late reader never had a deleted note. Its original author may need
  // to supply a new base after a peer undo or a conditional delete losing
  // its precondition to an earlier, offline edit.
  const recoveries = new Map();
  const repos = new Map();
  for (const op of ops) {
    const id = op.op === 'add' ? op.note?.id : op.id;
    if (privateIds.has(id) && op.syncedAt) continue;
    const fields = op.op === 'add' ? op.note : op.set;
    const scope = fields?.scope;
    if (scope === 'repo' || repos.has(id)) {
      const prior = repos.get(id);
      const name = fields?.repo ?? prior?.name ?? null;
      const hash =
        fields?.repoHash === undefined && name === prior?.name
          ? prior.hash
          : (fields?.repoHash ?? null);
      if (scope && scope !== 'repo') repos.delete(id);
      else repos.set(id, { name, hash });
    }
    if (scope === 'machine' && !isTaskDigest(op.note)) privateIds.add(id);
    const repo = repos.get(id);
    if (repo && !allowed(repo.name, repo.hash)) privateIds.add(id);
    else if ((scope === 'user' || repo) && privateIds.delete(id))
      promotions.add(op);
    if (privateIds.has(id)) hidden.add(op);
    if (
      op.op === 'delete' ||
      (op.op === 'restore' && op.undelete) ||
      op.republished
    ) {
      recoveries.delete(id);
      if (
        (op.op === 'delete' && op.source?.via === 'consolidate') ||
        ((op.op === 'restore' || op.republished) && op.syncedAt)
      )
        recoveries.set(id, op);
    }
  }
  // An approved replacement supersedes all earlier unsent drafts, even
  // if the repository containing them becomes eligible on a later push.
  const replaced = new Set();
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.syncedAt) continue;
    const id = op.op === 'add' ? op.note?.id : op.id;
    if (!id) continue;
    if (replaced.has(id) && !published(i)) hidden.add(op);
    if (!hidden.has(op) && (op.republished || promotions.has(op)))
      replaced.add(id);
  }
  return { hidden, promotions, recoveries, privateIds };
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
