import fs from 'node:fs';
import path from 'node:path';
import {
  agentPersonaFile,
  readPersonalization,
  writePersonalization,
} from '../../memory/personalize.js';
import { INSTRUCTIONS_FILE } from '../../memory/render.js';
import { takeSnapshot } from '../../memory/snapshot.js';
import {
  addNote,
  archiveNote,
  deleteNote,
  loadNotes,
  memoryDir,
  setPinned,
  updateNote,
} from '../../memory/store.js';
import { undoLast } from '../../memory/undo.js';
import {
  addSyncRepo,
  enrollDevice,
  initSync,
  isFirstPushConfirmed,
  pullSync,
  pushSync,
  revokeDevice,
  syncDir,
} from '../vault.js';
import {
  TIMEOUT,
  useVaultTmp,
  makeBareVault,
  makeWorkspace,
} from './support/vault.js';

useVaultTmp();

describe(
  'sync vault: convergence, undo, and re-keying',
  { timeout: TIMEOUT },
  () => {
    test('should converge personalization, personas, and instructions across full machines via per-artifact HLC/LWW', () => {
      const vault = makeBareVault();
      const a = makeWorkspace('conv-a');
      const b = makeWorkspace('conv-b');
      const c = makeWorkspace('conv-c');

      const aInit = initSync(a, {
        vault,
        name: 'a',
        bootstrap: true,
        mdmHint: false,
      });
      const bInit = initSync(b, {
        vault,
        name: 'b',
        mode: 'full',
        rootFingerprint: aInit.rootFingerprint,
        mdmHint: false,
      });
      const cInit = initSync(c, {
        vault,
        name: 'c',
        mode: 'receive',
        rootFingerprint: aInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(a, { pubkey: bInit.publicDevice, mode: 'full' });
      enrollDevice(a, { pubkey: cInit.publicDevice, mode: 'receive' });

      // Ensure lexicographically earlier deviceId gets the NEWER HLC so naive peer order fails.
      const [newerDir, olderDir] =
        aInit.config.deviceId < bInit.config.deviceId ? [a, b] : [b, a];

      const t1 = new Date('2026-12-01T10:00:00.000Z');
      const t2 = new Date('2026-12-01T11:00:00.000Z');
      const t3 = new Date('2026-12-01T12:00:00.000Z');

      // Older peer pushes personalization (with tone), claude persona, and instructions at t1
      writePersonalization(memoryDir(olderDir), {
        callMe: 'OldName',
        language: 'English',
        tone: 'formal',
      });
      fs.writeFileSync(
        path.join(memoryDir(olderDir), agentPersonaFile('claude')),
        '# Claude\n\nOld claude persona.\n',
        'utf-8'
      );
      fs.writeFileSync(
        path.join(memoryDir(olderDir), INSTRUCTIONS_FILE),
        'Initial workspace guidelines.\n',
        'utf-8'
      );
      pushSync(olderDir, { now: t1 });

      // Newer peer concurrently writes different values (dropping `tone`) and pushes at t2
      writePersonalization(memoryDir(newerDir), {
        callMe: 'NewName',
        language: 'Japanese',
      });
      fs.writeFileSync(
        path.join(memoryDir(newerDir), agentPersonaFile('claude')),
        '# Claude\n\nNew claude persona.\n',
        'utf-8'
      );
      fs.writeFileSync(
        path.join(memoryDir(newerDir), INSTRUCTIONS_FILE),
        'Updated workspace guidelines.\n',
        'utf-8'
      );
      pushSync(newerDir, { now: t2 });

      // All three pull in any order: newerDir must NOT regress to olderDir's t1 batch,
      // olderDir must adopt t2 (and drop removed `tone`), and receive peer c must converge to t2.
      pullSync(newerDir, { now: t3 });
      pullSync(olderDir, { now: t3 });
      pullSync(c, { now: t3 });

      for (const dir of [newerDir, olderDir, c]) {
        expect(readPersonalization(memoryDir(dir))).toEqual({
          callMe: 'NewName',
          language: 'Japanese',
        });
        expect(
          fs.readFileSync(
            path.join(memoryDir(dir), agentPersonaFile('claude')),
            'utf-8'
          )
        ).toBe('# Claude\n\nNew claude persona.\n');
        expect(
          fs.readFileSync(path.join(memoryDir(dir), INSTRUCTIONS_FILE), 'utf-8')
        ).toBe('Updated workspace guidelines.\n');
      }

      // Deleting a per-agent persona, personalization.json, and instructions.md propagates and converges
      const t4 = new Date('2026-12-01T13:00:00.000Z');
      fs.rmSync(path.join(memoryDir(olderDir), agentPersonaFile('claude')));
      fs.rmSync(path.join(memoryDir(olderDir), 'personalization.json'));
      fs.rmSync(path.join(memoryDir(olderDir), INSTRUCTIONS_FILE));
      pushSync(olderDir, { now: t4 });

      pullSync(newerDir, { now: new Date('2026-12-01T13:05:00.000Z') });
      pullSync(c, { now: new Date('2026-12-01T13:05:00.000Z') });
      for (const dir of [newerDir, olderDir, c]) {
        expect(readPersonalization(memoryDir(dir))).toEqual({});
        expect(
          fs.existsSync(path.join(memoryDir(dir), agentPersonaFile('claude')))
        ).toBe(false);
      }
      expect(
        fs.readFileSync(
          path.join(memoryDir(newerDir), INSTRUCTIONS_FILE),
          'utf-8'
        )
      ).toBe('');
      expect(
        fs.readFileSync(path.join(memoryDir(c), INSTRUCTIONS_FILE), 'utf-8')
      ).toBe('');

      // Full machine with unpushed local personalization/persona edit quarantines incoming and converges on next push
      const t5 = new Date('2026-12-01T14:00:00.000Z');
      writePersonalization(memoryDir(newerDir), { callMe: 'LocalUnpushed' });
      fs.writeFileSync(
        path.join(memoryDir(newerDir), agentPersonaFile('codex')),
        '# Codex\n\nLocal unpushed codex.\n',
        'utf-8'
      );
      writePersonalization(memoryDir(olderDir), { callMe: 'RemoteCompeting' });
      fs.writeFileSync(
        path.join(memoryDir(olderDir), agentPersonaFile('codex')),
        '# Codex\n\nRemote competing codex.\n',
        'utf-8'
      );
      pushSync(olderDir, { now: t5 });

      const pullConflict = pullSync(newerDir, {
        now: new Date('2026-12-01T14:01:00.000Z'),
      });
      expect(pullConflict.personalizationUpdated).toBe(false);
      expect(pullConflict.personasUpdated).toEqual([]);
      expect(pullConflict.quarantined).toBe(2);
      expect(readPersonalization(memoryDir(newerDir))).toEqual({
        callMe: 'LocalUnpushed',
      });

      // Next push from newerDir advances HLC past olderDir and converges all peers
      pushSync(newerDir, { now: new Date('2026-12-01T14:02:00.000Z') });
      pullSync(olderDir, { now: new Date('2026-12-01T14:03:00.000Z') });
      pullSync(c, { now: new Date('2026-12-01T14:03:00.000Z') });
      for (const dir of [newerDir, olderDir, c]) {
        expect(readPersonalization(memoryDir(dir))).toEqual({
          callMe: 'LocalUnpushed',
        });
        expect(
          fs.readFileSync(
            path.join(memoryDir(dir), agentPersonaFile('codex')),
            'utf-8'
          )
        ).toBe('# Codex\n\nLocal unpushed codex.\n');
      }
    });

    test('should propagate memory undo across sync via compensating ops for add, update, delete, archive, and artifacts', () => {
      const vault = makeBareVault();
      const home = makeWorkspace('undo-sync-home');
      const peer = makeWorkspace('undo-sync-peer');
      const work = makeWorkspace('undo-sync-work');

      const homeInit = initSync(home, {
        vault,
        name: 'home',
        bootstrap: true,
        mdmHint: false,
      });
      const peerInit = initSync(peer, {
        vault,
        name: 'peer',
        mode: 'full',
        rootFingerprint: homeInit.rootFingerprint,
        mdmHint: false,
      });
      const workInit = initSync(work, {
        vault,
        name: 'work',
        mode: 'receive',
        rootFingerprint: homeInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(home, { pubkey: peerInit.publicDevice, mode: 'full' });
      enrollDevice(home, { pubkey: workInit.publicDevice, mode: 'receive' });

      const t0 = new Date('2026-08-01T10:00:00.000Z');
      const tJob = new Date('2026-12-01T10:00:00.000Z');
      const tPush1 = new Date('2026-12-01T10:05:00.000Z');
      const tUndo = new Date('2026-12-01T10:10:00.000Z');
      const tPush2 = new Date('2026-12-01T10:15:00.000Z');

      // Initial baseline synced across all machines
      const edited = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'Original fact before job.',
          tags: ['orig'],
        },
        { now: t0 }
      ).note;
      const deleted = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'Fact that job will delete.',
        },
        { now: t0 }
      ).note;
      const archived = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'Old fact that job will archive.',
        },
        { now: t0 }
      ).note;
      writePersonalization(memoryDir(home), { callMe: 'BeforeJob' });
      pushSync(home, { now: new Date('2026-08-01T10:01:00.000Z') });
      pullSync(peer, { now: new Date('2026-08-01T10:02:00.000Z') });
      pullSync(work, { now: new Date('2026-08-01T10:02:00.000Z') });

      // Simulated job (import/consolidate-like) takes snapshot, modifies notes & personalization, then pushes
      takeSnapshot(home, {
        reason: 'import',
        now: tJob,
        detail: 'test-job',
        changedFiles: ['memory/personalization.json'],
      });
      const added = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'Mistakenly added by job.',
          source: { via: 'extract' },
        },
        { now: tJob }
      ).note;
      updateNote(
        memoryDir(home),
        edited.id,
        { text: 'Mistakenly edited by job.', tags: ['wrong'] },
        { now: tJob, source: { via: 'extract' } }
      );
      deleteNote(memoryDir(home), deleted.id, 'mistaken delete', {
        now: tJob,
        source: { via: 'extract' },
      });
      archiveNote(memoryDir(home), archived.id, tJob);
      setPinned(memoryDir(home), edited.id, true, { now: tJob });
      writePersonalization(memoryDir(home), { callMe: 'AfterJob' });

      pushSync(home, { now: tPush1 });
      pullSync(peer, { now: tPush1 });
      pullSync(work, { now: tPush1 });

      // Confirm peers received the job's changes
      expect(
        loadNotes(memoryDir(peer)).notes.find((n) => n.id === added.id)?.status
      ).toBe('active');
      expect(
        loadNotes(memoryDir(peer)).notes.find((n) => n.id === deleted.id)
          ?.status
      ).toBe('deleted');
      expect(
        loadNotes(memoryDir(peer)).notes.find((n) => n.id === archived.id)
          ?.status
      ).toBe('archived');
      expect(readPersonalization(memoryDir(peer))).toEqual({
        callMe: 'AfterJob',
      });

      // Now undo the pushed job on home, push compensating ops, and pull on peer + work
      const undone = undoLast(home, { now: tUndo });
      expect(undone).not.toBeNull();
      const pushUndo = pushSync(home, { now: tPush2 });
      expect(pushUndo.pushed).toBe(true);
      expect(pushUndo.batch?.ops).toBeGreaterThanOrEqual(4);
      expect(pushUndo.batch?.hasPersonalization).toBe(true);

      pullSync(peer, { now: tPush2 });
      pullSync(work, { now: tPush2 });

      // Every machine converges to the pre-job state
      for (const dir of [home, peer, work]) {
        const notes = loadNotes(memoryDir(dir)).notes;
        expect(notes.find((n) => n.id === added.id)?.status).toBe('deleted');
        expect(notes.find((n) => n.id === edited.id)).toMatchObject({
          status: 'active',
          text: 'Original fact before job.',
          tags: ['orig'],
          pinned: false,
        });
        expect(notes.find((n) => n.id === deleted.id)).toMatchObject({
          status: 'active',
          text: 'Fact that job will delete.',
        });
        expect(notes.find((n) => n.id === archived.id)).toMatchObject({
          status: 'active',
          text: 'Old fact that job will archive.',
        });
        expect(readPersonalization(memoryDir(dir))).toEqual({
          callMe: 'BeforeJob',
        });
      }

      // Undoing an UNPUSHED local job still rewrites log cleanly without emitting compensating ops
      const tUnpushed = new Date('2026-12-01T11:00:00.000Z');
      takeSnapshot(home, { reason: 'extract', now: tUnpushed });
      const unpushedNote = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'Never pushed note.',
          source: { via: 'extract' },
        },
        { now: tUnpushed }
      ).note;
      undoLast(home, { now: new Date('2026-12-01T11:05:00.000Z') });
      expect(
        loadNotes(memoryDir(home)).notes.find((n) => n.id === unpushedNote.id)
      ).toBeUndefined();
      expect(
        pushSync(home, { now: new Date('2026-12-01T11:06:00.000Z') }).batch
      ).toBeNull();
    });

    test('should re-home unpushed notes and preserve legacy mappings across --new-device re-keying without stranding notes', () => {
      const vault = makeBareVault();
      const owner = makeWorkspace('rekey-owner');
      const home = makeWorkspace('rekey-home');

      // Create a pre-sync legacy note m1 on home BEFORE initSync
      const legacy = addNote(memoryDir(home), {
        scope: 'user',
        type: 'fact',
        text: 'Legacy note before sync.',
      }).note;
      expect(legacy.id).toBe('m1');

      const ownerInit = initSync(owner, {
        vault,
        name: 'owner',
        bootstrap: true,
        mdmHint: false,
      });
      const homeInit = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        rootFingerprint: ownerInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(owner, { pubkey: homeInit.publicDevice, mode: 'full' });

      const oldDeviceId = homeInit.config.deviceId;
      const oldDev4 = oldDeviceId.slice(0, 4);

      // Push legacy m1 + one v2 note from old device, and pull one note from owner
      const pushedV2 = addNote(memoryDir(home), {
        scope: 'user',
        type: 'fact',
        text: 'Pushed v2 note from old device.',
      }).note;
      const ownerNote = addNote(memoryDir(owner), {
        scope: 'user',
        type: 'fact',
        text: 'Owner note before rekey.',
      }).note;
      pushSync(owner);
      pushSync(home);
      pullSync(owner);
      pullSync(home);

      // Create an UNPUSHED note (+ unpushed update) and an UNPUSHED edit to owner's note on old device
      const stranded = addNote(memoryDir(home), {
        scope: 'user',
        type: 'fact',
        text: 'Unpushed note created before rekey.',
      }).note;
      updateNote(memoryDir(home), stranded.id, {
        text: 'Unpushed note updated before rekey.',
      });
      updateNote(memoryDir(home), ownerNote.id, {
        text: 'Owner note edited before rekey.',
      });

      // Re-key home with --new-device --force and enroll the new identity
      const rekeyed = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        newDevice: true,
        force: true,
        rootFingerprint: ownerInit.rootFingerprint,
        mdmHint: false,
      });
      expect(rekeyed.config.deviceId).not.toBe(oldDeviceId);
      enrollDevice(owner, { pubkey: rekeyed.publicDevice, mode: 'full' });

      // Push from re-keyed home and pull on owner: zero refused ops, all unpushed work arrives cleanly
      const pushedAfterRekey = pushSync(home);
      expect(pushedAfterRekey.pushed).toBe(true);
      const ownerPull = pullSync(owner);
      expect(ownerPull.refused).toBe(0);

      const ownerNotes = loadNotes(memoryDir(owner)).notes;
      expect(
        ownerNotes.some((n) => n.text === 'Unpushed note updated before rekey.')
      ).toBe(true);
      expect(ownerNotes.find((n) => n.id === ownerNote.id)?.text).toBe(
        'Owner note edited before rekey.'
      );
      expect(ownerNotes.filter((n) => n.id === pushedV2.id)).toHaveLength(1);

      // Legacy m1 continues to map cleanly in both directions after re-keying
      updateNote(memoryDir(home), 'm1', {
        text: 'Legacy note edited after rekey.',
      });
      pushSync(home);
      const ownerPullLegacy = pullSync(owner);
      expect(ownerPullLegacy.refused).toBe(0);
      expect(
        loadNotes(memoryDir(owner)).notes.find((n) => n.id === `m-${oldDev4}-1`)
          ?.text
      ).toBe('Legacy note edited after rekey.');

      updateNote(memoryDir(owner), `m-${oldDev4}-1`, {
        text: 'Legacy note edited back by owner.',
      });
      pushSync(owner);
      pullSync(home);
      expect(
        loadNotes(memoryDir(home)).notes.find((n) => n.id === 'm1')?.text
      ).toBe('Legacy note edited back by owner.');
    });

    test('should prevent text loss and converge across overlapping consolidations (cross-merge, fan-in, and edit race)', () => {
      const vault = makeBareVault();
      const a = makeWorkspace('ovcons-a');
      const b = makeWorkspace('ovcons-b');

      const aInit = initSync(a, {
        vault,
        name: 'a',
        bootstrap: true,
        mdmHint: false,
      });
      const bInit = initSync(b, {
        vault,
        name: 'b',
        mode: 'full',
        rootFingerprint: aInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(a, { pubkey: bInit.publicDevice, mode: 'full' });

      const t0 = new Date('2026-12-01T09:00:00.000Z');
      const t1 = new Date('2026-12-01T10:00:00.000Z');
      const t2 = new Date('2026-12-01T10:05:00.000Z');
      const t3 = new Date('2026-12-01T10:10:00.000Z');

      // Scenario 1: Cross-merge (A merges n1+n2 -> n1 & deletes n2; B merges n1+n2 -> n2 & deletes n1)
      const n1 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Use pnpm 12 for installs.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;
      const n2 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Corepack pins pnpm 12.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;

      // Scenario 2: Fan-in merge (A merges k1+k2 -> k1; B merges k1+k3 -> k1 concurrently)
      const k1 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Base docker memory fact.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;
      const k2 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Docker needs 8 GB RAM.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;
      const k3 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Docker needs VirtioFS enabled.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;

      // Scenario 3: Merge-delete races with a concurrent direct edit on the source note
      const r1 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Deploy uses staging bucket.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;
      const r2 = addNote(
        memoryDir(a),
        {
          scope: 'user',
          type: 'fact',
          text: 'Staging bucket is in us-east.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;

      pushSync(a, { now: t0 });
      pullSync(b, { now: t0 });

      const consSrc = { via: 'consolidate' };

      // Machine A runs consolidation at t1 (before seeing B)
      updateNote(
        memoryDir(a),
        n1.id,
        { text: 'Use pnpm 12 pinned via Corepack.' },
        { now: t1, source: consSrc }
      );
      deleteNote(memoryDir(a), n2.id, `merged into ${n1.id}`, {
        now: t1,
        source: consSrc,
      });

      updateNote(
        memoryDir(a),
        k1.id,
        { text: 'Docker needs 8 GB RAM.' },
        { now: t1, source: consSrc }
      );
      deleteNote(memoryDir(a), k2.id, `merged into ${k1.id}`, {
        now: t1,
        source: consSrc,
      });

      // Machine B directly edits r2 at t1 (newer critical detail)
      updateNote(
        memoryDir(b),
        r2.id,
        { text: 'Staging bucket moved to ap-northeast-1.' },
        { now: t1, source: { via: 'extract' } }
      );

      // Machine B runs overlapping consolidation at t2 (before seeing A)
      updateNote(
        memoryDir(b),
        n2.id,
        { text: 'Corepack pins pnpm 12 for installs.' },
        { now: t2, source: consSrc }
      );
      deleteNote(memoryDir(b), n1.id, `merged into ${n2.id}`, {
        now: t2,
        source: consSrc,
      });

      updateNote(
        memoryDir(b),
        k1.id,
        { text: 'Docker needs VirtioFS enabled.' },
        { now: t2, source: consSrc }
      );
      deleteNote(memoryDir(b), k3.id, `merged into ${k1.id}`, {
        now: t2,
        source: consSrc,
      });

      // Machine A runs consolidation on stale r2 at t2 (before seeing B's edit to r2)
      updateNote(
        memoryDir(a),
        r1.id,
        { text: 'Deploy uses staging bucket in us-east.' },
        { now: t2, source: consSrc }
      );
      deleteNote(memoryDir(a), r2.id, `merged into ${r1.id}`, {
        now: t2,
        source: consSrc,
      });

      pushSync(a, { now: t3 });
      pushSync(b, { now: t3 });
      pullSync(a, { now: t3 });
      pullSync(b, { now: t3 });

      const notesA = loadNotes(memoryDir(a)).notes;
      const notesB = loadNotes(memoryDir(b)).notes;

      for (const notes of [notesA, notesB]) {
        // Scenario 1: Neither machine loses both notes; both converge to n1 active with merged text
        expect(notes.find((n) => n.id === n1.id)).toMatchObject({
          status: 'active',
          text: 'Use pnpm 12 pinned via Corepack.',
        });
        expect(notes.find((n) => n.id === n2.id)?.status).toBe('deleted');

        // Scenario 2: Both k2's fact (merged into k1) and k3's fact (kept active) survive
        expect(notes.find((n) => n.id === k1.id)).toMatchObject({
          status: 'active',
          text: 'Docker needs 8 GB RAM.',
        });
        expect(notes.find((n) => n.id === k2.id)?.status).toBe('deleted');
        expect(notes.find((n) => n.id === k3.id)).toMatchObject({
          status: 'active',
          text: 'Docker needs VirtioFS enabled.',
        });

        // Scenario 3: r2's concurrent edit survives stale merge-delete
        expect(notes.find((n) => n.id === r2.id)).toMatchObject({
          status: 'active',
          text: 'Staging bucket moved to ap-northeast-1.',
        });
      }
    });

    test('should handle unpushed legacy notes, promoted machine notes, cross-vault migration, consecutive undo, and local artifact deletion across re-keying and sync', () => {
      // The test passes fixed times to sync calls, but init and enrollment use the
      // clock; pin it to the same morning so the run does not depend on today.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-01T08:00:00.000Z'));
      const vault1 = makeBareVault('r3-v1.git');
      const vault2 = makeBareVault('r3-v2.git');
      const owner = makeWorkspace('r3-owner');
      const home = makeWorkspace('r3-home');
      const peer2 = makeWorkspace('r3-peer2');

      // r3-1: Pre-sync legacy m1 (user) and m2 (repo, initially not allowlisted)
      addNote(memoryDir(home), {
        scope: 'user',
        type: 'fact',
        text: 'Legacy user note m1.',
      });
      addNote(memoryDir(home), {
        scope: 'repo',
        repo: 'kyoten',
        type: 'fact',
        text: 'Legacy repo note m2.',
      });

      const ownerInit = initSync(owner, {
        vault: vault1,
        name: 'owner',
        bootstrap: true,
        mdmHint: false,
      });
      const homeInit = initSync(home, {
        vault: vault1,
        name: 'home',
        mode: 'full',
        rootFingerprint: ownerInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(owner, { pubkey: homeInit.publicDevice, mode: 'full' });

      const tBase = new Date('2026-12-01T09:00:00.000Z');
      // r3-2: Machine-scope note on old device, plus a note pulled from owner
      const machNote = addNote(
        memoryDir(home),
        {
          scope: 'machine',
          type: 'fact',
          text: 'Machine note to be promoted after rekey.',
        },
        { now: tBase }
      ).note;
      const ownerNote = addNote(
        memoryDir(owner),
        {
          scope: 'user',
          type: 'fact',
          text: 'Owner note from vault 1.',
        },
        { now: tBase }
      ).note;
      pushSync(owner, { now: tBase });
      pushSync(home, { now: tBase });
      pullSync(owner, { now: tBase });
      pullSync(home, { now: tBase });

      // Same-vault re-key on home
      const rekeyed = initSync(home, {
        vault: vault1,
        name: 'home',
        mode: 'full',
        newDevice: true,
        force: true,
        rootFingerprint: ownerInit.rootFingerprint,
        now: tBase,
        mdmHint: false,
      });
      enrollDevice(owner, {
        pubkey: rekeyed.publicDevice,
        mode: 'full',
        now: tBase,
      });

      // Now allowlist kyoten (r3-1) and promote the machine note (r3-2)
      addSyncRepo(home, 'kyoten');
      const rehomedMach = loadNotes(memoryDir(home)).notes.find(
        (n) => n.text === 'Machine note to be promoted after rekey.'
      );
      expect(rehomedMach).toBeTruthy();
      expect(rehomedMach?.id).not.toBe(machNote.id);
      updateNote(
        memoryDir(home),
        /** @type {string} */ (rehomedMach?.id),
        {
          scope: 'user',
        },
        { now: tBase }
      );

      pushSync(home, { now: tBase });
      const ownerPull1 = pullSync(owner, { now: tBase });
      expect(ownerPull1.refused).toBe(0);
      const ownerNotes1 = loadNotes(memoryDir(owner)).notes;
      expect(ownerNotes1.some((n) => n.text === 'Legacy repo note m2.')).toBe(
        true
      );
      expect(
        ownerNotes1.some(
          (n) => n.text === 'Machine note to be promoted after rekey.'
        )
      ).toBe(true);

      // r3-4: Consecutive undoLast calls on full sync host revert both Job 2 and Job 1
      const t0 = new Date('2026-12-01T10:00:00.000Z');
      const t1 = new Date('2026-12-01T10:05:00.000Z');
      const t2 = new Date('2026-12-01T10:10:00.000Z');
      const t3 = new Date('2026-12-01T10:15:00.000Z');
      const t4 = new Date('2026-12-01T10:20:00.000Z');
      const chain = addNote(
        memoryDir(home),
        {
          scope: 'user',
          type: 'fact',
          text: 'V0 baseline.',
          source: { via: 'extract' },
        },
        { now: t0 }
      ).note;
      pushSync(home, { now: t0 });
      pullSync(owner, { now: t0 });

      takeSnapshot(home, { reason: 'extract', now: t1, detail: 'job1' });
      updateNote(
        memoryDir(home),
        chain.id,
        { text: 'V1 after job 1.' },
        { now: t1, source: { via: 'extract' } }
      );
      pushSync(home, { now: t1 });

      takeSnapshot(home, { reason: 'extract', now: t2, detail: 'job2' });
      updateNote(
        memoryDir(home),
        chain.id,
        { text: 'V2 after job 2.' },
        { now: t2, source: { via: 'extract' } }
      );
      pushSync(home, { now: t2 });
      pullSync(owner, { now: t2 });
      expect(
        loadNotes(memoryDir(owner)).notes.find((n) => n.id === chain.id)?.text
      ).toBe('V2 after job 2.');

      undoLast(home, { now: t3 });
      expect(
        loadNotes(memoryDir(home)).notes.find((n) => n.id === chain.id)?.text
      ).toBe('V1 after job 1.');
      undoLast(home, { now: t4 });
      expect(
        loadNotes(memoryDir(home)).notes.find((n) => n.id === chain.id)?.text
      ).toBe('V0 baseline.');

      pushSync(home, { now: t4 });
      pullSync(owner, { now: t4 });
      expect(
        loadNotes(memoryDir(owner)).notes.find((n) => n.id === chain.id)?.text
      ).toBe('V0 baseline.');

      // r3-6: Unpushed local deletion of personalization.json / instructions.md is quarantined on pull
      const t5 = new Date('2026-12-01T11:00:00.000Z');
      const t6 = new Date('2026-12-01T11:05:00.000Z');
      writePersonalization(memoryDir(home), { callMe: 'InitialUser' });
      fs.writeFileSync(
        path.join(memoryDir(home), INSTRUCTIONS_FILE),
        'Initial rules.\n',
        'utf-8'
      );
      pushSync(home, { now: t5 });
      pullSync(owner, { now: t5 });

      // Owner updates both and pushes, while home deletes both locally without pushing
      writePersonalization(memoryDir(owner), { callMe: 'RemoteUser' });
      fs.writeFileSync(
        path.join(memoryDir(owner), INSTRUCTIONS_FILE),
        'Remote rules.\n',
        'utf-8'
      );
      pushSync(owner, { now: t6 });
      fs.rmSync(path.join(memoryDir(home), 'personalization.json'));
      fs.rmSync(path.join(memoryDir(home), INSTRUCTIONS_FILE));

      const delPull = pullSync(home, { now: t6 });
      expect(delPull.personalizationUpdated).toBe(false);
      expect(delPull.instructionsUpdated).toBe(false);
      expect(delPull.quarantined).toBe(2);
      expect(
        fs.existsSync(path.join(memoryDir(home), 'personalization.json'))
      ).toBe(false);
      expect(fs.existsSync(path.join(memoryDir(home), INSTRUCTIONS_FILE))).toBe(
        false
      );

      // r3-3: Migrating home to a completely new vault (sameVault: false) strips syncedAt so vault 1 pulled notes export to vault 2
      const migrated = initSync(home, {
        vault: vault2,
        name: 'home-v2',
        mode: 'full',
        bootstrap: true,
        newDevice: true,
        force: true,
        mdmHint: false,
      });
      const peer2Init = initSync(peer2, {
        vault: vault2,
        name: 'peer2',
        mode: 'receive',
        rootFingerprint: migrated.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(home, { pubkey: peer2Init.publicDevice, mode: 'receive' });

      pushSync(home);
      const peer2Pull = pullSync(peer2);
      expect(peer2Pull.refused).toBe(0);
      expect(
        loadNotes(memoryDir(peer2)).notes.some((n) => n.text === ownerNote.text)
      ).toBe(true);
    });

    test('B1: preserves remote ops targeting locally deleted notes so undelete converges cleanly', () => {
      const vault = makeBareVault();
      const home = makeWorkspace('home');
      const peer = makeWorkspace('peer');
      const t0 = new Date('2026-12-01T10:00:00.000Z');
      const t1 = new Date('2026-12-01T10:01:00.000Z');
      const t2 = new Date('2026-12-01T10:02:00.000Z');
      const t3 = new Date('2026-12-01T10:03:00.000Z');

      const hInit = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        bootstrap: true,
        mdmHint: false,
      });
      const pInit = initSync(peer, {
        vault,
        name: 'peer',
        mode: 'full',
        rootFingerprint: hInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(home, { pubkey: pInit.publicDevice, mode: 'full' });

      const { note } = addNote(
        memoryDir(home),
        {
          text: 'Original note text.',
          scope: 'user',
          type: 'fact',
          tags: ['b1'],
        },
        { now: t0 }
      );
      pushSync(home, { now: t0 });
      pullSync(peer, { now: t0 });

      // Peer edits before home deletes, without pushing yet
      updateNote(
        memoryDir(peer),
        note.id,
        { text: 'Peer edited text.' },
        { now: t1 }
      );

      // Home snapshots and deletes note, then pushes
      takeSnapshot(home, { reason: 'extract', now: t2, detail: 'del' });
      deleteNote(memoryDir(home), note.id, 'bad merge', {
        now: t2,
        source: { via: 'extract' },
      });
      pushSync(home, { now: t2 });

      // Peer pushes its earlier edit; home pulls while note is locally deleted
      pushSync(peer, { now: t2 });
      const homePull = pullSync(home, { now: t2 });
      expect(homePull.applied).toBe(0);
      expect(loadNotes(memoryDir(home)).problems).toEqual([]);

      // Peer pulls home's delete, then home undoes the delete and both sync
      pullSync(peer, { now: t2 });
      undoLast(home, { now: t3 });
      pushSync(home, { now: t3 });
      pullSync(peer, { now: t3 });

      const homeLoaded = loadNotes(memoryDir(home));
      const peerLoaded = loadNotes(memoryDir(peer));
      expect(homeLoaded.problems).toEqual([]);
      expect(peerLoaded.problems).toEqual([]);
      expect(homeLoaded.notes.find((n) => n.id === note.id)).toMatchObject({
        status: 'active',
        text: 'Peer edited text.',
      });
      expect(peerLoaded.notes.find((n) => n.id === note.id)).toMatchObject({
        status: 'active',
        text: 'Peer edited text.',
      });
    });

    test('B2: revoking another device before first push does not confirm first push', () => {
      const vault = makeBareVault();
      const home = makeWorkspace('home');
      const peer = makeWorkspace('peer');

      const hInit = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        bootstrap: true,
        mdmHint: false,
      });
      const pInit = initSync(peer, {
        vault,
        name: 'peer',
        mode: 'receive',
        rootFingerprint: hInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(home, { pubkey: pInit.publicDevice, mode: 'receive' });
      expect(isFirstPushConfirmed(home)).toBe(false);

      revokeDevice(home, pInit.publicDevice.deviceId);
      expect(isFirstPushConfirmed(home)).toBe(false);

      // Cursor files written before firstPushConfirmed existed still infer true when pushed.seq > 0
      const cursorsFile = path.join(syncDir(home), 'cursors.json');
      const raw = JSON.parse(fs.readFileSync(cursorsFile, 'utf-8'));
      delete raw.firstPushConfirmed;
      fs.writeFileSync(cursorsFile, JSON.stringify(raw, null, 2), 'utf-8');
      expect(isFirstPushConfirmed(home)).toBe(true);
    });

    test('B4: consolidating A into K while peer deletes K converges both devices', () => {
      const vault = makeBareVault();
      const home = makeWorkspace('home');
      const peer = makeWorkspace('peer');
      const t0 = new Date('2026-12-01T10:00:00.000Z');
      const t1 = new Date('2026-12-01T10:01:00.000Z');
      const t2 = new Date('2026-12-01T10:02:00.000Z');
      const t3 = new Date('2026-12-01T10:03:00.000Z');

      const hInit = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        bootstrap: true,
        mdmHint: false,
      });
      const pInit = initSync(peer, {
        vault,
        name: 'peer',
        mode: 'full',
        rootFingerprint: hInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(home, { pubkey: pInit.publicDevice, mode: 'full' });

      const { note: noteA } = addNote(
        memoryDir(home),
        {
          text: 'Fact A for merge.',
          scope: 'user',
          type: 'fact',
          tags: ['b4'],
        },
        { now: t0 }
      );
      const { note: noteK } = addNote(
        memoryDir(home),
        { text: 'Fact K keeper.', scope: 'user', type: 'fact', tags: ['b4'] },
        { now: t0 }
      );
      pushSync(home, { now: t0 });
      pullSync(peer, { now: t0 });

      // Home merges A into K and pushes
      updateNote(
        memoryDir(home),
        noteK.id,
        { text: 'Fact K keeper + Fact A for merge.' },
        { now: t1, source: { via: 'consolidate' } }
      );
      deleteNote(memoryDir(home), noteA.id, `merged into ${noteK.id}`, {
        now: t2,
        source: { via: 'consolidate' },
      });
      pushSync(home, { now: t2 });

      // Peer deletes K by hand before pulling
      deleteNote(memoryDir(peer), noteK.id, 'no longer needed', { now: t3 });

      pullSync(peer, { now: t3 });
      pushSync(peer, { now: t3 });
      pullSync(home, { now: t3 });

      for (const host of [home, peer]) {
        const loaded = loadNotes(memoryDir(host));
        expect(loaded.problems).toEqual([]);
        expect(loaded.notes.find((n) => n.id === noteA.id)?.status).toBe(
          'deleted'
        );
        expect(loaded.notes.find((n) => n.id === noteK.id)?.status).toBe(
          'deleted'
        );
      }
    });

    test('B5: re-keying does not duplicate a legacy machine note promoted to user', () => {
      const vault = makeBareVault();
      const home = makeWorkspace('home');
      const peer = makeWorkspace('peer');
      const t0 = new Date('2026-12-01T10:00:00.000Z');
      const t1 = new Date('2026-12-01T10:01:00.000Z');
      const t2 = new Date('2026-12-01T10:02:00.000Z');

      // Create a legacy machine-scoped note before sync init
      const { note: legacy } = addNote(
        memoryDir(home),
        {
          text: 'Legacy promoted fact.',
          scope: 'machine',
          type: 'fact',
          tags: ['b5'],
        },
        { now: t0 }
      );
      expect(legacy.id).toBe('m1');

      const pInit = initSync(peer, {
        vault,
        name: 'peer',
        mode: 'full',
        bootstrap: true,
        mdmHint: false,
      });
      const hInit = initSync(home, {
        vault,
        name: 'home',
        mode: 'full',
        rootFingerprint: pInit.rootFingerprint,
        mdmHint: false,
      });
      enrollDevice(peer, { pubkey: hInit.publicDevice, mode: 'full' });

      // Initial push skips machine-local m1; then promote m1 to user and push
      pushSync(home, { now: t0 });
      updateNote(memoryDir(home), legacy.id, { scope: 'user' }, { now: t1 });
      pushSync(home, { now: t1 });
      pullSync(peer, { now: t1 });
      expect(
        loadNotes(memoryDir(peer)).notes.filter(
          (n) => n.text === 'Legacy promoted fact.'
        )
      ).toHaveLength(1);

      // Re-key home on the same vault and push another op on m1
      const rekeyed = initSync(home, {
        vault,
        name: 'home-rekeyed',
        mode: 'full',
        rootFingerprint: pInit.rootFingerprint,
        newDevice: true,
        force: true,
        mdmHint: false,
      });
      enrollDevice(peer, { pubkey: rekeyed.publicDevice, mode: 'full' });
      const savedCursors = JSON.parse(
        fs.readFileSync(path.join(syncDir(home), 'cursors.json'), 'utf-8')
      );
      expect(savedCursors.legacyExportTags?.m1).toBe(
        hInit.publicDevice.deviceId.slice(0, 4)
      );
      updateNote(
        memoryDir(home),
        legacy.id,
        { text: 'Legacy promoted fact updated.' },
        { now: t2 }
      );
      pushSync(home, { now: t2 });
      pullSync(peer, { now: t2 });

      const peerNotes = loadNotes(memoryDir(peer)).notes;
      expect(peerNotes).toHaveLength(1);
      expect(peerNotes[0].id).toBe(
        `m-${hInit.publicDevice.deviceId.slice(0, 4)}-1`
      );
    });
  }
);
