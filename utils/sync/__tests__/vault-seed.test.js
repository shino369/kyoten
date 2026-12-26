import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  addNote,
  deleteNote,
  loadNotes,
  memoryDir,
  readLog,
  setPinned,
  updateNote,
} from '../../memory/store.js';
import { renderStored } from '../../memory/render.js';
import {
  writePersonalization,
  readPersonalization,
} from '../../memory/personalize.js';
import { runCli } from '../cli.js';
import {
  GENESIS_HASH,
  decryptBatch,
  encryptBatch,
  signObject,
} from '../crypto.js';
import {
  enrollDevice,
  initSync,
  pullSync,
  pushSync,
  revokeDevice,
  seedDevice,
  syncDir,
  syncStatus,
} from '../vault.js';
import {
  TIMEOUT,
  mutateBareVault,
  useVaultTmp,
  makeBareVault,
  makeWorkspace,
} from './support/vault.js';

useVaultTmp();

/** @param {string} root @param {string[]} args */
function cli(root, args) {
  /** @type {string[]} */
  const lines = [];
  runCli(args, { rootDir: root, cwd: root, out: (s) => lines.push(s) });
  return lines.join('\n');
}
function setup() {
  const vault = makeBareVault();
  const home = makeWorkspace('home');
  const owner = initSync(home, {
    vault,
    name: 'home',
    mode: 'full',
    bootstrap: true,
  });
  const join = (/** @type {string} */ name, mode = 'receive') => {
    const root = makeWorkspace(name);
    const init = initSync(root, {
      vault,
      name,
      mode,
      rootPublicKey: owner.rootPublicKey,
    });
    return { root, ...init };
  };
  return { home, owner, join, dir: memoryDir(home) };
}

