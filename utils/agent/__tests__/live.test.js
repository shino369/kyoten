import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once, EventEmitter } from 'node:events';
import { vi } from 'vitest';
import { live } from '../live.js';
import { main } from '../cli.js';
import {
  claim,
  directory,
  request,
  list,
  endpoint,
  readFrame,
} from '../ipc.js';
import { serve } from '../host.js';

/** @type {string} */
let root;
/** @param {string[]} argv @param {string} [caller] */
const run = (argv, caller = 'owner') =>
  live(argv, {
    rootDir: root,
    env: { ...process.env, TASK_SESSION: caller },
    readStdin: () => 'stdin text',
    log: () => {},
  });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-sessions-'));
});
afterEach(async () => {
  await run(['stop', '--all']);
  fs.rmSync(directory(root, null), {
    recursive: true,
    force: true,
    maxRetries: 3,
  });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

test('an unnamed terminal cannot impersonate TASK_SESSION=local', async () => {
  await run(['attach', 'emma'], 'local');
  await expect(
    live(['inbox', 'emma'], {
      rootDir: root,
      env: {},
      readStdin: () => '',
      log: () => {},
    })
  ).rejects.toThrow(/owner/);
}, 15000);

test('an unrelated healthy session remains visible during a stalled handshake, which can be stopped', async () => {
  await run(['attach', 'healthy']);
  fs.writeFileSync(
    path.join(root, 'stall.cjs'),
    "process.stdin.once('data',()=>require('fs').writeFileSync('initialized','yes'));process.stdin.resume();"
  );
  const starting = Promise.allSettled([
    run(['start', 'codex', '--name', 'starting', '--bin', 'node stall.cjs']),
  ]);
  const end = Date.now() + 5000;
  while (!fs.existsSync(path.join(root, 'initialized')) && Date.now() < end)
    await new Promise((r) => setTimeout(r, 20));
  expect((await run(['sessions'])).sessions).toMatchObject([
    { name: 'healthy', status: 'idle' },
    { name: 'starting', status: 'starting' },
  ]);
  await expect(run(['send', 'starting', 'message'])).rejects.toThrow(
    /starting/
  );
  await run(['stop', '--all']);
  expect((await starting)[0].status).toBe('rejected');
  expect(list(directory(root, null))).toEqual([]);
}, 40000);

test('a dead endpoint does not hide a healthy session or block its shutdown', async () => {
  const dir = directory(root, null);
  await run(['attach', 'healthy']);
  claim(dir, 'missing');
  expect((await run(['sessions'])).sessions).toMatchObject([
    { name: 'healthy', status: 'idle' },
    { name: 'missing', status: 'unavailable' },
  ]);
  claim(dir, 'missing');
  await expect(run(['stop', '--all'])).rejects.toThrow(/missing/);
  expect(list(dir)).toEqual([]);
}, 15000);

test('a Codex session ID alone permits attach and scopes receipts to one caller', async () => {
  const client = (/** @type {string} */ id, /** @type {string[]} */ args) =>
    live(args, {
      rootDir: root,
      env: { CODEX_SESSION_ID: id },
      readStdin: () => '',
      log: () => {},
    });
  await client('one', ['attach', 'code']);
  const sent = await client('two', ['send', 'code', 'hello']);
  await client('one', ['inbox', 'code']);
  await client('one', ['reply', 'code', sent.id, 'reply']);
  await expect(client('three', ['wait', 'code', sent.id])).rejects.toThrow(
    /caller/
  );
  expect((await client('two', ['wait', 'code', sent.id])).answer).toBe('reply');
}, 15000);

test('keep the registry name until the provider has fully stopped', async () => {
  const dir = directory(root, null);
  const options = {
    name: 'slow',
    agent: 'agy',
    owner: 'test',
    limit: 1,
    idleMs: 3000,
    timeoutMs: 1000,
    dir,
    cwd: root,
    attached: false,
    bin: 'node slow.cjs',
  };
  fs.writeFileSync(
    path.join(root, 'slow.cjs'),
    'setTimeout(()=>{},3500);process.stdin.resume();'
  );
  /** @type {()=>void} */
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const first = await serve(options, async () => ({
    turn: async () => 'ok',
    stop: () => gate.then(() => {}),
  }));
  const stopping = first.close();
  /** @type {Awaited<ReturnType<typeof serve>> | undefined} */
  let second;
  try {
    const status = await request(dir, 'slow', { op: 'status', caller: 'test' });
    expect(status.status).toBe('stopping');
    await expect(
      request(dir, 'slow', { op: 'send', text: 'late', caller: 'test' })
    ).rejects.toThrow(/stopping/);
    await expect(
      serve({ ...options, attached: true }).then((h) => {
        second = h;
      })
    ).rejects.toThrow(/already/);
  } finally {
    release();
    await stopping;
    await second?.close();
  }
  expect(list(dir)).toEqual([]);
});

test('startup is queryable, rejects messages, and cleans up a transport that finishes during cancellation', async () => {
  const dir = directory(root, null);
  const config = {
    name: 'starting',
    owner: 'a',
    agent: 'codex',
    attached: false,
    cwd: root,
    dir,
    limit: 2,
    idleMs: 3000,
    timeoutMs: 1000,
  };
  const stop = vi.fn(async () => {});
  const ready = new EventEmitter();
  const started = once(ready, 'opening');
  const launch = serve(config, async ({ signal }) => {
    ready.emit('opening');
    await once(/** @type {AbortSignal} */ (signal), 'abort');
    return { stop, turn: async () => '' };
  });
  const rejected = expect(launch).rejects.toThrow(/stopped during startup/);
  await started;
  expect(
    await request(dir, 'starting', { op: 'status', caller: 'a' })
  ).toMatchObject({ status: 'starting' });
  await expect(
    request(dir, 'starting', { op: 'send', text: 'prompt', caller: 'a' })
  ).rejects.toThrow(/starting/);
  await request(dir, 'starting', { op: 'stop', caller: 'a' });
  await rejected;
  expect(stop).toHaveBeenCalledTimes(1);
  expect(list(dir)).toHaveLength(0);
});

test('losing the starter during the handshake aborts the provider and releases its name', async () => {
  const dir = directory(root, null);
  const parent = new AbortController();
  const opened = new EventEmitter();
  const opening = once(opened, 'ready');
  const worker = serve(
    {
      name: 'interrupted',
      agent: 'codex',
      owner: 'x',
      cwd: root,
      dir,
      attached: false,
      limit: 2,
      idleMs: 3000,
      timeoutMs: 1000,
    },
    async ({ signal }) => {
      opened.emit('ready');
      await once(/** @type {AbortSignal} */ (signal), 'abort');
      throw new Error('aborted startup');
    },
    parent.signal
  );
  await opening;
  parent.abort();
  await expect(worker).rejects.toThrow(/aborted startup/);
  expect(list(dir)).toEqual([]);
});

test('a client holding its write side open cannot keep a completed IPC request alive', async () => {
  const dir = directory(root, null);
  const create = vi.spyOn(net, 'createServer');
  const host = await serve({
    name: 'slot',
    owner: 'a',
    agent: 'terminal',
    attached: true,
    cwd: root,
    dir,
    limit: 2,
    idleMs: 5000,
    timeoutMs: 2000,
  });
  const server = create.mock.results[0].value;
  create.mockRestore();
  const { id, key } = JSON.parse(
    fs.readFileSync(path.join(dir, 'slot.json'), 'utf8')
  );
  const client = new net.Socket({ allowHalfOpen: true });
  try {
    const connected = once(server, 'connection');
    client.connect(endpoint(dir, id));
    const [peer] = await connected;
    let writeTimeout = 0;
    peer.once('finish', () => {
      writeTimeout = peer.timeout;
    });
    const reply = readFrame(client, 1024);
    client.write(
      JSON.stringify({ key, request: { op: 'status', caller: 'a' } }) + '\n'
    );
    expect((await reply).value.mode).toBe('attached');
    await vi.waitFor(() => expect(peer.destroyed).toBe(true));
    expect(writeTimeout).toBe(8000);
  } finally {
    client.destroy();
    await host.close();
  }
});

test('a wrong endpoint key cannot stop an active worker', async () => {
  const dir = directory(root, null);
  const host = await serve({
    name: 'local',
    owner: 'a',
    agent: 'terminal',
    attached: true,
    cwd: root,
    dir,
    limit: 2,
    idleMs: 3000,
    timeoutMs: 1000,
  });
  const { id } = JSON.parse(
    fs.readFileSync(path.join(dir, 'local.json'), 'utf8')
  );
  const socket = net.createConnection(endpoint(dir, id));
  try {
    const reply = readFrame(socket, 200);
    socket.write(
      JSON.stringify({ key: 'wrong', request: { op: 'stop' } }) + '\n'
    );
    await expect(reply).rejects.toThrow(/disconnected/);
    expect(
      await request(dir, 'local', { op: 'status', caller: 'a' })
    ).toMatchObject({ status: 'idle' });
  } finally {
    socket.destroy();
    await host.close();
  }
}, 15000);

test('a provider exit closes the session and keeps the result queryable', async () => {
  const dir = directory(root, null);
  const events = new EventEmitter();
  const host = await serve(
    {
      name: 'lost',
      owner: 'a',
      agent: 'agy',
      attached: false,
      cwd: root,
      dir,
      limit: 2,
      idleMs: 3000,
      timeoutMs: 1000,
    },
    async ({ onExit }) => {
      events.once('exit', onExit);
      return { stop: async () => {}, turn: () => new Promise(() => {}) };
    }
  );
  try {
    const receipt = await request(dir, 'lost', {
      op: 'send',
      text: 'message',
      caller: 'a',
    });
    events.emit('exit', 'closed');
    expect(
      await request(dir, 'lost', { op: 'result', id: receipt.id, caller: 'a' })
    ).toMatchObject({ state: 'unknown' });
  } finally {
    await host.close();
  }
});

test('background start, send, wait, list and stop work across separate clients', async () => {
  fs.writeFileSync(
    path.join(root, 'mock.cjs'),
    `
    let text='';
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      text+=JSON.parse(line).message.content;
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:text}}));
    });`
  );
  const start = [
    'start',
    'agy',
    '--name',
    'reviewer',
    '--bin',
    'node mock.cjs',
    '--max-turns',
    '2',
  ];
  expect(await run(start)).toMatchObject({ name: 'reviewer', status: 'idle' });
  await expect(run(start)).rejects.toThrow(/already/);
  const first = await run(['send', 'reviewer', 'one']);
  await expect(run(['wait', 'reviewer', first.id], 'other')).rejects.toThrow(
    /caller/
  );
  expect(await run(['wait', 'reviewer', first.id])).toMatchObject({
    answer: 'one',
  });
  expect(
    await run(['send', 'reviewer', 'two', '--wait', '--json'], 'other')
  ).toMatchObject({ answer: 'onetwo' });
  expect(await run(['sessions'])).toMatchObject({
    sessions: [{ name: 'reviewer', turns: 2, status: 'exhausted' }],
  });
  await expect(run(['send', 'reviewer', 'third'])).rejects.toThrow(/limit/);
  await run(['stop', 'reviewer']);
  expect(await run(['sessions'])).toEqual({ sessions: [] });
  await expect(run(['send', 'reviewer', 'unknown'])).rejects.toThrow(
    /session/i
  );
}, 30000);

test('help tokens after -- are literal messages and replies', async () => {
  await run(['attach', 'sam']);
  const deps = {
    rootDir: root,
    env: { ...process.env, TASK_SESSION: 'owner' },
    log: vi.fn(),
  };
  await main({ argv: ['send', 'sam', '--', '--help'], deps });
  const { messages } = await run(['inbox', 'sam']);
  expect(messages[0]?.text).toBe('--help');
  await main({ argv: ['reply', 'sam', messages[0].id, '--', '-h'], deps });
  expect(await run(['wait', 'sam', messages[0].id])).toMatchObject({
    answer: '-h',
  });
});

test('an explicitly empty task cannot fall back to a different session', async () => {
  await expect(run(['sessions', '--task', ''])).rejects.toThrow(
    /Invalid arguments/
  );
});

test('attached mailbox is scoped to workspace, task, owner, sender and exact receipt', async () => {
  const sub = path.join(root, 'tasks', 'other-261226');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'state.json'), '{}');
  await run(['attach', 'sam']);
  expect((await run(['inbox', 'sam'])).messages).toEqual([]);
  expect(
    (await run(['sessions', '--task', 'other-261226'])).sessions
  ).toHaveLength(0);
  const receipt = await run(['send', 'sam', '-'], 'sender');
  await expect(run(['inbox', 'sam'], 'sender')).rejects.toThrow(/owner/);
  expect(await run(['inbox', 'sam'])).toMatchObject({
    messages: [{ id: receipt.id, text: 'stdin text' }],
  });
  await run(['reply', 'sam', receipt.id, 'received']);
  expect(await run(['wait', 'sam', receipt.id], 'sender')).toMatchObject({
    answer: 'received',
  });
  expect(await run(['stop', '--all'])).toEqual({ stopped: ['sam'] });
}, 20000);

