import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { openTransport, liveArgs, stopTree } from '../transport.js';
import { agentChildEnv } from '../../loop/adapters.js';
import { createSession } from '../session.js';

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
test('dscc rejects worker-only credentials before enqueue and keeps good turns and provider identity', async () => {
  const profile = path.join(root, 'synthetic-profile');
  fs.writeFileSync(
    profile,
    'ANTHROPIC_BASE_URL=https://example.invalid/anthropic\nANTHROPIC_AUTH_TOKEN=fixture-worker-value\n'
  );
  fs.writeFileSync(
    path.join(root, 'dscc.cjs'),
    `
    const e = process.env;
    if (e.ANTHROPIC_API_KEY || e.CLAUDE_CODE_OAUTH_TOKEN || e.TASK_AGENT !== 'dscc' ||
        e.KYOTEN_AGENT !== 'dscc' || e.ANTHROPIC_AUTH_TOKEN !== 'fixture-worker-value') process.exit(1);
    require('node:readline').createInterface({input:process.stdin}).on('line', l => {
      console.log(JSON.stringify({type:'result',subtype:'success',
        result:JSON.parse(l).message.content + ' ' + e.ANTHROPIC_AUTH_TOKEN}));
    });`
  );
  const transport = await openTransport({
    agent: 'dscc',
    bin: 'node dscc.cjs',
    cwd: root,
    onExit: vi.fn(),
    env: {
      ...process.env,
      DSCC_PROFILE: profile,
      ANTHROPIC_API_KEY: 'stub-inherited',
      CLAUDE_CODE_OAUTH_TOKEN: 'stub-inherited',
    },
  });
  const session = createSession({
    name: 'dscc',
    agent: 'dscc',
    owner: 'owner',
    limit: 2,
    idleMs: 10000,
    timeoutMs: 5000,
    transport,
    expire: vi.fn(),
  });
  const send = (/** @type {string} */ text) =>
    session.handle({ op: 'send', caller: 'owner', text });
  try {
    const first = send('first');
    expect(() => send('fixture-worker-value')).toThrow(/sensitive/);
    const second = send('second');
    for (const [id, prefix] of [
      [first.id, 'first'],
      [second.id, 'second'],
    ]) {
      await vi.waitFor(
        () => {
          const result = session.handle({ op: 'result', caller: 'owner', id });
          expect(result.answer).toContain(prefix);
          expect(result.answer).not.toContain('fixture-worker-value');
        },
        { timeout: 4000 }
      );
    }
    expect(session.handle({ op: 'status', caller: 'owner' })).toMatchObject({
      turns: 2,
      status: 'exhausted',
    });
  } finally {
    await session.close();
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
    expect.arrayContaining([
      'sandbox_mode=read-only',
      'approval_policy=never',
      'apps',
      'browser_use',
      'hooks',
      'in_app_browser',
      'multi_agent_v2',
      'plugins',
      'skill_mcp_dependency_install',
    ])
  );
  expect(() => liveArgs('bogus', '')).toThrow(/Unsupported/);
  const acp = liveArgs('dsh', '');
  expect(acp.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
  expect(fs.readFileSync(acp[3], 'utf8')).toMatch(/mode: read-only/);
});

test('DSH loads the live guard before ACP and denies MCP and protected reads', async () => {
  const patch = fs.readFileSync(liveArgs('dsh', '')[3], 'utf8');
  expect(patch).toContain('./dsh-live.js');
  expect(patch).toContain('acpAppStartup, liveGuard');
  const { apply } = await import('../dsh-live.js');
  const guard = vi.fn(),
    provide = vi.fn();
  apply({ tools: { guard }, provide });
  expect(provide).toHaveBeenCalledWith('liveGuard', true);
  const check = guard.mock.calls[0][0];
  expect(check({ name: 'mcp__example__update' })).toBeTruthy();
  expect(check({ name: 'list_mcp_resources' })).toBeTruthy();
  expect(
    check({ name: 'read', arguments: { file_path: 'secrets/example.txt' } })
  ).toBeTruthy();
  expect(
    check({ name: 'read', arguments: { file_path: 'README.md' } })
  ).toBeUndefined();
});

test('a child exiting mid-turn fails without returning stderr or replaying the prompt', async () => {
  const agent = await mockAgent(
    `process.stdin.once('data',()=>{ console.error("private");process.exit(2); });`
  );
  await expect(agent.turn('question')).rejects.toThrow(/closed|exited/);
  await agent.stop();
});
test('an EOF-sensitive launcher cannot leave a running helper with inherited pipes', async () => {
  const helper = `
    const fs=require('node:fs');
    console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'ready'}}));
    setInterval(()=>fs.appendFileSync('pulse','.'),25);
    setTimeout(()=>process.exit(0),6000);
  `;
  const client = await mockAgent(`
    process.stdin.once('data',()=>require('node:child_process').spawn(process.execPath,
      ['-e',${JSON.stringify(helper)}],{windowsHide:true,stdio:['ignore','inherit','ignore']}));
    process.stdin.on('end',()=>process.exit(0));
  `);
  try {
    expect(await client.turn('start')).toBe('ready');
  } finally {
    await client.stop();
  }
  const pulse = () =>
    fs.statSync(path.join(root, 'pulse'), { throwIfNoEntry: false })?.size ?? 0;
  const size = pulse();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(pulse()).toBe(size);
}, 15000);

test('POSIX stops the owned group even when its launcher exited first', () => {
  const child = { pid: 426, exitCode: 0, signalCode: null, kill: vi.fn() };
  const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    stopTree(child, 'linux');
    expect(signal).toHaveBeenCalledWith(-426, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    signal.mockRestore();
  }
});

test('a cancelled startup rejects before writing a model request', async () => {
  fs.writeFileSync(
    path.join(root, 'abort.cjs'),
    "process.stdin.on('data',()=>require('fs').writeFileSync('prompt','unexpected'));"
  );
  await expect(
    openTransport({
      agent: 'codex',
      bin: 'node abort.cjs',
      cwd: root,
      env: process.env,
      onExit: vi.fn(),
      signal: AbortSignal.abort(),
    })
  ).rejects.toThrow(/stopped at startup/);
  expect(fs.existsSync(path.join(root, 'prompt'))).toBe(false);
});
test('a missing process group never signals the exited launcher', () => {
  const child = { pid: 426, exitCode: 0, signalCode: null, kill: vi.fn() };
  const signal = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('group gone');
  });
  try {
    stopTree(child, 'linux');
    stopTree({ ...child, pid: undefined }, 'linux');
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    signal.mockRestore();
  }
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
test.each([
  {
    code: "process.stdin.once('data', () => console.log('not json'));",
    error: 'Invalid agent output.',
  },
  {
    code: `process.stdin.once('data', () => console.log(JSON.stringify({
      event: 'result', result: { status: 'SUCCESS', response: 'x'.repeat(4200000) }
    })));`,
    error: 'Agent frame too large.',
  },
])(
  'rejects the frame without exposing its contents: $error',
  async ({ code, error }) => {
    const agent = await mockAgent(code);
    try {
      await expect(agent.turn('text')).rejects.toThrow(new Error(error));
    } finally {
      await agent.stop();
    }
  },
  15000
);

// Windows environment names are case-insensitive. Supply a single spelling
// even when the test runner inherited COMSPEC instead of ComSpec.
function customShellEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.toUpperCase() === 'COMSPEC') delete env[key];
  return { ...env, ComSpec: 'custom-shell.exe' };
}

