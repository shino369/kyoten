import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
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

test('stale workers are forgotten without signaling an untrusted process', () => {
  const lease = claim(dir, 'stale');
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  expect(list(dir)).toEqual([]);
  expect(probe).toHaveBeenCalledWith(process.pid, 0);
  lease.release();
});
test('unreadable or malformed descriptors fail closed', () => {
  const f = path.join(dir, 'bad.json');
  for (const data of [
    'x'.repeat(513),
    '{}',
    JSON.stringify({ id: randomUUID(), pid: -1 }),
  ]) {
    fs.writeFileSync(f, data);
    expect(() => list(dir)).toThrow(/Invalid/);
  }
  fs.writeFileSync(
    f,
    JSON.stringify({ id: randomUUID(), pid: 123, key: randomUUID() })
  );
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('blocked'), { code: 'EPERM' });
  });
  expect(() => list(dir)).toThrow(/blocked/);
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
test.each(['invalid', 'oversized', 'split'])(
  'local framed IPC handles %s packets',
  async (kind) => {
    const socket = endpoint(dir, randomUUID());
    const server = net.createServer((conn) => {
      conn.on('error', () => {});
      if (kind === 'invalid') conn.end('oops\n');
      else if (kind === 'oversized') conn.end('x'.repeat(20));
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
      if (kind === 'split') expect(await frame).toEqual({ ok: 1 });
      else await expect(frame).rejects.toThrow(/disconnected/);
    } finally {
      client.destroy();
      server.close();
    }
  }
);
