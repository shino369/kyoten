import fs from 'node:fs';
import path from 'node:path';
import {
  addNote,
  updateNote,
  deleteNote,
  setPinned,
  archiveNote,
  loadNotes,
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
const notes = (/** @type {string} */ root) => loadNotes(memoryDir(root)).notes;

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
