import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { PLUGIN_HOOKS } from '../../harness/hooks.js';
import { LOG_FILE, dispatch, noopOutput } from '../dispatch.js';
import { emptyState, writeState } from '../state.js';
import { linkDir } from '../../__tests__/support/links.js';

/** @type {string} */
let root;
const NOW = new Date('2026-12-03T10:00:00.000Z');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugdsp-')));
});

afterEach(() => {
  // Windows can keep a timed-out hook's working directory locked briefly.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

/**
 * Add a hook folder with one script per entry, and record it in the state.
 *
 * @param {string} name
 * @param {{ harnesses?: string[], hooks: Array<{ event: string, tools?: string[], script: string }> }} spec
 */
function addHook(
  name,
  { harnesses = ['claude', 'codex', 'dsh', 'agy'], hooks }
) {
  const dir = path.join(root, 'plugins', 'hooks', name);
  fs.mkdirSync(dir, { recursive: true });
  const entries = hooks.map((hook, index) => {
    fs.writeFileSync(path.join(dir, `h${index}.js`), hook.script);
    return {
      event: hook.event,
      ...(hook.tools ? { tools: hook.tools } : {}),
      run: ['node', `h${index}.js`],
    };
  });
  fs.writeFileSync(
    path.join(dir, 'hook.json'),
    JSON.stringify({ schema: 1, name, harnesses, hooks: entries })
  );
  const state = fs.existsSync(path.join(root, '.kyoten', 'plugins.json'))
    ? JSON.parse(
        fs.readFileSync(path.join(root, '.kyoten', 'plugins.json'), 'utf8')
      )
    : emptyState();
  state.hooks[name] = { source: { dir: `/src/${name}` } };
  writeState(root, state);
}

const readStdin = `let data = ''; process.stdin.on('data', (c) => (data += c)); process.stdin.on('end', () => main(JSON.parse(data)));`;
/** @param {string} reason */
const denyScript = (reason) =>
  `${readStdin}\nfunction main() { process.stdout.write(JSON.stringify({ decision: 'deny', reason: ${JSON.stringify(reason)} })); }`;
const recordScript = `${readStdin}\nfunction main(payload) { require('fs').writeFileSync('payload.json', JSON.stringify(payload)); }`;

const bashInput = {
  session_id: 's1',
  cwd: '/work',
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'psql prod' },
};

/** @param {Partial<Parameters<typeof dispatch>[0]>} options */
const run = (options) =>
  dispatch({
    event: 'pre_tool',
    harness: 'claude',
    input: bashInput,
    rootDir: root,
    env: {},
    now: NOW,
    specs: PLUGIN_HOOKS,
    ...options,
  });

/** @returns {any[]} */
function logLines() {
  const file = path.join(root, 'logs', '20261203', LOG_FILE);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

describe('dispatch', () => {
  test('should print nothing when no hook is added', async () => {
    expect(await run({})).toBeNull();
    expect(await run({ harness: 'agy', event: 'post_tool' })).toBe('{}');
  });

  test('should send a deny in the Claude, Codex, and DSH shape', async () => {
    addHook('no-prod-db', {
      hooks: [
        {
          event: 'pre_tool',
          tools: ['shell'],
          script: denyScript('prod is off limits'),
        },
      ],
    });
    for (const harness of /** @type {const} */ (['claude', 'codex', 'dsh'])) {
      expect(
        JSON.parse(/** @type {string} */ (await run({ harness })))
      ).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: '[Plugin no-prod-db] prod is off limits',
        },
      });
    }
  });

  test('should send the hook a payload with the normalized tool', async () => {
    addHook('rec', { hooks: [{ event: 'pre_tool', script: recordScript }] });
    expect(await run({})).toBeNull();
    const payload = JSON.parse(
      fs.readFileSync(
        path.join(root, 'plugins', 'hooks', 'rec', 'payload.json'),
        'utf8'
      )
    );
    expect(payload).toEqual({
      event: 'pre_tool',
      harness: 'claude',
      session: 's1',
      cwd: '/work',
      root,
      tool: { kind: 'shell', name: 'Bash', command: 'psql prod', files: [] },
      raw: bashInput,
    });
  });

  test('should send a stop hook no tool', async () => {
    addHook('rec', { hooks: [{ event: 'stop', script: recordScript }] });
    expect(
      await run({ event: 'stop', input: { session_id: 's2' } })
    ).toBeNull();
    const payload = JSON.parse(
      fs.readFileSync(
        path.join(root, 'plugins', 'hooks', 'rec', 'payload.json'),
        'utf8'
      )
    );
    expect(payload).toEqual({
      event: 'stop',
      harness: 'claude',
      session: 's2',
      cwd: null,
      root,
      raw: { session_id: 's2' },
    });
  });

  test('should only run hooks subscribed to the event and tool kind', async () => {
    addHook('edits', {
      hooks: [
        { event: 'pre_tool', tools: ['edit'], script: denyScript('no edits') },
        { event: 'stop', script: denyScript('ignored') },
      ],
    });
    expect(await run({})).toBeNull();
    expect(
      JSON.parse(
        /** @type {string} */ (
          await run({
            input: { tool_name: 'Write', tool_input: { file_path: '/a' } },
          })
        )
      ).hookSpecificOutput.permissionDecisionReason
    ).toBe('[Plugin edits] no edits');
  });

  test('should ignore output from post_tool and stop hooks', async () => {
    addHook('loud', {
      hooks: [
        { event: 'post_tool', script: denyScript('x') },
        { event: 'stop', script: denyScript('x') },
      ],
    });
    expect(await run({ event: 'post_tool' })).toBeNull();
    expect(await run({ event: 'stop' })).toBeNull();
    expect(logLines()).toEqual([]);
  });

  test('should join the reasons of several denying hooks', async () => {
    addHook('a', { hooks: [{ event: 'pre_tool', script: denyScript('one') }] });
    addHook('b', { hooks: [{ event: 'pre_tool', script: denyScript('two') }] });
    const output = JSON.parse(/** @type {string} */ (await run({})));
    expect(output.hookSpecificOutput.permissionDecisionReason).toBe(
      '[Plugin a] one\n[Plugin b] two'
    );
  });

  test('should keep a deny when another hook is slow, and log the timeout', async () => {
    addHook('slow', {
      hooks: [{ event: 'pre_tool', script: 'setTimeout(() => {}, 10000);' }],
    });
    addHook('fast', {
      hooks: [{ event: 'pre_tool', script: denyScript('fast') }],
    });
    const started = Date.now();
    const output = await run({ timeoutMs: 1000 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(
      JSON.parse(/** @type {string} */ (output)).hookSpecificOutput
        .permissionDecisionReason
    ).toBe('[Plugin fast] fast');
    expect(logLines()).toEqual([
      expect.objectContaining({
        hook: 'slow',
        event: 'pre_tool',
        problem: 'timeout',
      }),
    ]);
  });

  test('should log a failing hook with its redacted stderr and run on', async () => {
    addHook('broken', {
      hooks: [
        {
          event: 'pre_tool',
          script:
            "process.stderr.write('boom API_KEY=sk-live-1234567890abcdef\\n'); process.exit(3);",
        },
      ],
    });
    expect(await run({})).toBeNull();
    const [line] = logLines();
    expect(line).toMatchObject({
      at: NOW.toISOString(),
      harness: 'claude',
      event: 'pre_tool',
      hook: 'broken',
      problem: 'exit',
      status: 3,
    });
    expect(line.stderr).toContain('boom');
    expect(line.stderr).not.toContain('sk-live-1234567890abcdef');
  });

  test('should log output that is not a deny', async () => {
    addHook('chatty', {
      hooks: [{ event: 'pre_tool', script: "process.stdout.write('hello');" }],
    });
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([
      expect.objectContaining({ hook: 'chatty', problem: 'output' }),
    ]);
  });

  test('should log a hook whose command cannot start', async () => {
    addHook('nocmd', { hooks: [{ event: 'pre_tool', script: '' }] });
    const file = path.join(root, 'plugins', 'hooks', 'nocmd', 'hook.json');
    const hook = JSON.parse(fs.readFileSync(file, 'utf8'));
    hook.hooks[0].run = ['kyoten-no-such-command-xyz'];
    fs.writeFileSync(file, JSON.stringify(hook));
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([
      expect.objectContaining({ hook: 'nocmd', problem: 'spawn' }),
    ]);
  });

  test('should log a hook whose spawn throws and still run the others', async () => {
    addHook('a', { hooks: [{ event: 'pre_tool', script: denyScript('x') }] });
    addHook('b', {
      hooks: [{ event: 'pre_tool', script: denyScript('kept') }],
    });
    const { spawn } = await import('child_process');
    /** @type {any} */
    const spawnFn = (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) => {
      if (path.basename(options.cwd) === 'a') throw new Error('spawn EINVAL');
      return spawn(command, args, options);
    };
    const output = JSON.parse(/** @type {string} */ (await run({ spawnFn })));
    expect(output.hookSpecificOutput.permissionDecisionReason).toBe(
      '[Plugin b] kept'
    );
    expect(logLines()).toEqual([
      expect.objectContaining({
        hook: 'a',
        problem: 'spawn',
        detail: 'spawn EINVAL',
      }),
    ]);
  });

  test('should not wait for a process the hook leaves running', async () => {
    addHook('daemon', {
      hooks: [
        {
          event: 'pre_tool',
          script: `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' }).unref();\nprocess.stdout.write(JSON.stringify({ decision: 'deny', reason: 'kept' }));`,
        },
      ],
    });
    const started = Date.now();
    const output = JSON.parse(
      /** @type {string} */ (await run({ timeoutMs: 2000 }))
    );
    expect(output.hookSpecificOutput.permissionDecisionReason).toBe(
      '[Plugin daemon] kept'
    );
    expect(Date.now() - started).toBeLessThan(1500);
    expect(logLines()).toEqual([]);
  });

  test('should run a .cmd hook through cmd.exe on Windows', async () => {
    addHook('win', { hooks: [{ event: 'pre_tool', script: '' }] });
    const dir = path.join(root, 'plugins', 'hooks', 'win');
    fs.writeFileSync(path.join(dir, 'guard.cmd'), '@echo off\r\n');
    fs.chmodSync(path.join(dir, 'guard.cmd'), 0o755);
    const file = path.join(dir, 'hook.json');
    const hook = JSON.parse(fs.readFileSync(file, 'utf8'));
    hook.hooks[0].run = ['guard.cmd', 'arg'];
    fs.writeFileSync(file, JSON.stringify(hook));
    /** @type {any[]} */
    const calls = [];
    /** @type {any} */
    const spawnFn = (/** @type {any[]} */ ...args) => {
      calls.push(args);
      throw new Error('recorded');
    };
    await run({ spawnFn, platform: 'win32', env: { ComSpec: 'cmd.exe' } });
    expect(calls).toHaveLength(1);
    const [command, args, options] = calls[0];
    expect(command).toBe('cmd.exe');
    expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    // A temp path with ~ (Windows short names) comes quoted.
    expect(args[3]).toMatch(/guard\.cmd"? arg"$/);
    expect(options).toMatchObject({ cwd: dir, windowsVerbatimArguments: true });
  });

  test('should skip and log an invalid hook.json', async () => {
    addHook('bad', { hooks: [{ event: 'pre_tool', script: denyScript('x') }] });
    fs.writeFileSync(
      path.join(root, 'plugins', 'hooks', 'bad', 'hook.json'),
      '{'
    );
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([
      expect.objectContaining({
        hook: 'bad',
        problem: 'invalid',
        detail: 'hook.json: not valid JSON',
      }),
    ]);
  });

  test('should skip and log a hook whose folder is gone', async () => {
    addHook('gone', {
      hooks: [{ event: 'pre_tool', script: denyScript('x') }],
    });
    fs.rmSync(path.join(root, 'plugins', 'hooks', 'gone'), { recursive: true });
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([
      expect.objectContaining({ hook: 'gone', problem: 'invalid' }),
    ]);
  });

  test('should not follow a linked hook folder', async () => {
    addHook('real', {
      hooks: [{ event: 'pre_tool', script: denyScript('x') }],
    });
    const hooksDir = path.join(root, 'plugins', 'hooks');
    fs.renameSync(path.join(hooksDir, 'real'), path.join(root, 'elsewhere'));
    linkDir(path.join(root, 'elsewhere'), path.join(hooksDir, 'real'));
    expect(await run({})).toBeNull();
    expect(logLines()[0]).toMatchObject({ hook: 'real', problem: 'invalid' });
  });

  test('should run nothing on a harness the hook does not list or that is not in use', async () => {
    addHook('only-codex', {
      harnesses: ['codex'],
      hooks: [{ event: 'pre_tool', script: denyScript('x') }],
    });
    expect(await run({ harness: 'claude' })).toBeNull();
    const state = JSON.parse(
      fs.readFileSync(path.join(root, '.kyoten', 'plugins.json'), 'utf8')
    );
    writeState(root, { ...state, harnesses: ['claude'] });
    expect(await run({ harness: 'codex' })).toBeNull();
  });

  test('should run nothing for an event the harness does not wire', async () => {
    addHook('agy-deny', {
      hooks: [{ event: 'pre_tool', script: denyScript('x') }],
    });
    expect(await run({ harness: 'agy' })).toBe('{}');
  });

  test('should run nothing for headless runs and review roles', async () => {
    addHook('deny', {
      hooks: [{ event: 'pre_tool', script: denyScript('x') }],
    });
    expect(await run({ env: { MEMORY_EXTRACT: '1' } })).toBeNull();
    expect(
      await run({ input: { ...bashInput, agent_type: 'reviewer' } })
    ).toBeNull();
    expect(
      await run({ input: { ...bashInput, agent_type: 'verifier' } })
    ).toBeNull();
    expect(
      await run({ input: { ...bashInput, agent_type: 'planner' } })
    ).not.toBeNull();
  });

  test('should fail open and log when the state file is broken', async () => {
    fs.mkdirSync(path.join(root, '.kyoten'));
    fs.writeFileSync(path.join(root, '.kyoten', 'plugins.json'), '{');
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([expect.objectContaining({ problem: 'state' })]);
  });

  test('should send agy a deny in its own shape', async () => {
    addHook('deny', {
      hooks: [{ event: 'post_tool', script: denyScript('x') }],
    });
    const specs = PLUGIN_HOOKS.map((spec) =>
      spec.id === 'plugins-pre-tool'
        ? { ...spec, agy: [{ event: 'PreToolUse' }] }
        : spec
    );
    addHook('deny2', {
      hooks: [{ event: 'pre_tool', script: denyScript('no') }],
    });
    expect(
      JSON.parse(
        /** @type {string} */ (
          await run({
            harness: 'agy',
            specs,
            input: {
              toolCall: { name: 'run_command', args: { CommandLine: 'ls' } },
            },
          })
        )
      )
    ).toEqual({ decision: 'deny', reason: '[Plugin deny2] no' });
  });
});

describe('dispatch on an approval', () => {
  const approvalInput = {
    session_id: 's4',
    cwd: '/work',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'git push' },
    permission_mode: 'default',
  };

  test('should run approval hooks on Claude Code and Codex and print nothing, even when a hook prints', async () => {
    addHook('rec', {
      hooks: [{ event: 'approval', script: recordScript }],
    });
    addHook('loud', {
      hooks: [{ event: 'approval', script: denyScript('not a decision') }],
    });
    for (const harness of /** @type {const} */ (['claude', 'codex'])) {
      expect(
        await run({ event: 'approval', harness, input: approvalInput })
      ).toBeNull();
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(root, 'plugins', 'hooks', 'rec', 'payload.json'),
            'utf8'
          )
        )
      ).toEqual({
        event: 'approval',
        harness,
        session: 's4',
        cwd: '/work',
        root,
        raw: approvalInput,
      });
    }
    expect(logLines()).toEqual([]);
  });

  test('should not run approval hooks on harnesses without an approval event', async () => {
    addHook('rec', {
      hooks: [{ event: 'approval', script: recordScript }],
    });
    const file = path.join(root, 'plugins', 'hooks', 'rec', 'payload.json');
    expect(
      await run({ event: 'approval', harness: 'dsh', input: approvalInput })
    ).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    expect(
      await run({
        event: 'approval',
        harness: 'agy',
        input: approvalInput,
      })
    ).toBe('{}');
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('dispatch on a prompt', () => {
  /** @param {unknown} answer */
  const say = (answer) =>
    `${readStdin}\nfunction main() { process.stdout.write(${JSON.stringify(JSON.stringify(answer))}); }`;
  const promptInput = { session_id: 's3', prompt: 'hi' };

  test("should add the hooks' context in each harness shape", async () => {
    addHook('a', {
      hooks: [{ event: 'prompt', script: say({ context: 'one' }) }],
    });
    addHook('b', {
      hooks: [{ event: 'prompt', script: say({ context: 'two' }) }],
    });
    addHook('quiet', {
      hooks: [{ event: 'prompt', script: readStdin + '\nfunction main() {}' }],
    });
    for (const harness of /** @type {const} */ (['claude', 'codex', 'dsh'])) {
      expect(
        JSON.parse(
          /** @type {string} */ (
            await run({ event: 'prompt', harness, input: promptInput })
          )
        )
      ).toEqual({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: 'one\ntwo',
        },
      });
    }
    expect(
      JSON.parse(
        /** @type {string} */ (
          await run({
            event: 'prompt',
            harness: 'agy',
            input: { invocationNum: 0 },
          })
        )
      )
    ).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: 'one\ntwo' } }],
    });
    expect(logLines()).toEqual([]);
  });

  test("should run agy prompt hooks on a turn's first invocation only", async () => {
    addHook('rec', { hooks: [{ event: 'prompt', script: recordScript }] });
    expect(
      await run({
        event: 'prompt',
        harness: 'agy',
        input: { invocationNum: 1 },
      })
    ).toBe('{}');
    const file = path.join(root, 'plugins', 'hooks', 'rec', 'payload.json');
    expect(fs.existsSync(file)).toBe(false);
    expect(await run({ event: 'prompt', input: promptInput })).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      event: 'prompt',
      harness: 'claude',
      session: 's3',
      cwd: null,
      root,
      raw: promptInput,
    });
  });

  test('should log prompt output that is not a context, and cut a long one', async () => {
    addHook('bad', {
      hooks: [{ event: 'prompt', script: say({ decision: 'deny' }) }],
    });
    addHook('plain', {
      hooks: [
        {
          event: 'prompt',
          script: `${readStdin}\nfunction main() { process.stdout.write('hello'); }`,
        },
      ],
    });
    addHook('long', {
      hooks: [{ event: 'prompt', script: say({ context: 'x'.repeat(9000) }) }],
    });
    const output = JSON.parse(
      /** @type {string} */ (await run({ event: 'prompt', input: promptInput }))
    );
    expect(output.hookSpecificOutput.additionalContext).toBe('x'.repeat(4000));
    expect(logLines()).toEqual([
      expect.objectContaining({
        hook: 'bad',
        problem: 'output',
        event: 'prompt',
      }),
      expect.objectContaining({
        hook: 'plain',
        problem: 'output',
        event: 'prompt',
      }),
    ]);
  });

  test('should ignore empty and whitespace-only prompt context without logging', async () => {
    addHook('empty', {
      hooks: [{ event: 'prompt', script: say({ context: '' }) }],
    });
    addHook('blank', {
      hooks: [{ event: 'prompt', script: say({ context: '   \n\t ' }) }],
    });
    expect(await run({ event: 'prompt', input: promptInput })).toBeNull();
    expect(
      await run({
        event: 'prompt',
        harness: 'agy',
        input: { invocationNum: 0 },
      })
    ).toBe('{}');
    expect(logLines()).toEqual([]);
  });

  test('should not leave lone surrogates when cutting or forwarding prompt context', async () => {
    addHook('emoji', {
      hooks: [
        {
          event: 'prompt',
          script: say({ context: `${'a'.repeat(3999)}🎉rest` }),
        },
      ],
    });
    addHook('wide', {
      hooks: [{ event: 'prompt', script: say({ context: '！'.repeat(4005) }) }],
    });
    addHook('lone', {
      hooks: [{ event: 'prompt', script: say({ context: 'ok\uD83Dbad' }) }],
    });
    const raw = /** @type {string} */ (
      await run({ event: 'prompt', input: promptInput })
    );
    expect(raw).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
    const output = JSON.parse(raw);
    expect(output.hookSpecificOutput.additionalContext).toBe(
      `${'a'.repeat(3999)}\n${'！'.repeat(4000)}\nok\uFFFDbad`
    );
    expect(logLines()).toEqual([]);
  });

  test('should not let a pre_tool hook deny through a context', async () => {
    addHook('ctx', {
      hooks: [{ event: 'pre_tool', script: say({ context: 'x' }) }],
    });
    expect(await run({})).toBeNull();
    expect(logLines()).toEqual([
      expect.objectContaining({ problem: 'output' }),
    ]);
  });
});

describe('noopOutput', () => {
  test('should print {} only for agy', () => {
    expect(noopOutput('agy')).toBe('{}');
    expect(noopOutput('claude')).toBeNull();
  });
});

describe('the dispatcher script', () => {
  test('should fail open on input that is not JSON', () => {
    const script = path.join(import.meta.dirname, '..', 'dispatch.js');
    const result = spawnSync(
      process.execPath,
      [script, '--event', 'pre_tool', '--harness', 'agy'],
      {
        input: '{',
        encoding: 'utf8',
        env: { ...process.env, MEMORY_EXTRACT: '' },
      }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{}');
  });

  test('should print nothing for Claude with no hooks', () => {
    const script = path.join(import.meta.dirname, '..', 'dispatch.js');
    const result = spawnSync(
      process.execPath,
      [script, '--event', 'stop', '--harness', 'claude'],
      {
        input: '{}',
        encoding: 'utf8',
        env: { ...process.env, MEMORY_EXTRACT: '1' },
      }
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });
});
