/** Local user IPC. Only an ephemeral endpoint descriptor lives on disk. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withLock } from '../task/store.js';
import { writePrivate } from '../kyoten/dscc.js';

/** @param {string} value */
export const digest = (value) =>
  createHash('sha256').update(value).digest('hex').slice(0, 24);

// Do not depend on a terminal's TMPDIR. A private XDG runtime directory
// can also prevent another user reserving our predictable /tmp path.
function unixBase() {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (
    dir &&
    path.isAbsolute(dir) &&
    Buffer.byteLength(
      path.join(dir, 'kyoten-live-' + '0'.repeat(24), '0'.repeat(36) + '.sock')
    ) < 100
  ) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (
      stat?.isDirectory() &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077)
    )
      return dir;
  }
  return '/tmp';
}

/** @param {string} root @param {string|null} task */
export function directory(root, task) {
  // Keep the Unix socket pathname below the platform limit, including on macOS.
  const base =
    process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local', 'kyoten', 'run')
      : unixBase();
  const scope = digest(
    JSON.stringify([os.homedir(), fs.realpathSync.native(root), task])
  );
  const dir = path.join(base, 'kyoten-live-' + scope);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir);
  if (
    !stat.isDirectory() ||
    (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
  )
    throw new Error('Unsafe live session directory.');
  return dir;
}

/** @param {string} name */
export function checkedName(name) {
  if (
    !/^[a-z][a-z0-9_-]{0,39}$/.test(name) ||
    /^(con|prn|aux|nul|com\d|lpt\d)$/.test(name)
  )
    throw new Error(
      'Use a lowercase session name of 1 to 40 letters, digits, _ or -.'
    );
  return name;
}

/** @param {string} dir @param {string} name */
const file = (dir, name) => path.join(dir, checkedName(name) + '.json');
/** @param {string} dir @param {string} id */
export const endpoint = (dir, id) =>
  process.platform === 'win32'
    ? '\\\\.\\pipe\\kyoten-' + id
    : path.join(dir, id + '.sock');

/** @param {string} dir @param {string} name */
function lookup(dir, name) {
  const f = file(dir, name);
  const stat = fs.lstatSync(f, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 512)
    throw new Error('Invalid session record.');
  const entry = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (
    !/^[a-f0-9-]{36}$/.test(entry?.id) ||
    !Number.isSafeInteger(entry.pid) ||
    entry.pid <= 0 ||
    typeof entry.key !== 'string'
  )
    throw new Error('Invalid session record.');
  try {
    process.kill(entry.pid, 0);
  } catch (error) {
    // A PID owned by another account may have been recycled. Only the
    // private endpoint can tell us whether the old worker still exists.
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM')
      return entry;
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH')
      throw error;
    fs.rmSync(f, { force: true });
    if (process.platform !== 'win32')
      fs.rmSync(endpoint(dir, entry.id), { force: true });
    return;
  }
  return entry;
}

/** @param {string} dir @param {string} name @param {string} [id] */
export function claim(dir, name, id = randomUUID()) {
  const entry = { pid: process.pid, id, key: randomUUID() };
  withLock(dir, () => {
    if (lookup(dir, name))
      throw new Error('Session already exists. Use agent sessions.');
    writePrivate(file(dir, name), JSON.stringify(entry));
  });
  return {
    ...entry,
    release: () =>
      withLock(dir, () => {
        if (lookup(dir, name)?.id === entry.id)
          fs.rmSync(file(dir, name), { force: true });
      }),
  };
}

/** Claim only after listening. A PID may have been recycled. A missing
 * socket, unlike a slow response, proves the previous worker is gone.
 * @param {string} dir @param {string} name @param {string} id */
export async function register(dir, name, id) {
  if (withLock(dir, () => lookup(dir, name))) {
    try {
      await request(dir, name, { op: 'status', caller: 'probe' });
    } catch {
      /* request removes a confirmed stale endpoint under the lock */
    }
  }
  return claim(dir, name, id);
}

/** @param {string} dir */
export function list(dir) {
  return withLock(dir, () =>
    fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => n.slice(0, -5))
      .filter((n) => {
        // Preserve unreadable names so the per-session RPC can report
        // them unavailable without blocking healthy entries.
        try {
          return Boolean(lookup(dir, n));
        } catch {
          return true;
        }
      })
      .sort()
  );
}

/** @param {net.Socket} socket @param {number} max @returns {Promise<any>} */
export function readFrame(socket, max) {
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    const failed = () =>
      reject(
        new Error(
          'Live session disconnected. Outcome unknown. Check agent sessions before retrying.'
        )
      );
    const timeout = () => socket.destroy();
    socket.setTimeout(8000, timeout);
    socket.once('error', failed);
    socket.once('close', failed);
    socket.setEncoding('utf8');
    socket.on('data', (part) => {
      const end = part.indexOf('\n');
      const chunk = end < 0 ? part : part.slice(0, end + 1);
      bytes += Buffer.byteLength(chunk);
      if (bytes > max) return socket.destroy();
      data += chunk;
      if (end < 0) return;
      socket.pause();
      socket.setTimeout(0, timeout);
      try {
        resolve(JSON.parse(data));
      } catch {
        failed();
      }
    });
  });
}

/** @param {string} dir @param {string} name @param {import('./session.js').Request} request */
export async function request(dir, name, request) {
  const entry = withLock(dir, () => lookup(dir, name));
  if (!entry)
    throw new Error(
      'Unknown live session: ' + name + '. Check pnpm agent sessions.'
    );
  const socket = net.createConnection(endpoint(dir, entry.id));
  let missing = false;
  socket.once('error', (error) => {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    missing = code === 'ENOENT' || code === 'ECONNREFUSED';
  });
  const reply = readFrame(socket, 8 * 1024 * 1024);
  socket.write(JSON.stringify({ key: entry.key, request }) + '\n');
  const response = await reply.finally(() => {
    socket.destroy();
    if (missing)
      withLock(dir, () => {
        if (lookup(dir, name)?.id !== entry.id) return;
        fs.rmSync(file(dir, name), { force: true });
        if (process.platform !== 'win32')
          fs.rmSync(endpoint(dir, entry.id), { force: true });
      });
  });
  if (response.error) throw new Error(response.error);
  return response.value;
}
