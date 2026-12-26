import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { serve } from '../host.js';
import {
  directory,
  claim,
  endpoint,
  list,
  request,
  readFrame,
} from '../ipc.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-ipc-'));
const dir = directory(root, null);
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  directory(root, null);
});
afterAll(() => {
  for (const d of [root, dir])
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

test.runIf(process.platform !== 'win32')(
  'only a private short XDG directory is used for Unix sockets',
  () => {
    const runtime = fs.mkdtempSync('/tmp/live-');
    vi.stubEnv('XDG_RUNTIME_DIR', runtime);
    try {
      expect(path.dirname(directory(root, null))).toBe(runtime);
      fs.chmodSync(runtime, 0o755);
      expect(path.dirname(directory(root, null))).toBe('/tmp');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(runtime, { recursive: true, force: true });
    }
  }
);
test('changing TEMP does not split a task into two registries', () => {
  vi.spyOn(os, 'tmpdir').mockReturnValue(root);
  expect(directory(root, null)).toBe(dir);
});

test('a reused PID without the original endpoint cannot reserve a dead name', async () => {
  const stale = claim(dir, 'reused');
  const host = await serve({
    name: 'reused',
    agent: 'terminal',
    owner: 'a',
    limit: 5,
    timeoutMs: 500,
    idleMs: 3000,
    dir,
    cwd: root,
    attached: true,
  });
  try {
    stale.release();
    expect(
      await request(dir, 'reused', { op: 'status', caller: 'a' })
    ).toMatchObject({ status: 'idle' });
  } finally {
    await host.close();
  }
});

test('stale workers are forgotten without signaling an untrusted process', () => {
  const lease = claim(dir, 'stale');
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(list(dir)).toEqual([]);
  expect(probe).toHaveBeenCalledWith(process.pid, 0);
  lease.release();
});
test('unreadable or malformed descriptors fail closed without hiding other names', async () => {
  const f = path.join(dir, 'bad.json');
  for (const data of [
    'x'.repeat(513),
    '{}',
    JSON.stringify({ id: randomUUID(), pid: -1 }),
  ]) {
    fs.writeFileSync(f, data);
    await expect(
      request(dir, 'bad', { op: 'status', caller: 'a' })
    ).rejects.toThrow(/Invalid/);
    expect(list(dir)).toContain('bad');
  }
  fs.writeFileSync(
    f,
    JSON.stringify({ id: randomUUID(), pid: 123, key: randomUUID() })
  );
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('blocked'), { code: 'EPERM' });
  });
  expect(list(dir)).toContain('bad');
  const replacement = await serve({
    dir,
    cwd: root,
    name: 'bad',
    owner: 'a',
    agent: 'terminal',
    attached: true,
    limit: 1,
    idleMs: 1200,
    timeoutMs: 500,
  });
  await replacement.close();
});
test('a replaced record is not deleted by an older worker', () => {
  const old = claim(dir, 'team');
  fs.writeFileSync(
    path.join(dir, 'team.json'),
    JSON.stringify({ ...old, id: randomUUID() })
  );
  old.release();
  expect(list(dir)).toEqual(['team']);
});
test('disconnected workers return a visible error', async () => {
  const lease = claim(dir, 'missing');
  await expect(
    request(dir, 'missing', { op: 'status', caller: 'a' })
  ).rejects.toThrow(/disconnected/);
  lease.release();
});
test.each(['invalid', 'oversized', 'split', 'unicode', 'trailing'])(
  'local framed IPC handles %s packets',
  async (kind) => {
    const socket = endpoint(dir, randomUUID());
    const server = net.createServer((conn) => {
      conn.on('error', () => {});
      if (kind === 'invalid') conn.end('oops\n');
      else if (kind === 'oversized') conn.end('x'.repeat(20));
      else if (kind === 'unicode') conn.end('"あああああ"\n');
      else if (kind === 'trailing') conn.end('{"ok":1}\nmore');
      else {
        conn.write('{"ok":');
        setTimeout(() => conn.end('1}\n'), 10);
      }
    });
    await new Promise((resolve) =>
      server.listen(socket, () => resolve(undefined))
    );
    const client = net.createConnection(socket);
    try {
      const frame = readFrame(client, 16);
      if (kind === 'split' || kind === 'trailing') {
        expect(await frame).toEqual({ ok: 1 });
        expect(client.timeout).toBe(0);
      } else await expect(frame).rejects.toThrow(/disconnected/);
    } finally {
      client.destroy();
      server.close();
    }
  }
);