test.runIf(process.platform === 'win32')(
  'uses the system shell for a Windows shim and sends messages only over stdin',
  async () => {
    fs.writeFileSync(
      path.join(root, 'agent.cmd'),
      '@echo off\r\nnode shim.cjs %*\r\n'
    );
    fs.writeFileSync(
      path.join(root, 'shim.cjs'),
      `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const text = JSON.parse(line).message.content;
        const index = process.argv.indexOf('--settings');
        if (index < 2 || !require('node:fs').existsSync(process.argv[index + 1])) process.exit(1);
        if (process.argv.some(arg => arg.includes(text))) process.exit(1);
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }));
      });`
    );
    const agent = await openTransport({
      agent: 'agy',
      cwd: root,
      bin: '.\\agent.cmd',
      env: customShellEnv(),
      onExit: vi.fn(),
    });
    try {
      const message = 'notes & questions (draft)';
      await expect(agent.turn(message)).resolves.toBe(message);
    } finally {
      await agent.stop();
    }
  },
  15000
);

test.runIf(process.platform === 'win32')(
  'preserves the launch environment for native executables',
  async () => {
    fs.writeFileSync(
      path.join(root, 'native.cjs'),
      `process.stdin.once('data', () => console.log(JSON.stringify({
        event: 'result', result: { status: 'SUCCESS', response: process.env.ComSpec }
      })));`
    );
    const agent = await openTransport({
      agent: 'agy',
      cwd: root,
      bin: 'node.exe native.cjs',
      env: customShellEnv(),
      onExit: vi.fn(),
    });
    try {
      await expect(agent.turn('check')).resolves.toBe('custom-shell.exe');
    } finally {
      await agent.stop();
    }
  }
);
