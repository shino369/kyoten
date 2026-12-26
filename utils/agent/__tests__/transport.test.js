import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { openTransport, liveArgs } from '../transport.js';
import { agentChildEnv } from '../../loop/adapters.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-transports-'));
afterAll(() =>
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
);

/** @param {string} code */
async function mockAgent(code, agent = 'agy') {
  fs.writeFileSync(path.join(root, 'mock.cjs'), code);
  return openTransport({
    agent,
    cwd: root,
    bin: 'node mock.cjs',
    env: {
      ...process.env,
      TASK_SESSION: 'caller',
      task_session: 'caller',
      Claude_Code_Session_Id: 'caller',
      CODEX_THREAD_ID: 'caller',
      TEST_SECRET: 'sensitive-value',
    },
    onExit: vi.fn(),
  });
}

test('one child keeps turn history, drops parent identity and redacts output', async () => {
  const agent = await mockAgent(`
    let first;
    require('readline').createInterface({input: process.stdin}).on('line',l=>{
      first ??= JSON.parse(l).message.content;
      const response=[first, process.env.TASK_SESSION, process.env.CODEX_THREAD_ID, process.env.TEST_SECRET,
        process.env.task_session,process.env.Claude_Code_Session_Id].join('/');
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response}}));
    });`);
  try {
    for (const message of ['first', 'follow up']) {
      const text = await agent.turn(message);
      expect(text).toContain('first///');
      expect(text).not.toContain('sensitive-value');
      expect(text).not.toContain('caller');
    }
  } finally {
    await agent.stop();
  }
});
test('read-only launches constrain tools and do not pass through session identifiers', () => {
  const env = agentChildEnv('codex', {
    codex_thread_id: 'parent',
    ClaudeCode: '1',
    TASK_SESSION: 'explicit',
  });
  expect(env).not.toHaveProperty('codex_thread_id');
  expect(env).not.toHaveProperty('ClaudeCode');
  expect(env.TASK_SESSION).toBe('explicit');
  expect(liveArgs('claude', 'settings')).toEqual(
    expect.arrayContaining(['plan', '--strict-mcp-config', 'Read,Glob,Grep'])
  );
  expect(liveArgs('codex', '')).toEqual(
    expect.arrayContaining(['sandbox_mode=read-only', 'approval_policy=never'])
  );
  expect(() => liveArgs('bogus', '')).toThrow(/Unsupported/);
  const acp = liveArgs('dsh', '');
  expect(acp.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
  expect(fs.readFileSync(acp[3], 'utf8')).toMatch(/mode: read-only/);
});

test('a child exiting mid-turn fails without returning stderr or replaying the prompt', async () => {
  const agent = await mockAgent(
    `process.stdin.once('data',()=>{ console.error("private");process.exit(2); });`
  );
  await expect(agent.turn('question')).rejects.toThrow(/closed|exited/);
  await agent.stop();
});
test('missing executable fails before registering a session', async () => {
  await expect(
    openTransport({
      agent: 'agy',
      bin: 'definitely-not-an-installed-agent',
      cwd: root,
      env: process.env,
      onExit: vi.fn(),
    })
  ).rejects.toThrow();
});

test.each(['dsh', 'codex'])(
  '%s startup rejects a failed handshake',
  async (label) => {
    await expect(
      mockAgent(
        `process.stdin.once('data',()=>{
    if ('${label}' === 'dsh' && (process.env.DSH_PERMISSION_MODE !== 'read-only' || !process.argv.includes('--patch'))) process.exit(1);
    if ('${label}' === 'codex' && !process.argv.includes('sandbox_mode=read-only')) process.exit(1);
    console.log(JSON.stringify({id:1,error:{message:'private'}}));
  });`,
        label
      )
    ).rejects.toThrow(/initialize/);
  }
);
test('Claude handles a split frame and a process that ignores EOF', async () => {
  const agent = await mockAgent(
    `
    if (!process.argv.includes('Read,Glob,Grep') || !process.argv.includes('plan')) process.exit(1);
    setInterval(()=>{},10000);
    process.stdin.on('data',()=>{
      console.log('');
      process.stdout.write('{"type":"result",');
      setTimeout(()=>console.log('"result":"ok","subtype":"success"}'),10);
    });`,
    'claude'
  );
  try {
    await expect(agent.turn('sensitive-value')).rejects.toThrow(/sensitive/);
    expect(await agent.turn('ordinary')).toBe('ok');
  } finally {
    await agent.stop();
  }
  await expect(agent.turn('later')).rejects.toThrow(/closed/);
}, 15000);
test.each(['not json', 'x'.repeat(100)])(
  'rejects an invalid stream without exposing its contents (%#)',
  async (value) => {
    const agent = await mockAgent(
      `process.stdin.once('data',()=>console.log(${value.length === 100 ? "'x'.repeat(4200000)" : JSON.stringify(value)}));`
    );
    try {
      await expect(agent.turn('text')).rejects.toThrow(/Invalid|too large/);
    } finally {
      await agent.stop();
    }
  },
  15000
);
