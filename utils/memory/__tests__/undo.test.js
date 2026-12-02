/**
 * Tests for utils/memory/undo.js (pnpm memory undo)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { applyCompaction } from '../compact.js';
import { readPersonalization, writePersonalization } from '../personalize.js';
import { INSTRUCTIONS_FILE, initLocal, renderStored } from '../render.js';
import { listSnapshots, takeSnapshot } from '../snapshot.js';
import {
  LOG_FILE,
  addNote,
  archiveNote,
  deleteNote,
  loadNotes,
  memoryDir,
  readLog,
  restoreNote,
  updateNote,
} from '../store.js';
import { formatUndo, planUndo, undoLast } from '../undo.js';

/** @type {string} */
let root;
/** @type {string} */
let dir;

const T0 = new Date('2026-11-20T10:00:00.000Z');
const JOB = new Date('2026-11-20T11:00:00.000Z');
const LATER = new Date('2026-11-20T12:00:00.000Z');
const SOURCE = { via: 'extract', harness: 'claude', session: 's1' };

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'memory-undo-'))
  );
  dir = memoryDir(root);
  initLocal(root);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {string} text @param {Date} now @param {any} [extra] */
const add = (text, now, extra = {}) =>
  addNote(dir, { text, scope: 'machine', type: 'fact', ...extra }, { now })
    .note;

const texts = () =>
  loadNotes(dir)
    .notes.filter((note) => note.status === 'active')
    .map((note) => note.text);

/** A note, a job that adds one and edits it, then a later save and edit. */
function history() {
  const kept = add('Docker needs 8 GB of memory here.', T0);
  takeSnapshot(root, { reason: 'extract', now: JOB, detail: 's1' });
  const created = add('The proxy blocks GraphQL on this machine.', JOB, {
    source: SOURCE,
  });
  updateNote(
    dir,
    kept.id,
    { text: 'Docker needs 16 GB of memory here.' },
    {
      now: JOB,
      source: SOURCE,
    }
  );
  add('pnpm needs versions 7 days old.', LATER);
  updateNote(
    dir,
    created.id,
    { text: 'The proxy blocks GitHub GraphQL.' },
    {
      now: LATER,
    }
  );
}

describe('planUndo', () => {
  test('should have nothing to undo without a snapshot', () => {
    expect(planUndo(root)).toBeNull();
  });

  test('should drop the job and what touched its notes, keeping later saves', () => {
    history();

    const plan = planUndo(root);

    expect(plan).toMatchObject({ undone: 2, kept: 1, lost: 1 });
    expect(plan?.snapshot.reason).toBe('extract');
  });

  test('should keep nothing later when the log was replaced', () => {
    add('Old note.', T0);
    takeSnapshot(root, { reason: 'import', now: JOB });
    fs.writeFileSync(path.join(dir, LOG_FILE), '');
    add('Imported note.', JOB, { source: { via: 'import' } });
    add('A note saved after the import.', LATER);

    expect(planUndo(root)).toMatchObject({ undone: 1, kept: 0, lost: 1 });
  });

  test('should undo a job from an empty store', () => {
    takeSnapshot(root, { reason: 'extract', now: JOB });
    add('Only note.', JOB, { source: SOURCE });

    expect(planUndo(root)).toMatchObject({
      undone: 1,
      kept: 0,
      lost: 0,
      log: '',
    });
  });
});