test('local server guards its endpoint and forgets messages when stopped', async () => {
  const dir = directory(root, null);
  const config = {
    name: 'sam',
    agent: 'manual',
    owner: 'a',
    limit: 1,
    timeoutMs: 200,
    idleMs: 1000,
    dir,
    cwd: root,
    attached: true,
  };
  const host = await serve(config);
  try {
    expect(list(dir)).toEqual(['sam']);
    await expect(
      request(dir, 'sam', { op: 'status', caller: 'a' })
    ).resolves.toMatchObject({ status: 'idle' });
    await expect(
      request(dir, 'sam', { op: 'inbox', caller: 'b' })
    ).rejects.toThrow(/owner/);
    expect(list(directory(root, 'different'))).toEqual([]);
  } finally {
    await host.close();
  }
  expect(list(dir)).toEqual([]);
});
test.each([
  ['start', 'unknown', '--name', 'test'],
  ['start', 'agy'],
  ['attach', '../wrong'],
  ['send', 'unknown'],
  ['sessions', 'stray'],
  ['inbox', 'one', 'stray', '--wait'],
  ['stop'],
  ['stop', 'test', '--all'],
  ['start', 'agy', '--name', 'a', '--max-turns', '0'],
  ['start', 'agy', '--name', 'a', '--timeout-min', 'NaN'],
  ['start', 'agy', '--name', 'a', '--write'],
  ['send', 'test', 'hi', '--bin', 'cmd'],
  ['reply', 'test', 'id'],
])('invalid live command %s never starts a worker', async (...args) => {
  await expect(run(args)).rejects.toThrow();
  expect(list(directory(root, null))).toEqual([]);
});

