import fs from 'node:fs';
import path from 'node:path';
import {
  addNote,
  checkNote,
  updateNote,
  deleteNote,
  setPinned,
  archiveNote,
  restoreNote,
  loadNotes,
  compareNoteIds,
  readLog,
  memoryDir,
} from '../../memory/store.js';
import { takeSnapshot } from '../../memory/snapshot.js';
import { undoLast } from '../../memory/undo.js';
import {
  readPersonalization,
  writePersonalization,
} from '../../memory/personalize.js';
import {
  initSync,
  addSyncRepo,
  removeSyncRepo,
  pushSync,
  pullSync,
  enrollDevice,
  syncStatus,
} from '../vault.js';
import {
  makeBareVault,
  makeWorkspace,
  useVaultTmp,
  TIMEOUT,
} from './support/vault.js';

useVaultTmp();
const at = (/** @type {number} */ hour) => new Date(Date.UTC(2025, 0, 1, hour));
// Seed adds are ordered by their latest clock. Compare complete records by
// ID, since the original creation order is not part of the replica contract.
const notes = (/** @type {string} */ root) =>
  loadNotes(memoryDir(root)).notes.sort((a, b) => compareNoteIds(a.id, b.id));

function fixture() {
  const vault = makeBareVault();
  const owner = makeWorkspace('owner');
  const init = initSync(owner, {
    vault,
    bootstrap: true,
    mode: 'full',
    name: 'owner',
  });
  const join = (
    /** @type {string} */ name,
    mode = 'receive',
    withCurrent = true
  ) => {
    const root = makeWorkspace(name);
    const info = initSync(root, {
      vault,
      mode,
      name,
      rootPublicKey: init.rootPublicKey,
    });
    enrollDevice(owner, { pubkey: info.publicDevice, mode, withCurrent });
    return root;
  };
  const dir = memoryDir(owner);
  const add = (/** @type {string} */ text, scope = 'user') =>
    addNote(dir, { text, scope, type: 'fact' }, { merge: false, now: at(1) })
      .note.id;
  return { owner, dir, join, add };
}

