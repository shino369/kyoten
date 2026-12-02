/**
 * Tests for utils/memory/worker.js (the detached extraction worker)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import { MIN_CHANGES, consolidationDue } from '../consolidate.js';
import { tryLock } from '../queue.js';
import { initLocal } from '../render.js';
import { addNote, memoryDir } from '../store.js';
import { work } from '../worker.js';

/** @type {string} */
let root;

const NOW = new Date('2026-11-20T12:00:00.000Z');

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'memory-worker-'))
  );
  initLocal(root);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {any} [overrides] */
const deps = (overrides = {}) => ({
  rootDir: root,
  env: {},
  now: () => NOW,
  runAgent: vi.fn(() => {
    const stdout = '{"profile": [], "ops": []}';
    return { code: 0, signal: null, stdout, output: stdout, durationMs: 1 };
  }),
  tmpdir: () => root,
  lock: { isAlive: () => true },
  ...overrides,
});

test('should extract only when nothing is due', () => {
  expect(work(deps())).toEqual([]);
});

test('should consolidate after the queue when it is due', () => {
  for (let i = 0; i < MIN_CHANGES; i++) {
    addNote(
      memoryDir(root),
      {
        scope: 'user',
        type: 'preference',
        text: `Preference ${i}: likes item${i}.`,
      },
      { now: NOW }
    );
  }

  const runs = work(deps());

  expect(runs).toEqual([
    expect.objectContaining({ job: 'consolidation', status: 'consolidated' }),
  ]);
});

test('should return null while another worker runs', () => {
  tryLock(memoryDir(root), { pid: 999, isAlive: () => true });

  expect(work(deps())).toBeNull();
});

test('should leave the consolidation due when a dscc worker defers it', () => {
  for (let i = 0; i < MIN_CHANGES; i++) {
    addNote(
      memoryDir(root),
      {
        scope: 'user',
        type: 'preference',
        text: `Preference ${i}: likes item${i}.`,
      },
      { now: NOW }
    );
  }

  const runs = work(deps({ env: { KYOTEN_AGENT: 'dscc' } }));

  expect(runs).toEqual([
    expect.objectContaining({ job: 'consolidation', status: 'deferred' }),
  ]);
  expect(consolidationDue(root, { now: NOW })).toBe('weekly');
});

test('should pull before weekly consolidation in full sync mode, skip if already consolidated elsewhere, and push signed record when run', () => {
  for (let i = 0; i < MIN_CHANGES; i++) {
    addNote(
      memoryDir(root),
      {
        scope: 'user',
        type: 'preference',
        text: `Preference ${i}: likes item${i}.`,
      },
      { now: NOW }
    );
  }
  const syncRoot = path.join(memoryDir(root), 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  fs.writeFileSync(
    path.join(syncRoot, 'config.json'),
    JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'full' })
  );

  // Case 1: pull brings a recent shared consolidation record -> skip local consolidation
  const syncPullRecent = vi.fn(() => {
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({
        sharedConsolidation: {
          at: new Date(NOW.getTime() - 3600_000).toISOString(),
          deviceId: 'bbbb2222',
          deviceName: 'home-pc',
        },
      })
    );
  });
  const syncPushSkipped = vi.fn();
  const skippedRuns = work(
    deps({ syncPull: syncPullRecent, syncPush: syncPushSkipped })
  );
  expect(syncPullRecent).toHaveBeenCalledTimes(1);
  expect(skippedRuns).toEqual([]);
  expect(syncPushSkipped).not.toHaveBeenCalledWith(
    expect.objectContaining({ consolidationAt: expect.any(String) })
  );

  // Case 2: local cache is stale (> 7 days) and pull still shows > 7 days ago -> runs consolidation and pushes at once
  fs.rmSync(path.join(syncRoot, 'cursors.json'));
  const syncPullOld = vi.fn(() => {
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({
        sharedConsolidation: {
          at: new Date(NOW.getTime() - 9 * 86_400_000).toISOString(),
          deviceId: 'bbbb2222',
          deviceName: 'home-pc',
        },
      })
    );
  });
  const syncPushRan = vi.fn();
  const ran = work(deps({ syncPull: syncPullOld, syncPush: syncPushRan }));
  expect(syncPullOld).toHaveBeenCalledTimes(1);
  expect(ran).toEqual([
    expect.objectContaining({ job: 'consolidation', status: 'consolidated' }),
  ]);
  expect(syncPushRan).toHaveBeenCalledWith(
    expect.objectContaining({ consolidationAt: NOW.toISOString() })
  );
});

test('should run automatic sync push after extraction in full sync mode', () => {
  const syncRoot = path.join(memoryDir(root), 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  fs.writeFileSync(
    path.join(syncRoot, 'config.json'),
    JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'full' })
  );
  const syncPush = vi.fn();

  expect(work(deps({ syncPush }))).toEqual([]);
  expect(syncPush).toHaveBeenCalledTimes(1);
});

test('should skip automatic weekly consolidation in full sync mode when pre-consolidation pull fails', () => {
  for (let i = 0; i < MIN_CHANGES; i++) {
    addNote(
      memoryDir(root),
      {
        scope: 'user',
        type: 'preference',
        text: `Preference ${i}: likes item${i}.`,
      },
      { now: NOW }
    );
  }
  const syncRoot = path.join(memoryDir(root), 'sync');
  fs.mkdirSync(syncRoot, { recursive: true });
  fs.writeFileSync(
    path.join(syncRoot, 'config.json'),
    JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'full' })
  );

  const runAgent = vi.fn();
  const syncPush = vi.fn();

  // Case 1: pull throws (offline)
  const thrown = work(
    deps({
      runAgent,
      syncPull: vi.fn(() => {
        throw new Error('offline');
      }),
      syncPush,
    })
  );
  expect(thrown).toEqual([]);
  expect(runAgent).not.toHaveBeenCalled();

  // Case 2: pull returns { ok: false } (runAutoPull failure)
  const failed = work(
    deps({
      runAgent,
      syncPull: vi.fn(() => ({ ran: true, ok: false, error: 'offline' })),
      syncPush,
    })
  );
  expect(failed).toEqual([]);
  expect(runAgent).not.toHaveBeenCalled();
});