describe('undoLast', () => {
  test('should undo a persona compaction, restoring each file and preserving later notes', () => {
    const original = '<!-- My notes -->\n\nAn unpublished persona draft.\n';
    const file = path.join(dir, 'persona.md');
    writePersonalization(dir, { persona: 'Original voice.' });
    fs.writeFileSync(file, original);
    applyCompaction(root, {
      settings: { persona: 'Original voice.' },
      persona: 'Short voice.',
      before: 2000,
      agent: 'claude',
      now: JOB,
    });
    add('A note saved after the persona changed.', JOB);

    const result = undoLast(root, { now: LATER });

    expect(formatUndo(result)[0]).toMatch(/^Undid the persona compaction of /);
    expect(readPersonalization(dir)).toEqual({ persona: 'Original voice.' });
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(renderStored(root).block).toContain('Original voice.');
    expect(texts()).toEqual(['A note saved after the persona changed.']);
  });

  test('should revert the job and keep later saves', () => {
    history();

    const result = undoLast(root, { now: LATER });

    expect(texts()).toEqual([
      'Docker needs 8 GB of memory here.',
      'pnpm needs versions 7 days old.',
    ]);
    expect(result?.backup).toMatch(/-undo$/);
    expect(
      listSnapshots(root).find((s) => s.reason === 'extract')?.undone
    ).toBe(LATER.toISOString());
  });

  test('should remove a file created by compaction and preserve later local instructions', () => {
    const agents = path.join(dir, INSTRUCTIONS_FILE);
    applyCompaction(root, {
      settings: {},
      persona: 'Short voice.',
      before: 2000,
      agent: 'claude',
      now: JOB,
    });
    fs.appendFileSync(agents, '\nUser instructions added later.\n');

    undoLast(root, { now: LATER });
    initLocal(root);

    expect(fs.existsSync(path.join(dir, 'persona.md'))).toBe(false);
    expect(readPersonalization(dir)).toEqual({});
    expect(fs.readFileSync(agents, 'utf-8')).toContain(
      'User instructions added later.'
    );
  });

  test('should change nothing on a dry run', () => {
    history();
    const before = fs.readFileSync(path.join(dir, LOG_FILE), 'utf-8');

    const result = undoLast(root, { now: LATER, dryRun: true });

    expect(result).toMatchObject({ undone: 2, backup: null });
    expect(fs.readFileSync(path.join(dir, LOG_FILE), 'utf-8')).toBe(before);
  });

  test('should undo older jobs one by one, skipping its own backups', () => {
    add('First.', T0);
    takeSnapshot(root, { reason: 'extract', now: JOB });
    add('From job one.', JOB, { source: SOURCE });
    const second = new Date(JOB.getTime() + 1000);
    takeSnapshot(root, { reason: 'extract', now: second });
    add('From job two.', second, { source: SOURCE });

    undoLast(root, { now: LATER });
    expect(texts()).toEqual(['First.', 'From job one.']);
    undoLast(root, { now: new Date(LATER.getTime() + 1000) });
    expect(texts()).toEqual(['First.']);
    expect(undoLast(root, { now: LATER })).toBeNull();
  });

  test('should restore the profile after a consolidation, but not the settings', () => {
    fs.writeFileSync(
      path.join(dir, 'personalization.json'),
      '{"tone":"calm"}\n'
    );
    takeSnapshot(root, { reason: 'consolidate', now: JOB });
    fs.writeFileSync(
      path.join(dir, 'personalization.json'),
      '{"tone":"loud"}\n'
    );
    fs.writeFileSync(path.join(dir, 'profile.md'), '- new profile\n');

    undoLast(root, { now: LATER });

    expect(
      fs.readFileSync(path.join(dir, 'personalization.json'), 'utf-8')
    ).toBe('{"tone":"loud"}\n');
    expect(fs.existsSync(path.join(dir, 'profile.md'))).toBe(false);
  });

  test('should restore settings and persona.md after an import, never removing persona.md', () => {
    fs.writeFileSync(path.join(dir, 'persona.md'), 'Calm engineer.\n');
    takeSnapshot(root, { reason: 'import', now: JOB });
    fs.writeFileSync(
      path.join(dir, 'personalization.json'),
      '{"persona":"Cat"}\n'
    );
    fs.writeFileSync(path.join(dir, 'persona.md'), 'Cat\n');

    undoLast(root, { now: LATER });

    expect(fs.existsSync(path.join(dir, 'personalization.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'persona.md'), 'utf-8')).toBe(
      'Calm engineer.\n'
    );

    fs.rmSync(path.join(dir, 'persona.md'));
    takeSnapshot(root, {
      reason: 'import',
      now: new Date(LATER.getTime() + 5000),
    });
    fs.writeFileSync(path.join(dir, 'persona.md'), 'Written later.\n');
    undoLast(root, { now: new Date(LATER.getTime() + 9000) });

    expect(fs.readFileSync(path.join(dir, 'persona.md'), 'utf-8')).toBe(
      'Written later.\n'
    );
  });

  test('should change only notes when undoing an extraction', () => {
    takeSnapshot(root, { reason: 'extract', now: JOB });
    fs.writeFileSync(path.join(dir, 'profile.md'), '- profile\n');

    undoLast(root, { now: LATER });

    expect(fs.existsSync(path.join(dir, 'profile.md'))).toBe(true);
  });

  test('should restore the instructions only for an import', () => {
    const agents = path.join(dir, INSTRUCTIONS_FILE);
    const original = fs.readFileSync(agents, 'utf-8');
    takeSnapshot(root, { reason: 'extract', now: JOB });
    fs.writeFileSync(agents, `${original}\nEdited after.\n`);
    undoLast(root, { now: LATER });
    expect(fs.readFileSync(agents, 'utf-8')).toContain('Edited after.');

    takeSnapshot(root, {
      reason: 'import',
      now: new Date(LATER.getTime() + 5000),
    });
    fs.writeFileSync(agents, 'Imported instructions\n');
    undoLast(root, { now: new Date(LATER.getTime() + 9000) });

    expect(fs.readFileSync(agents, 'utf-8')).toContain('Edited after.');
  });

  test('should restore the instructions from a legacy import snapshot', () => {
    const snapshot = takeSnapshot(root, { reason: 'import', now: JOB });
    // An older kyoten kept the instructions in AGENTS.local.md.
    fs.writeFileSync(
      path.join(snapshot.dir, 'AGENTS.local.md'),
      '# AGENTS.local.md\n\n## Instructions\n\nMy own rule.\n\n<!-- memory:start -->\n<!-- memory:end -->\n'
    );
    const meta = path.join(snapshot.dir, 'meta.json');
    const data = JSON.parse(fs.readFileSync(meta, 'utf-8'));
    fs.writeFileSync(
      meta,
      JSON.stringify({
        ...data,
        files: [
          ...data.files.filter(
            (/** @type {string} */ file) =>
              file !== `memory/${INSTRUCTIONS_FILE}`
          ),
          'AGENTS.local.md',
        ],
      })
    );
    fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Imported rule.\n');

    undoLast(root, { now: LATER });

    const text = fs.readFileSync(path.join(dir, INSTRUCTIONS_FILE), 'utf-8');
    expect(text).toContain('My own rule.');
    expect(text).not.toContain('Imported rule.');
    expect(fs.existsSync(path.join(root, 'AGENTS.local.md'))).toBe(false);
  });

  test('should restore the instructions of a checkout not migrated before the import', () => {
    fs.rmSync(path.join(dir, INSTRUCTIONS_FILE), { force: true });
    fs.writeFileSync(
      path.join(root, 'AGENTS.local.md'),
      '# AGENTS.local.md\n\n## Instructions\n\nMy own rule.\n\n<!-- memory:start -->\n<!-- memory:end -->\n'
    );
    takeSnapshot(root, { reason: 'import', now: JOB });
    fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Imported rule.\n');

    undoLast(root, { now: LATER });

    const text = fs.readFileSync(path.join(dir, INSTRUCTIONS_FILE), 'utf-8');
    expect(text).toContain('My own rule.');
    expect(text).not.toContain('Imported rule.');
  });

  test('should keep the instructions file of an import that had none', () => {
    fs.rmSync(path.join(dir, INSTRUCTIONS_FILE));
    takeSnapshot(root, { reason: 'import', now: JOB });
    fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Imported\n');
    const agentPersona = path.join(dir, 'persona.codex.md');
    fs.writeFileSync(agentPersona, 'A persona added after the old import.\n');

    undoLast(root, { now: LATER });

    expect(fs.existsSync(path.join(dir, INSTRUCTIONS_FILE))).toBe(true);
    expect(fs.existsSync(agentPersona)).toBe(true);
  });

  test('should preserve later local edits to files a sync pull did not modify', () => {
    const instPath = path.join(dir, INSTRUCTIONS_FILE);
    fs.writeFileSync(instPath, 'Original local instructions.\n');
    addNote(dir, {
      scope: 'user',
      type: 'fact',
      text: 'Pre-sync note.',
    });

    takeSnapshot(root, {
      reason: 'sync',
      now: JOB,
      detail: 'pull from peer',
      changedFiles: [],
    });
    // Later local edit to instructions.md after sync pull
    fs.writeFileSync(instPath, 'Newer local instructions after sync.\n');

    undoLast(root, { now: LATER });

    expect(fs.readFileSync(instPath, 'utf-8')).toBe(
      'Newer local instructions after sync.\n'
    );
  });

  test('should do nothing before memory is set up', () => {
    fs.rmSync(dir, { recursive: true });

    expect(undoLast(root)).toBeNull();
  });
});

describe('formatUndo', () => {
  const snapshot = /** @type {any} */ ({
    id: '20261120-190000-extract',
    reason: 'extract',
    at: JOB.toISOString(),
    detail: 's1',
  });

  test('should describe an undo', () => {
    expect(
      formatUndo({
        snapshot,
        undone: 2,
        kept: 1,
        lost: 1,
        backup: 'b',
        log: '',
        warnings: ['w'],
      })
    ).toEqual([
      `Undid the extraction of ${new Date(JOB).toLocaleString('sv').slice(0, 16)} (s1): 2 changes reverted; 1 later change kept; 1 later change lost (it touched a note the job created, or the store was replaced).`,
      'The state before the undo: memory/snapshots/b',
      'Warning: w',
    ]);
  });

  test('should describe a dry run, and say when nothing can be undone', () => {
    expect(
      formatUndo({
        snapshot: { ...snapshot, reason: 'import', detail: '' },
        undone: 1,
        kept: 2,
        lost: 0,
        backup: null,
        log: '',
        warnings: [],
      })[0]
    ).toMatch(
      /^Would undo the import of .*: 1 change reverted; 2 later changes kept\. Nothing was changed\.$/
    );
    expect(formatUndo(null)).toEqual([
      'Nothing to undo: no extraction, consolidation, import, or persona compaction left to revert.',
    ]);
  });

  test('should name a job it does not know by its reason', () => {
    expect(
      formatUndo({
        snapshot: { ...snapshot, reason: 'rebuild', detail: '' },
        undone: 1,
        kept: 0,
        lost: 0,
        backup: 'b',
        log: '',
        warnings: [],
      })[0]
    ).toMatch(/^Undid the rebuild of /);
  });

  test('should name a consolidation, and plural losses', () => {
    expect(
      formatUndo({
        snapshot: { ...snapshot, reason: 'consolidate' },
        undone: 0,
        kept: 0,
        lost: 2,
        backup: 'b',
        log: '',
        warnings: [],
      })[0]
    ).toMatch(
      /^Undid the consolidation of .*: 0 changes reverted; 0 later changes kept; 2 later changes lost \(they touched/
    );
  });

  test('should emit compensating ops for cues, triggerMode, repoHash, archive, machine demotion, and import replace on full sync hosts', () => {
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ deviceId: 'aaaa1111', mode: 'full' }),
      'utf-8'
    );

    const old = new Date('2026-07-01T10:00:00.000Z');
    const howto = addNote(
      dir,
      {
        scope: 'repo',
        repo: 'kyoten',
        repoHash: 'a1b2c3d4e5f6',
        type: 'howto',
        text: 'Run pnpm check before committing.',
        cues: ['run check'],
        triggers: ['pnpm check'],
        triggerMode: 'inject',
        source: { via: 'user' },
      },
      { now: old }
    ).note;
    const archivedNote = addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Archived baseline note.',
        source: { via: 'user' },
      },
      { now: old }
    ).note;
    archiveNote(dir, archivedNote.id, T0);
    const promoted = addNote(
      dir,
      {
        scope: 'machine',
        type: 'fact',
        text: 'Machine note later promoted.',
        source: { via: 'user' },
      },
      { now: old }
    ).note;
    const deletedBefore = addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Already deleted before job.',
        source: { via: 'user' },
      },
      { now: old }
    ).note;
    deleteNote(dir, deletedBefore.id, 'retired', {
      now: T0,
      source: { via: 'user' },
    });

    takeSnapshot(root, { reason: 'import', now: JOB });
    updateNote(
      dir,
      howto.id,
      {
        cues: ['verify repo'],
        triggerMode: 'block',
        scope: 'user',
        repo: null,
      },
      { now: JOB, source: { via: 'user' } }
    );
    restoreNote(dir, archivedNote.id, JOB);
    updateNote(
      dir,
      promoted.id,
      { scope: 'user' },
      { now: JOB, source: { via: 'user' } }
    );
    // Mark all current ops as pushed via legacy pushedLogOps counter
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({
        pushedLogOps: readLog(dir).ops.length,
        lastHlc: null,
        pushedArtifacts: {},
        pushed: { seq: 1, lastHash: '0'.repeat(64) },
        pulled: {},
      }),
      'utf-8'
    );

    const res1 = undoLast(root, { now: LATER });
    expect(res1).not.toBeNull();
    const after1 = loadNotes(dir).notes;
    expect(after1.find((n) => n.id === howto.id)).toMatchObject({
      scope: 'repo',
      repo: 'kyoten',
      repoHash: 'a1b2c3d4e5f6',
      cues: ['run check'],
      triggerMode: 'inject',
    });
    expect(after1.find((n) => n.id === archivedNote.id)?.status).toBe(
      'archived'
    );
    expect(after1.find((n) => n.id === promoted.id)?.status).toBe('deleted');
    expect(after1.find((n) => n.id === deletedBefore.id)?.status).toBe(
      'deleted'
    );

    // Also cover import --replace undo (`!cur && tgt` compensating add op + `cur && !tgt` delete)
    const tReplace = new Date('2026-11-20T13:00:00.000Z');
    takeSnapshot(root, { reason: 'import', now: tReplace });
    fs.writeFileSync(path.join(dir, LOG_FILE), '', 'utf-8');
    const replacement = addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Replacement imported note.',
        source: { via: 'import' },
      },
      { now: tReplace, deviceId: 'bbbb2222' }
    ).note;
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({
        pushedLogOps: 100,
        lastHlc: null,
        pushedArtifacts: {},
        pushed: { seq: 2, lastHash: '0'.repeat(64) },
        pulled: {},
      }),
      'utf-8'
    );
    undoLast(root, { now: new Date('2026-11-20T13:05:00.000Z') });
    const after2 = loadNotes(dir).notes;
    expect(after2.find((n) => n.id === replacement.id)?.status).toBe('deleted');
    expect(after2.find((n) => n.id === howto.id)?.status).toBe('active');
    expect(after2.find((n) => n.id === archivedNote.id)?.status).toBe(
      'archived'
    );
  });

  test('should preserve unpushed compensating ops from a prior undone job when a consecutive undoLast targets an unpushed older job', () => {
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ deviceId: 'aaaa1111', mode: 'full' }),
      'utf-8'
    );

    const t1 = new Date('2026-11-20T10:00:00.000Z');
    const t2 = new Date('2026-11-20T11:00:00.000Z');
    const t3 = new Date('2026-11-20T12:00:00.000Z');
    const t4 = new Date('2026-11-20T13:00:00.000Z');

    // Job 1 adds only an unallowlisted repo note (never pushed -> not in pushedOpIds)
    takeSnapshot(root, { reason: 'extract', now: t1, detail: 'unpushed-j1' });
    const unpushedRepoNote = addNote(
      dir,
      {
        scope: 'repo',
        repo: 'private-repo',
        type: 'fact',
        text: 'Private repo note never pushed.',
        source: { via: 'extract' },
      },
      { now: t1 }
    ).note;

    // Job 2 adds a user note that IS pushed to peers
    takeSnapshot(root, { reason: 'extract', now: t2, detail: 'pushed-j2' });
    const pushedUserNote = addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Shared user note pushed to peers.',
        source: { via: 'extract' },
      },
      { now: t2 }
    ).note;
    const pushedOp = readLog(dir).ops.find(
      (op) => op.op === 'add' && op.note?.id === pushedUserNote.id
    );
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({
        pushedLogOps: 0,
        pushedOpIds: [pushedOp?.opId],
        lastHlc: null,
        pushedArtifacts: {},
        pushed: { seq: 1, lastHash: '0'.repeat(64) },
        pulled: {},
      }),
      'utf-8'
    );

    // First undoLast undoes Job 2 and appends an unpushed compensating delete for pushedUserNote
    undoLast(root, { now: t3 });
    expect(
      readLog(dir).ops.some(
        (op) =>
          op.op === 'delete' &&
          op.id === pushedUserNote.id &&
          typeof op.undoSnapshot === 'string'
      )
    ).toBe(true);

    // Second undoLast (before pushing) undoes Job 1: must NOT erase the unpushed compensating delete for pushedUserNote
    undoLast(root, { now: t4 });
    const finalOps = readLog(dir).ops;
    expect(
      finalOps.some(
        (op) =>
          op.op === 'delete' &&
          op.id === pushedUserNote.id &&
          typeof op.undoSnapshot === 'string'
      )
    ).toBe(true);
    const finalNotes = loadNotes(dir).notes;
    expect(finalNotes.find((n) => n.id === pushedUserNote.id)?.status).toBe(
      'deleted'
    );
    expect(finalNotes.find((n) => n.id === unpushedRepoNote.id)?.status).toBe(
      'deleted'
    );
  });
});