describe('review regressions', { timeout: TIMEOUT }, () => {
  test('a pending replacement hides superseded drafts even if the repo is allowed again before push', () => {
    const { owner, dir, join } = fixture();
    const early = join('early', 'receive', false);
    addSyncRepo(owner, 'internal');
    const { id } = addNote(dir, {
      scope: 'repo',
      repo: 'internal',
      type: 'fact',
      text: 'Original.',
    }).note;
    pushSync(owner);
    pullSync(early);
    removeSyncRepo(owner, 'internal');
    updateNote(dir, id, { text: 'Private draft.' });
    updateNote(dir, id, { scope: 'user', repo: null, text: 'Approved.' });
    addSyncRepo(owner, 'internal');
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0].text).toBe('Approved.');
    expect(JSON.stringify(readLog(memoryDir(early)).ops)).not.toContain(
      'Private draft.'
    );
  });

  test('re-enabling a repo cannot send drafts superseded by a publication', () => {
    const { owner, dir, add, join } = fixture();
    const early = join('early', 'receive', false);
    const id = add('Local.', 'machine');
    updateNote(dir, id, {
      scope: 'repo',
      repo: 'internal',
      text: 'Private draft.',
    });
    updateNote(dir, id, { text: 'Second draft.' });
    updateNote(dir, id, { scope: 'user', repo: null, text: 'Approved.' });
    pushSync(owner);
    pullSync(early);
    const late = join('late', 'receive', false);
    addSyncRepo(owner, 'internal');
    expect(pushSync(owner).pushed).toBe(false);
    for (const root of [early, late]) {
      pullSync(root);
      expect(JSON.stringify(readLog(memoryDir(root)).ops)).not.toContain(
        'draft.'
      );
    }
    expect(notes(early)[0].text).toBe('Approved.');
    expect(notes(late)).toEqual([]);
    const seeded = join('seeded');
    pullSync(seeded);
    expect(notes(seeded)).toMatchObject([{ text: 'Approved.' }]);
  });

  test('quarantining a publication also blocks its undelete and pin', () => {
    const { owner, dir, add, join } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Old entry.');
    pushSync(owner);
    pullSync(writer);
    updateNote(dir, id, { scope: 'machine' }, { now: at(2) });
    deleteNote(memoryDir(writer), id, 'Retired.', { now: at(3) });
    const before = notes(writer);
    setPinned(dir, id, true, { now: at(4) });
    updateNote(
      dir,
      id,
      { scope: 'user', text: 'The diagnostic says you should restart.' },
      { now: at(48) }
    );
    pushSync(owner);
    expect(pullSync(writer).quarantined).toBeGreaterThan(0);
    expect(notes(writer)).toEqual(before);
  });

  test('a remote delete inside a private interval does not invalidate the local log', () => {
    const { owner, dir, add, join } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Old entry.');
    pushSync(owner);
    pullSync(writer);
    updateNote(dir, id, { scope: 'repo', repo: 'internal' }, { now: at(2) });
    deleteNote(memoryDir(writer), id, 'Offline.', { now: at(3) });
    updateNote(dir, id, { text: 'Edited locally.' }, { now: at(4) });
    updateNote(dir, id, { scope: 'user', repo: null }, { now: at(5) });
    pushSync(owner);
    pushSync(writer);
    pullSync(owner);
    expect(loadNotes(dir).problems).toEqual([]);
    const late = join('late');
    pullSync(late);
    expect(notes(late)).toMatchObject([
      { id, text: 'Edited locally.', status: 'active' },
    ]);
  });

  test('an earlier offline unpin allows an archive before a redundant unpin', () => {
    const { owner, dir, add, join } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Pinned note.');
    setPinned(dir, id, true, { now: at(24) });
    pushSync(owner);
    pullSync(writer);
    setPinned(memoryDir(writer), id, false, { now: new Date('2025-06-01') });
    archiveNote(memoryDir(writer), id, new Date('2025-07-01'));
    setPinned(dir, id, false, { now: new Date('2025-08-01') });
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(owner)[0].status).toBe('archived');
    expect(notes(late)).toEqual(notes(owner));
  });

  test.each([true, false])(
    'a matching later consolidation still applies after offline corrections (intermediate=%s)',
    (intermediate) => {
      const { owner, dir, add, join } = fixture();
      const writer = join('writer', 'full', false);
      const id = add('Server one.');
      pushSync(owner);
      pullSync(writer);
      const source = { via: 'consolidate' };
      if (intermediate)
        updateNote(
          memoryDir(writer),
          id,
          { text: 'Temporary correction.' },
          { now: at(12) }
        );
      updateNote(
        memoryDir(writer),
        id,
        { text: 'Server two.' },
        { now: at(24) }
      );
      updateNote(dir, id, { text: 'Server two.' }, { now: at(48), source });
      updateNote(dir, id, { text: 'Server three.' }, { now: at(72), source });
      pushSync(owner);
      const late = join('late');
      pullSync(late);
      pushSync(writer);
      pullSync(owner);
      pullSync(late);
      expect(notes(owner)[0].text).toBe('Server three.');
      expect(notes(late)).toEqual(notes(owner));
    }
  );

  test('removing repository access does not erase a previous publication', () => {
    const { owner, dir, join, add } = fixture();
    const early = join('early', 'receive', false);
    addSyncRepo(owner, 'proj-a');
    const id = add('Local draft.', 'machine');
    updateNote(dir, id, { scope: 'repo', repo: 'proj-a', text: 'Shared v1.' });
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0].text).toBe('Shared v1.');
    removeSyncRepo(owner, 'proj-a');
    updateNote(dir, id, { scope: 'user', repo: null, text: 'Shared v2.' });
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0]).toMatchObject({
      id,
      scope: 'user',
      text: 'Shared v2.',
    });
  });

  test('republishing reconciles offline pins and deletes on existing and seeded devices', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    for (const root of [owner, writer]) addSyncRepo(root, 'shared');
    const shared = addNote(
      dir,
      {
        text: 'Team fact.',
        scope: 'repo',
        repo: 'shared',
        type: 'fact',
      },
      { now: at(1) }
    ).note.id;
    const hidden = add('Unavailable repository.');
    const local = add('Private interval.');
    pushSync(owner);
    pullSync(writer);
    updateNote(
      dir,
      hidden,
      { scope: 'repo', repo: 'internal' },
      { now: at(2) }
    );
    updateNote(dir, local, { scope: 'machine' }, { now: at(2) });
    for (const id of [shared, hidden]) {
      setPinned(memoryDir(writer), id, true, { now: at(3) });
    }
    deleteNote(memoryDir(writer), local, 'Offline removal.', { now: at(3) });
    for (const id of [shared, hidden, local]) {
      updateNote(
        dir,
        id,
        { scope: 'user', repo: null, text: 'Published ' + id },
        { now: at(4) }
      );
    }
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    pushSync(writer);
    for (const root of [owner, writer, late]) {
      pullSync(root);
      for (const id of [shared, hidden, local]) {
        expect.soft(notes(root).find((n) => n.id === id)).toMatchObject({
          id,
          status: 'active',
          pinned: false,
          text: 'Published ' + id,
        });
      }
    }
  });

  test('an offline edit invalidates guarded rewrites but preserves independent metadata and checks', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    const tagged = add('Tagged entry.');
    const checked = add('Checked entry.');
    pushSync(owner);
    pullSync(writer);
    const source = { via: 'consolidate' };
    for (const id of [tagged, checked]) {
      updateNote(
        memoryDir(writer),
        id,
        { text: 'Correction.' },
        { now: at(24) }
      );
      updateNote(dir, id, { text: 'First merge.' }, { now: at(48), source });
      if (id === tagged)
        updateNote(dir, id, { tags: ['kept'] }, { now: at(72) });
      else checkNote(dir, id, { now: at(72) });
      updateNote(dir, id, { text: 'Final merge.' }, { now: at(96), source });
    }
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(owner)).toMatchObject([
      { text: 'Correction.', updated: '2025-01-04', checked: '2025-01-04' },
      { text: 'Correction.', updated: '2025-01-02', checked: '2025-01-04' },
    ]);
    expect(notes(late)).toEqual(notes(owner));
  });

  test('a late peer cannot expose unpublished local edits through a scope change', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Shared fact.');
    pushSync(owner);
    pullSync(writer);
    updateNote(dir, id, { scope: 'repo', repo: 'internal' }, { now: at(2) });
    updateNote(dir, id, { text: 'Never published.' }, { now: at(4) });
    updateNote(
      memoryDir(writer),
      id,
      { scope: 'repo', repo: 'other' },
      { now: at(2) }
    );
    updateNote(
      memoryDir(writer),
      id,
      { scope: 'user', repo: null },
      { now: at(3) }
    );
    pushSync(writer);
    pullSync(owner);
    const late = join('late');
    pullSync(late);
    expect(JSON.stringify(readLog(memoryDir(late)).ops)).not.toContain(
      'Never published.'
    );
  });
  test('archives before or during a seed pin, and deletes before undo, stay superseded', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    const first = add('First.');
    const second = add('Second.');
    const third = add('Pin after archival.');
    pushSync(owner);
    pullSync(writer);
    setPinned(dir, first, true, { now: at(24) });
    setPinned(dir, first, false, { now: new Date('2025-08-02') });
    setPinned(dir, third, true, { now: new Date('2025-08-02') });
    setPinned(dir, third, false, { now: new Date('2025-08-03') });
    takeSnapshot(owner, { reason: 'extract', now: new Date('2025-09-01') });
    deleteNote(dir, second, 'Removed.', {
      now: new Date('2025-09-01'),
      source: { via: 'extract' },
    });
    pushSync(owner);
    undoLast(owner, { now: new Date('2025-09-03') });
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    archiveNote(memoryDir(writer), first, new Date('2025-08-01'));
    archiveNote(memoryDir(writer), third, new Date('2025-08-01'));
    deleteNote(memoryDir(writer), second, 'Earlier removal.', {
      now: new Date('2025-09-02'),
    });
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(owner).map((n) => n.status)).toEqual([
      'active',
      'active',
      'active',
    ]);
    expect(notes(late)).toEqual(notes(owner));
  });
  test('a disallowed repository interval never leaves the sender', () => {
    const { owner, dir, join, add } = fixture();
    const early = join('early', 'receive', false);
    const id = add('Local fact.', 'machine');
    updateNote(dir, id, { scope: 'repo', repo: 'internal' });
    updateNote(dir, id, { text: 'Embargoed internal draft.' });
    updateNote(dir, id, { scope: 'machine', repo: null });
    updateNote(dir, id, { scope: 'user', text: 'Approved text.' });
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0].text).toBe('Approved text.');
    expect(JSON.stringify(readLog(memoryDir(early)).ops)).not.toContain(
      'Embargoed'
    );
  });
  test.each(['machine', 'repo'])(
    'all writers agree on the %s publication clock after offline edits',
    (scope) => {
      const { owner, dir, join, add } = fixture();
      const writer = join('writer', 'full', false);
      const id = add('Original fact.');
      pushSync(owner);
      pullSync(writer);
      updateNote(
        dir,
        id,
        { scope, repo: scope === 'repo' ? 'internal' : null },
        { now: at(2) }
      );
      updateNote(dir, id, { text: 'Published value.' }, { now: at(3) });
      updateNote(
        memoryDir(writer),
        id,
        { text: 'Edited while offline.' },
        { now: at(4) }
      );
      updateNote(dir, id, { scope: 'user', repo: null }, { now: at(5) });
      pushSync(owner);
      const late = join('late');
      pullSync(late);
      pushSync(writer);
      for (const root of [owner, writer, late]) {
        pullSync(root);
        expect(notes(root)[0].text).toBe('Published value.');
      }
    }
  );
  test('an offline pin and unpin before archival preserve the archive', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Old archive.');
    pushSync(owner);
    pullSync(writer);
    setPinned(memoryDir(writer), id, true, { now: at(5) });
    setPinned(memoryDir(writer), id, false, { now: at(6) });
    archiveNote(dir, id, new Date('2025-09-01'));
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(late)).toEqual(notes(owner));
  });
  test('private archival and restoration are reflected on republication', () => {
    const { owner, dir, join, add } = fixture();
    const early = join('early', 'receive', false);
    const id = add('Archived while private.');
    pushSync(owner);
    pullSync(early);
    updateNote(dir, id, { scope: 'machine' }, { now: at(2) });
    archiveNote(dir, id, new Date('2025-08-01'));
    updateNote(dir, id, { scope: 'user' }, { now: new Date('2025-08-02') });
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0].status).toBe('archived');
    updateNote(dir, id, { scope: 'machine' });
    restoreNote(dir, id);
    updateNote(dir, id, { scope: 'user' });
    pushSync(owner);
    pullSync(early);
    expect(notes(early)[0].status).toBe('active');
  });

  test.each([false, true])(
    'the original writer repairs missing bases for a peer republication (archived=%s)',
    (archived) => {
      const { owner, dir, join } = fixture();
      const writer = join('writer', 'full', false);
      const note = addNote(
        memoryDir(writer),
        {
          scope: 'user',
          type: 'fact',
          text: 'Peer original.',
        },
        { now: at(1) }
      ).note;
      pushSync(writer);
      pullSync(owner);
      updateNote(dir, note.id, { scope: 'machine' }, { now: at(2) });
      if (archived) archiveNote(dir, note.id, new Date('2025-08-01'));
      const late = join('late');
      pullSync(late);
      expect(notes(late)).toHaveLength(0);
      updateNote(dir, note.id, { text: 'Sharing again.', scope: 'user' });
      pushSync(owner);
      pullSync(writer);
      pushSync(writer);
      pullSync(late);
      expect(notes(late)).toMatchObject([
        {
          id: note.id,
          text: 'Sharing again.',
          status: archived ? 'archived' : 'active',
        },
      ]);
    }
  );

  test('an offline consolidation can supersede the second guard in a chain', () => {
    const { owner, dir, join, add } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('First draft.');
    const mixed = add('Metadata before merge.');
    const source = { via: 'consolidate' };
    updateNote(dir, id, { text: 'First merge.' }, { now: at(2), source });
    pushSync(owner);
    pullSync(writer);
    updateNote(
      memoryDir(writer),
      id,
      { text: 'Offline second merge.' },
      { now: at(3), source }
    );
    updateNote(
      memoryDir(writer),
      mixed,
      { text: 'Independent correction.' },
      { now: at(3) }
    );
    updateNote(
      dir,
      mixed,
      { text: 'Guarded rewrite.', tags: ['independent'] },
      { now: at(48), source }
    );
    updateNote(
      dir,
      id,
      { text: 'Another second merge.' },
      { now: at(48), source }
    );
    updateNote(dir, id, { tags: ['independent'] }, { now: at(49) });
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    expect(JSON.stringify(readLog(memoryDir(late)).ops)).not.toMatch(
      /First draft|First merge/
    );
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(owner)[0].text).toBe('Offline second merge.');
    expect(notes(owner)[1]).toMatchObject({
      text: 'Independent correction.',
      tags: ['independent'],
    });
    expect(notes(late)).toEqual(notes(owner));
  });
  test('every return to machine scope hides private edits and republishes the latest public state', () => {
    const { owner, join, add, dir } = fixture();
    const early = join('early', 'receive', false);
    const id = add('First public text.');
    pushSync(owner);
    pullSync(early);
    updateNote(dir, id, { scope: 'machine' });
    updateNote(dir, id, { text: 'Confidential draft.' });
    updateNote(dir, id, { text: 'Approved replacement.' });
    const late = join('late');
    pullSync(late);
    expect(notes(late)).toHaveLength(0);
    updateNote(dir, id, { scope: 'user' });
    pushSync(owner);
    for (const root of [early, late]) {
      pullSync(root);
      expect(JSON.stringify(readLog(memoryDir(root)).ops)).not.toContain(
        'Confidential'
      );
      expect(notes(root)).toMatchObject([
        { id, text: 'Approved replacement.' },
      ]);
    }
  });
  test('a promotion carries blocking metadata and later edits and deletes reach early and seeded readers', () => {
    const { owner, join, add, dir } = fixture();
    const early = join('early', 'receive', false);
    const id = add('Private draft.', 'machine');
    setPinned(dir, id, true);
    updateNote(dir, id, {
      triggers: ['example shell operation'],
      triggerMode: 'block',
      cues: ['an example'],
    });
    updateNote(dir, id, { scope: 'user', text: 'Published fact.' });
    pushSync(owner);
    pullSync(early);
    const late = join('late');
    pullSync(late);
    for (const r of [early, late])
      expect(notes(r)[0]).toMatchObject({
        id,
        pinned: true,
        triggerMode: 'block',
        cues: ['an example'],
      });
    updateNote(dir, id, { text: 'Revised fact.' });
    pushSync(owner);
    for (const r of [early, late]) {
      pullSync(r);
      expect(notes(r)[0].text).toBe('Revised fact.');
    }
    deleteNote(dir, id, 'Retired.');
    pushSync(owner);
    for (const r of [early, late]) {
      pullSync(r);
      expect(notes(r)[0].status).toBe('deleted');
    }
  });
  test('undo after enrollment restores only the newly visible value without a manual seed', () => {
    const { owner, join, add, dir } = fixture();
    const id = add('Old revision.');
    updateNote(dir, id, { text: 'Current approved fact.' }, { now: at(2) });
    pushSync(owner);
    takeSnapshot(owner, { reason: 'extract', now: at(3) });
    deleteNote(dir, id, 'Delete reason.', {
      now: at(3),
      source: { via: 'extract' },
    });
    pushSync(owner);
    const receiver = join('late');
    pullSync(receiver);
    expect(notes(receiver)).toEqual([]);
    undoLast(owner, { now: at(4) });
    pushSync(owner);
    expect(pullSync(receiver).missing).toBe(0);
    expect(notes(receiver)).toMatchObject([
      { id, text: 'Current approved fact.', status: 'active' },
    ]);
    expect(JSON.stringify(readLog(memoryDir(receiver)).ops)).not.toMatch(
      /Old revision|Delete reason/
    );
  });
  test('late offline edits invalidate conditional consolidations on a seeded replica', () => {
    const { owner, join, add, dir } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Original pre-merge text.');
    const other = add('Other pre-merge fact.');
    pushSync(owner);
    pullSync(writer);
    updateNote(
      memoryDir(writer),
      id,
      { text: 'Correction made offline.' },
      { now: at(2) }
    );
    const merge = { now: at(3), source: { via: 'consolidate' } };
    updateNote(dir, id, { text: 'Merged fact.' }, merge);
    deleteNote(dir, other, 'merged into ' + id, merge);
    pushSync(owner);
    const late = join('late');
    pullSync(late);
    expect(JSON.stringify(readLog(memoryDir(late)).ops)).not.toMatch(
      /pre-merge/
    );
    pushSync(writer);
    pullSync(owner);
    pullSync(late);
    expect(notes(owner)[0].text).toBe('Correction made offline.');
    expect(notes(late)[0]).toEqual(notes(owner)[0]);
    // Previously deleted bodies cannot be in the seed. The original writer
    // supplies the active source on its next push, without a manual re-seed.
    expect(pushSync(owner).pushed).toBe(true);
    pullSync(late);
    expect(notes(late)).toEqual(notes(owner));
    expect(pushSync(owner).pushed).toBe(false);
  });
  test('after another writer undoes deletion, the ID owner can supply the restored base', () => {
    const { owner, join, add, dir } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Original note from owner.');
    pushSync(owner);
    pullSync(writer, { now: at(2) });
    takeSnapshot(writer, { reason: 'extract', now: at(3) });
    deleteNote(memoryDir(writer), id, 'Temporary deletion.', {
      now: at(3),
      source: { via: 'extract' },
    });
    pushSync(writer);
    pullSync(owner);
    const late = join('late');
    pullSync(late);
    expect(notes(late)).toHaveLength(0);
    undoLast(writer, { now: at(4) });
    pushSync(writer);
    pullSync(owner);
    expect(loadNotes(dir).notes[0].status).toBe('active');
    expect(pushSync(owner).pushed).toBe(true);
    expect(pullSync(late).missing).toBe(0);
    expect(notes(late)).toMatchObject([
      { id, text: 'Original note from owner.', status: 'active' },
    ]);
    expect(pushSync(owner).pushed).toBe(false);
  });
  test('concurrent archive and pin have one valid state on all devices and allow enrollment', () => {
    const { owner, join, add, dir } = fixture();
    const writer = join('writer', 'full', false);
    const id = add('Old desktop fact.');
    pushSync(owner);
    pullSync(writer);
    archiveNote(dir, id, new Date('2025-08-01'));
    setPinned(memoryDir(writer), id, true, { now: new Date('2025-08-02') });
    pushSync(owner);
    pushSync(writer);
    pullSync(owner);
    pullSync(writer);
    const receiver = join('late');
    pullSync(receiver);
    for (const root of [writer, owner, receiver])
      expect(notes(root)).toMatchObject([
        { id, pinned: true, status: 'active' },
      ]);
  });
  test('a seed retains the actual writer of a setting for equal-clock comparisons', () => {
    const { owner, join } = fixture();
    const writer = join('writer', 'full', false);
    writePersonalization(memoryDir(writer), { callMe: 'Example' });
    fs.writeFileSync(
      path.join(memoryDir(writer), 'instructions.md'),
      'Review in English.'
    );
    pushSync(writer, { now: at(1) });
    pullSync(owner);
    const receiver = join('late');
    pullSync(receiver);
    expect(readPersonalization(memoryDir(receiver)).callMe).toBe('Example');
    expect(syncStatus(receiver).cursors?.artifactHlcs).toEqual(
      syncStatus(writer).cursors?.artifactHlcs
    );
  });
});