test('rejects missing identity, environment secrets and ambiguous option combinations', async () => {
  const d = {
    rootDir: root,
    env: { TEST_SECRET: 'marker-private' },
    readStdin: () => '',
    log: () => {},
  };
  await expect(live(['attach', 'one'], d)).rejects.toThrow(/session id/);
  await expect(live(['send', 'one', 'marker-private'], d)).rejects.toThrow(
    /sensitive/
  );
  await expect(
    live(['start', 'agy', '--bin', ' ', '--name', 'one'], d)
  ).rejects.toThrow();
  await expect(live(['wait', 'one'], d)).rejects.toThrow();
  await expect(live(['stop', 'one', 'stray'], d)).rejects.toThrow();
  await expect(live(['sessions', '--write'], d)).rejects.toThrow();
});
test('worker exit marks a waiting send unknown without revealing diagnostics', async () => {
  fs.writeFileSync(
    path.join(root, 'closed.cjs'),
    "process.stdin.on('data',()=>process.exit(2));"
  );
  await run(['start', 'agy', '--bin', 'node closed.cjs', '--name', 'broken']);
  await expect(run(['send', 'broken', 'question', '--wait'])).rejects.toThrow(
    /unknown/
  );
}, 15000);
test('failed startup releases the name, stop is idempotent, and an idle inbox expires', async () => {
  const dir = directory(root, null);
  const config = {
    name: 'test',
    agent: 'agy',
    owner: 'caller',
    limit: 1,
    timeoutMs: 300,
    idleMs: 60,
    dir,
    cwd: root,
    attached: false,
  };
  await expect(
    serve({ ...config, bin: 'nonexistent-agent-live-kyoten' })
  ).rejects.toThrow();
  expect(list(dir)).toEqual([]);
  const host = await serve({ ...config, attached: true });
  await expect(serve({ ...config, attached: true })).rejects.toThrow(/already/);
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(list(dir)).toEqual([]);
  await host.close();
});
test('a hosted agent stops at the local IPC boundary', async () => {
  const dir = directory(root, null);
  fs.writeFileSync(path.join(root, 'stay.cjs'), 'process.stdin.resume();');
  const host = await serve({
    name: 'hey',
    agent: 'agy',
    owner: 'caller',
    limit: 5,
    timeoutMs: 500,
    idleMs: 4000,
    dir,
    cwd: root,
    attached: false,
    bin: 'node stay.cjs',
  });
  try {
    expect(await request(dir, 'hey', { op: 'stop', caller: 'caller' })).toEqual(
      { stopped: ['hey'] }
    );
    expect(list(dir)).toEqual([]);
  } finally {
    await host.close();
  }
}, 15000);

test('a joined terminal can wait for a message without a second model call', async () => {
  await run(['attach', 'reader']);
  const inbox = Promise.allSettled([
    run(['inbox', 'reader', '--wait', '--timeout-min', '1']),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const receipt = await run(['send', 'reader', 'hello'], 'second');
  expect(await inbox).toMatchObject([
    {
      status: 'fulfilled',
      value: { messages: [{ id: receipt.id, text: 'hello' }] },
    },
  ]);
}, 15000);

test('a Claude login failure explains recovery and never prints the raw provider message', async () => {
  fs.writeFileSync(
    path.join(root, 'login.cjs'),
    `
    process.stdin.once('data',()=>console.log(JSON.stringify({
      type:'result',is_error:true,result:'Not logged in. Private diagnostic.',
    })));
  `
  );
  await run(['start', 'claude', '--bin', 'node login.cjs', '--name', 'login']);
  await expect(run(['send', 'login', 'hi', '--wait'])).rejects.toThrow(
    /^Agent authentication required\. Sign in to the harness and restart this session\.$/
  );
}, 15000);