describe('device bootstrap', { timeout: TIMEOUT }, () => {
  test('seeding before initialization leaves no lock or sync directory', () => {
    const root = makeWorkspace('unused');
    expect(() => seedDevice(root, 'abcd1234')).toThrow(/not initialized/);
    expect(fs.existsSync(syncDir(root))).toBe(false);
  });

  test.each(['dirty', 'ahead'])(
    'a vault with pending changes (%s) blocks publication before advancing enrollment',
    (state) => {
      const { home, owner, join } = setup();
      const late = join('late');
      const live = path.join(syncDir(home), 'vault');
      const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) => {
        const result = spawnSync('git', ['-C', cwd, ...args], {
          encoding: 'utf8',
          windowsHide: true,
        });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      const before = git(owner.config.vault, ['rev-parse', 'HEAD']);
      const cursors = syncStatus(home).cursors;
      if (state === 'dirty')
        fs.writeFileSync(path.join(live, 'pending'), 'unfinished');
      else
        git(live, [
          '-c',
          'user.name=test',
          '-c',
          'user.email=test@example.test',
          'commit',
          '--no-gpg-sign',
          '--allow-empty',
          '-m',
          'Pending vault change',
        ]);
      expect(() =>
        enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true })
      ).toThrow(/pending vault/i);
      expect(git(owner.config.vault, ['rev-parse', 'HEAD'])).toBe(before);
      expect(syncStatus(home).cursors).toEqual(cursors);
    }
  );

  test('a different authenticated batch cannot replace the pinned enrollment snapshot', () => {
    const { home, join, dir, owner } = setup();
    addNote(dir, { scope: 'user', type: 'fact', text: 'Published.' });
    pushSync(home);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    mutateBareVault(owner.config.vault, (clone) => {
      const stream = path.join(clone, 'ops', owner.config.deviceId);
      fs.copyFileSync(
        path.join(stream, '000001.enc.json'),
        path.join(stream, '000002.enc.json')
      );
    });
    expect(() => pullSync(late.root)).toThrow(
      /snapshot does not match enrollment/
    );
    expect(loadNotes(memoryDir(late.root)).notes).toEqual([]);
  });

  test.each([
    ['peer signature', /owner authorization/],
    ['wrong target', /owner authorization/],
    ['wrong header', /owner authorization/],
    ['non-add', /snapshot/],
    ['future date', /snapshot/],
    ['null payload', /snapshot/],
    ['missing ops', /snapshot/],
    ['invalid stamps', /snapshot/],
    ['reserved field', /snapshot/],
    ['invalid guards', /snapshot/],
    ['invalid guard entry', /snapshot/],
    ['invalid second note', /snapshot/],
    ['duplicate op id', /snapshot/],
    ['duplicate note id', /snapshot/],
    ['invalid instructions', /snapshot/],
    ['invalid personas', /snapshot/],
    ['invalid settings clocks', /snapshot/],
    ['ordinary batch', null],
  ])(
    'checks snapshot boundaries for %s before storing notes',
    (kind, error) => {
      const { home, owner, join } = setup();
      const late = join('late');
      enrollDevice(home, { pubkey: late.publicDevice });
      const author = join('writer', 'full');
      enrollDevice(home, { pubkey: author.publicDevice, mode: 'full' });
      // Ephemeral identities from this test's isolated vault.
      const identity = (/** @type {string} */ root) =>
        JSON.parse(
          fs.readFileSync(path.join(syncDir(root), 'identity.json'), 'utf8')
        );
      const writerKey = identity(author.root).ed25519PrivateKey;
      const device = author.config.deviceId;
      const at = '2025-01-01T00:00:00.000Z';
      const header = {
        version: 1,
        deviceId: device,
        epoch: 3,
        seq: 1,
        prevHash: GENESIS_HASH,
        createdAt: at,
      };
      const add = {
        op: 'add',
        device,
        at,
        opId: device + '-1',
        note: {
          id: 'm-' + device.slice(0, 4) + '-1',
          scope: 'user',
          type: 'fact',
          text: 'Example fact.',
        },
      };
      const day = at.slice(0, 10);
      const seedDates = { created: day, updated: day, checked: null };
      /** @type {Record<string, unknown>} */
      const op = {
        ...add,
        seedDates,
        ...(kind === 'non-add' && { op: 'update' }),
        ...(kind === 'future date' && {
          seedDates: { ...seedDates, checked: '2999-01-01' },
        }),
        ...(kind === 'invalid stamps' && { seedStamps: { pinned: 123 } }),
        ...(kind === 'reserved field' && {
          seedStamps: { constructor: '001735689600000-0000-aaaa\0aaaa-1' },
        }),
        ...(kind === 'invalid guards' && { seedGuards: {} }),
        ...(kind === 'invalid guard entry' && { seedGuards: [{ before: 1 }] }),
      };
      const ops = [op];
      if (kind === 'duplicate op id')
        ops.push({
          ...op,
          note: { ...add.note, id: 'm-' + device.slice(0, 4) + '-2' },
        });
      if (kind === 'duplicate note id')
        ops.push({ ...op, opId: device + '-2' });
      if (kind === 'invalid second note')
        ops.push({
          ...op,
          opId: device + '-2',
          note: { ...add.note, text: '', id: 'm-' + device.slice(0, 4) + '-2' },
        });
      const seed = {
        kind: 'kyoten-current-v1',
        header: kind === 'wrong header' ? { ...header, seq: 2 } : header,
        target: kind === 'wrong target' ? device : late.config.deviceId,
        data:
          kind === 'null payload'
            ? null
            : kind === 'missing ops'
              ? {}
              : {
                  ops,
                  ...(kind === 'invalid instructions' && { instructions: [] }),
                  ...(kind === 'invalid personas' && {
                    personas: { codex: [] },
                  }),
                  ...(kind === 'invalid settings clocks' && {
                    artifactHlcs: { instructions: 'bad' },
                  }),
                },
      };
      const payload =
        kind === 'ordinary batch'
          ? {
              ops: [{ seedDates }, { seedStamps: {} }, { seedGuards: [] }].map(
                (fields, i) => ({
                  ...add,
                  ...fields,
                  opId: device + '-' + (i + 1),
                  note: {
                    ...add.note,
                    id: 'm-' + device.slice(0, 4) + '-' + (i + 1),
                  },
                })
              ),
            }
          : {
              seed,
              signature: signObject(
                seed,
                kind === 'peer signature'
                  ? writerKey
                  : identity(home).rootPrivateKey
              ),
            };
      const envelope = encryptBatch({
        header,
        payload,
        recipients: [late.publicDevice],
        authorPrivateKey: writerKey,
      });
      mutateBareVault(owner.config.vault, (clone) => {
        const stream = path.join(clone, 'ops', device);
        fs.mkdirSync(stream, { recursive: true });
        fs.writeFileSync(
          path.join(stream, '000001.enc.json'),
          JSON.stringify(envelope)
        );
      });
      if (error) {
        expect(() => pullSync(late.root)).toThrow(error);
        expect(syncStatus(late.root).cursors?.pulled[device]).toBeUndefined();
      } else expect(pullSync(late.root).refused).toBe(3);
      expect(readLog(memoryDir(late.root)).ops).toEqual([]);
    }
  );

  test('a replacement inherits accepted notes but never unpulled writes from a retired author', () => {
    const { home, join } = setup();
    const old = join('retired', 'full');
    enrollDevice(home, { pubkey: old.publicDevice, mode: 'full' });
    const dir = memoryDir(old.root);
    const n = addNote(dir, {
      scope: 'user',
      type: 'fact',
      text: 'Approved before retirement.',
    }).note;
    pushSync(old.root);
    pullSync(home);
    updateNote(dir, n.id, { text: 'Unaccepted revision.' });
    pushSync(old.root);
    revokeDevice(home, old.config.deviceId);
    const replacement = join('replacement');
    enrollDevice(home, { pubkey: replacement.publicDevice, withCurrent: true });
    const pulled = pullSync(replacement.root);
    expect(pulled.refused).toBeGreaterThanOrEqual(2);
    expect(loadNotes(memoryDir(replacement.root)).notes).toEqual([n]);
  });

  test('private edits before promotion never travel with a shared note or block its snapshot', () => {
    const { home, join, dir } = setup();
    const early = join('early');
    enrollDevice(home, { pubkey: early.publicDevice });
    const n = addNote(dir, {
      scope: 'machine',
      type: 'fact',
      text: 'Local draft.',
    }).note;
    setPinned(dir, n.id, true);
    updateNote(dir, n.id, { text: 'Private intermediate draft.' });
    updateNote(dir, n.id, { scope: 'user', text: 'Final shared text.' });
    pushSync(home);
    pullSync(early.root);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    pullSync(late.root);
    for (const device of [late, early]) {
      const target = memoryDir(device.root);
      expect(loadNotes(target).notes[0]).toMatchObject({
        id: n.id,
        text: 'Final shared text.',
        pinned: true,
      });
      expect(
        fs.readFileSync(path.join(target, 'log.jsonl'), 'utf8')
      ).not.toContain('draft');
    }
  });
  test('a concurrent deletion aborts enrollment without leaving a stale snapshot to publish later', () => {
    const { home, dir, join } = setup();
    const peer = join('writer', 'full');
    enrollDevice(home, { pubkey: peer.publicDevice, mode: 'full' });
    const note = addNote(dir, {
      scope: 'user',
      type: 'fact',
      text: 'Retired during enrollment.',
    }).note;
    pushSync(home);
    pullSync(peer.root);
    deleteNote(memoryDir(peer.root), note.id, 'Retired.');
    const late = join('late');
    let raced = false;
    /** @type {import('../../spawn.js').Spawn} */
    const run = (bin, args, opts) => {
      if (!raced && args.includes('push')) {
        raced = true;
        pushSync(peer.root);
      }
      return spawnSync(bin, args, opts);
    };
    expect(() =>
      enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true, run })
    ).toThrow(/push|changed/i);
    expect(raced).toBe(true);
    pullSync(home);
    expect(
      syncStatus(home).devices?.some((d) => d.deviceId === late.config.deviceId)
    ).toBe(false);
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    pullSync(late.root);
    expect(loadNotes(memoryDir(late.root)).notes).toHaveLength(0);
  });

  test('a pin on the issuer does not suppress an earlier offline edit to another field', () => {
    const { home, join, dir } = setup();
    const peer = join('writer', 'full');
    enrollDevice(home, { pubkey: peer.publicDevice, mode: 'full' });
    const note = addNote(
      dir,
      { scope: 'user', type: 'fact', text: 'Initial text.' },
      { now: new Date('2025-01-01') }
    ).note;
    pushSync(home);
    pullSync(peer.root);
    updateNote(
      memoryDir(peer.root),
      note.id,
      { text: 'Offline edit.' },
      { now: new Date('2025-01-02') }
    );
    setPinned(dir, note.id, true, { now: new Date('2025-01-03') });
    pushSync(home);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    pullSync(late.root);
    pushSync(peer.root);
    pullSync(late.root);
    pullSync(home);
    expect(loadNotes(dir).notes[0]).toMatchObject({
      text: 'Offline edit.',
      pinned: true,
    });
    expect(loadNotes(memoryDir(late.root)).notes).toEqual(loadNotes(dir).notes);
  });
  test('a promotion before first push is included without its old private text', () => {
    const { home, join, dir } = setup();
    const note = addNote(dir, {
      scope: 'machine',
      type: 'fact',
      text: 'Private prototype.',
    }).note;
    updateNote(dir, note.id, { scope: 'user', text: 'Published final.' });
    expect(pushSync(home).batch?.ops).toBe(1);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    expect(pullSync(late.root).applied).toBe(1);
    const log = fs.readFileSync(
      path.join(memoryDir(late.root), 'log.jsonl'),
      'utf8'
    );
    expect(log).toContain('Published final.');
    expect(log).not.toContain('Private prototype.');
  });

  test('a later pin does not refresh the dates of an old fact', () => {
    const { home, join, dir } = setup();
    const note = addNote(
      dir,
      { scope: 'user', type: 'fact', text: 'Old unverified fact.' },
      { now: new Date('2024-01-01') }
    ).note;
    setPinned(dir, note.id, true);
    pushSync(home);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    pullSync(late.root);
    expect(loadNotes(memoryDir(late.root)).notes).toEqual(loadNotes(dir).notes);
  });

  test('a signed enrollment requires its referenced seed before consuming newer deltas', () => {
    const { home, join, dir, owner } = setup();
    addNote(dir, { scope: 'user', type: 'fact', text: 'Published.' });
    pushSync(home);
    const late = join('late');
    enrollDevice(home, { pubkey: late.publicDevice, withCurrent: true });
    mutateBareVault(owner.config.vault, (clone) => {
      fs.renameSync(
        path.join(clone, 'ops', owner.config.deviceId, '000002.enc.json'),
        path.join(clone, 'omitted')
      );
    });
    expect(() => pullSync(late.root)).toThrow(/snapshot.*missing/i);
    expect(loadNotes(memoryDir(late.root)).notes).toHaveLength(0);
  });
  test('filters disallowed repositories and handles digests, malformed logs and enrollment restrictions', () => {
    const { home, join, dir } = setup();
    const late = join('late');
    const other = join('other', 'full');
    const id = late.config.deviceId;
    enrollDevice(home, { pubkey: late.publicDevice });
    enrollDevice(home, { pubkey: other.publicDevice, mode: 'full' });
    expect(() => cli(home, ['device', 'seed'])).toThrow(/one active/);
    expect(() =>
      enrollDevice(home, {
        pubkey: JSON.stringify(late.publicDevice),
        withCurrent: true,
      })
    ).toThrow(/already enrolled/);
    cli(home, ['mode', 'receive']);
    expect(() =>
      enrollDevice(home, {
        pubkey: join('extra').publicDevice,
        withCurrent: true,
      })
    ).toThrow(/owner/);
    cli(home, ['mode', 'full']);
    cli(home, ['repos', 'add', 'allowed']);
    cli(home, ['repos', 'add', 'remove-me']);
    for (const repo of ['allowed', 'remove-me']) {
      addNote(dir, {
        scope: 'repo',
        type: 'fact',
        text: 'Published in ' + repo,
        repo,
        repoHash: '1234567890abcdef',
        unchecked: true,
      });
      addNote(dir, {
        scope: 'machine',
        type: 'episode',
        text: 'Work on ' + repo,
        source: { via: 'digest', task: 'done', repo },
      });
    }
    pushSync(home);
    cli(home, ['repos', 'rm', 'remove-me']);
    addNote(memoryDir(other.root), {
      scope: 'user',
      type: 'preference',
      text: 'From another full device.',
    });
    pushSync(other.root);
    const seed = ['device', 'seed', id];
    expect(() => cli(home, seed)).toThrow(/vault has changed/i);
    pullSync(home);
    expect(JSON.parse(cli(home, [...seed, '--json'])).notes).toBe(3);
    expect(pullSync(late.root).applied).toBe(5);
    const fresh = join('fresh');
    enrollDevice(home, { pubkey: fresh.publicDevice, withCurrent: true });
    expect(pullSync(fresh.root).applied).toBe(3);
    const notes = loadNotes(memoryDir(fresh.root)).notes;
    expect(notes.find((n) => n.type === 'episode')?.source.machine).toBe(
      'home'
    );
    expect(notes.find((n) => n.scope === 'repo')?.checked).toBeNull();
    expect(JSON.stringify(notes)).not.toContain('remove-me');
    fs.appendFileSync(path.join(dir, 'log.jsonl'), 'broken\n');
    expect(() => cli(home, seed)).toThrow(/damaged/);
  });
  test('new receiver gets only the current shared state, including peer notes, followed by normal edits', () => {
    const { home, owner, join, dir } = setup();
    const peer = join('peer', 'full');
    enrollDevice(home, { pubkey: peer.publicDevice, mode: 'full' });
    const remote = addNote(memoryDir(peer.root), {
      scope: 'user',
      type: 'fact',
      text: 'Peer fact.',
    }).note;
    pushSync(peer.root);
    pullSync(home);
    const add = (/** @type {string} */ text) =>
      addNote(dir, { text, scope: 'user', type: 'preference' }).note;
    const keep = add('ORIGINAL_VERSION');
    const retired = add('DELETED_BODY');
    const demoted = add('NOW_MACHINE');
    addNote(dir, {
      scope: 'repo',
      repo: 'private',
      type: 'fact',
      text: 'PRIVATE_REPO',
    });
    writePersonalization(dir, { callMe: 'OldName' });
    pushSync(home);
    updateNote(dir, keep.id, { text: 'Likes morning reviews.' });
    updateNote(dir, demoted.id, { scope: 'machine' });
    deleteNote(dir, retired.id, 'DELETED_REASON');
    writePersonalization(dir, { callMe: 'NewName' });
    fs.writeFileSync(
      path.join(dir, 'instructions.md'),
      'Review notes in Japanese.'
    );
    fs.writeFileSync(path.join(dir, 'profile.md'), 'LOCAL_PROFILE');
    pushSync(home);
    const late = join('late');
    const args = [
      'device',
      'add',
      '--pubkey',
      JSON.stringify(late.publicDevice),
      '--with-current',
    ];
    expect(cli(home, args)).toMatch(/current/i);
    const head = syncStatus(home).cursors?.pushed;
    const file = path.join(
      syncDir(home),
      'vault',
      'ops',
      owner.config.deviceId,
      String(head?.seq).padStart(6, '0') + '.enc.json'
    );
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(
      envelope.recipients.map((/** @type {any} */ r) => r.deviceId)
    ).toEqual([late.config.deviceId]);
    const identity = JSON.parse(
      fs.readFileSync(path.join(syncDir(late.root), 'identity.json'), 'utf8')
    );
    const { payload } = decryptBatch({
      envelope,
      recipientDeviceId: late.config.deviceId,
      recipientX25519PrivateKey: identity.x25519PrivateKey,
      authorEd25519PublicKey: owner.publicDevice.ed25519PublicKey,
    });
    expect(JSON.stringify(payload)).not.toMatch(
      /ORIGINAL_VERSION|DELETED_BODY|DELETED_REASON|NOW_MACHINE|PRIVATE_REPO|OldName|LOCAL_PROFILE/
    );
    expect(pullSync(late.root, { dryRun: true }).opsToApply).toBe(2);
    const target = memoryDir(late.root);
    expect(loadNotes(target).notes).toHaveLength(0);
    expect(pullSync(late.root).applied).toBe(2);
    expect(
      loadNotes(target)
        .notes.map((n) => n.id)
        .sort()
    ).toEqual([keep.id, remote.id].sort());
    expect(readPersonalization(target).callMe).toBe('NewName');
    expect(renderStored(late.root).block).toContain('Likes morning reviews.');
    expect(
      fs.readFileSync(path.join(target, 'instructions.md'), 'utf8')
    ).toContain('Japanese');
    expect(pullSync(late.root).applied).toBe(0);
    updateNote(memoryDir(peer.root), remote.id, { text: 'Revised peer fact.' });
    pushSync(peer.root);
    expect(pullSync(late.root).applied).toBe(1);
    expect(renderStored(late.root).block).toContain('Revised peer fact.');
  });
  test('repairs missing bases after the cursor advanced and never broadcasts or echoes a seed', () => {
    const { home, join, dir } = setup();
    const n = addNote(dir, {
      scope: 'user',
      type: 'fact',
      text: 'A fact from yesterday.',
    }).note;
    pushSync(home);
    const late = join('late', 'full');
    const id = late.config.deviceId;
    enrollDevice(home, { pubkey: late.publicDevice, mode: 'full' });
    updateNote(dir, n.id, { text: 'The current fact.' });
    pushSync(home);
    const summary = cli(late.root, ['pull']);
    expect(summary).toContain('Applied 0 op(s)');
    expect(summary).toContain('missing=1');
    const seed = ['device', 'seed', id];
    expect(cli(home, [...seed, '--dry-run'])).toContain('1 note');
    expect(pullSync(late.root).applied).toBe(0);
    expect(() =>
      cli(late.root, [
        'device',
        'seed',
        syncStatus(home).config?.deviceId ?? '',
      ])
    ).toThrow(/owner|root signing/i);
    expect(() => cli(home, ['device', 'seed', 'missing'])).toThrow(/active/);
    expect(cli(home, seed)).toContain('1 note');
    expect(pullSync(late.root).applied).toBe(1);
    expect(renderStored(late.root).block).toContain('The current fact.');
    expect(pushSync(late.root).batch).toBeNull();
    cli(home, seed);
    expect(pullSync(late.root).applied).toBe(0);
    expect(loadNotes(memoryDir(late.root)).notes).toHaveLength(1);
    revokeDevice(home, id);
    expect(() => cli(home, seed)).toThrow(/active/);
  });
  test('pending changes block initial distribution before publishing the enrollment', () => {
    const { home, join, dir } = setup();
    const late = join('late');
    addNote(dir, { scope: 'user', type: 'fact', text: 'Unpublished draft.' });
    expect(() =>
      cli(home, [
        'device',
        'add',
        '--pubkey',
        JSON.stringify(late.publicDevice),
        '--with-current',
      ])
    ).toThrow(/push/i);
    expect(syncStatus(home).devices).toHaveLength(1);
  });
});
