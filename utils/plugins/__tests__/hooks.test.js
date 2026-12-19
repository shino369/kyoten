import fs from 'fs';
import os from 'os';
import path from 'path';

import { PLUGIN_HOOKS } from '../../harness/hooks.js';
import {
  checkHook,
  hookNotes,
  hookReach,
  resolveCliCommand,
  resolveCommand,
  onSystemPath,
  wiredEvents,
} from '../hooks.js';
import { CAN_LINK_FILES } from '../../__tests__/support/links.js';

/** @type {string} */
let dir;

beforeEach(() => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'plughook-'))
  );
  dir = path.join(root, 'no-prod-db');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'guard.js'), '');
});

afterEach(() => {
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

/** @returns {any} */
const valid = () => ({
  schema: 1,
  name: 'no-prod-db',
  description: 'Refuse psql against the production database',
  harnesses: ['claude', 'codex', 'dsh'],
  hooks: [{ event: 'pre_tool', tools: ['shell'], run: ['node', 'guard.js'] }],
});

/** @type {(name: string) => boolean} */
const onPath = (name) => name === 'notify-send';

describe('checkHook', () => {
  test('should accept a valid hook.json', () => {
    const { hook, problems, warnings } = checkHook(
      JSON.stringify(valid()),
      dir,
      { onPath }
    );
    expect(problems).toEqual([]);
    expect(warnings).toEqual([]);
    expect(hook).toEqual({
      ...valid(),
      hooks: [
        { event: 'pre_tool', tools: ['shell'], run: ['node', 'guard.js'] },
      ],
    });
  });

  test('should default tools to every kind on tool events', () => {
    const value = valid();
    value.hooks = [
      { event: 'post_tool', run: ['node', 'guard.js'] },
      { event: 'stop', run: ['notify-send', 'done'] },
      { event: 'prompt', run: ['node', 'guard.js'] },
      { event: 'approval', run: ['node', 'guard.js'] },
    ];
    const { hook, problems } = checkHook(JSON.stringify(value), dir, {
      onPath,
    });
    expect(problems).toEqual([]);
    expect(hook?.hooks).toEqual([
      {
        event: 'post_tool',
        tools: ['shell', 'edit', 'read'],
        run: ['node', 'guard.js'],
      },
      { event: 'stop', run: ['notify-send', 'done'] },
      { event: 'prompt', run: ['node', 'guard.js'] },
      { event: 'approval', run: ['node', 'guard.js'] },
    ]);
  });

  test('should accept a script path inside the folder', () => {
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'run.sh'), '');
    const value = valid();
    value.hooks[0].run = ['./bin/run.sh'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual(
      []
    );
  });

  test('should warn when a command is not on PATH', () => {
    const value = valid();
    value.hooks[0].run = ['psql-guard'];
    expect(checkHook(JSON.stringify(value), dir, { onPath })).toMatchObject({
      problems: [],
      warnings: ['hooks[0].run: psql-guard is not on PATH'],
    });
  });

  test.each([
    ['not JSON', '{', 'hook.json: not valid JSON'],
    ['an array', '[]', 'hook.json: not an object'],
  ])('should refuse %s', (_label, text, problem) => {
    expect(checkHook(text, dir, { onPath }).problems).toEqual([problem]);
  });

  test.each([
    ['an unknown key', { extra: 1 }, 'extra: unknown key'],
    ['another schema', { schema: 2 }, 'schema: must be 1'],
    [
      'a name that is not the folder',
      { name: 'other' },
      'name: must be "no-prod-db" (the folder name)',
    ],
    [
      'a description that is not a string',
      { description: 3 },
      'description: must be a string',
    ],
    [
      'no harnesses',
      { harnesses: [] },
      'harnesses: list one or more of claude, codex, dsh, agy',
    ],
    [
      'an unknown harness',
      { harnesses: ['vim'] },
      'harnesses: list one or more of claude, codex, dsh, agy',
    ],
    [
      'a repeated harness',
      { harnesses: ['claude', 'claude'] },
      'harnesses: claude appears twice',
    ],
    ['no hooks', { hooks: [] }, 'hooks: list one or more hooks'],
  ])('should refuse %s', (_label, change, problem) => {
    const { hook, problems } = checkHook(
      JSON.stringify({ ...valid(), ...change }),
      dir,
      { onPath }
    );
    expect(hook).toBeNull();
    expect(problems).toContain(problem);
  });

  test.each([
    ['a hook that is not an object', 'x', 'hooks[0]: must be an object'],
    [
      'an unknown hook key',
      { event: 'stop', run: ['node', 'guard.js'], when: 1 },
      'hooks[0].when: unknown key',
    ],
    [
      'an unknown event',
      { event: 'session', run: ['node', 'guard.js'] },
      'hooks[0].event: must be pre_tool, post_tool, stop, prompt, or approval',
    ],
    [
      'tools on stop',
      { event: 'stop', tools: ['shell'], run: ['node', 'guard.js'] },
      'hooks[0].tools: only for pre_tool and post_tool',
    ],
    [
      'an unknown tool kind',
      { event: 'pre_tool', tools: ['net'], run: ['node', 'guard.js'] },
      'hooks[0].tools: list one or more of shell, edit, read',
    ],
    [
      'empty tools',
      { event: 'pre_tool', tools: [], run: ['node', 'guard.js'] },
      'hooks[0].tools: list one or more of shell, edit, read',
    ],
    [
      'no run',
      { event: 'stop' },
      'hooks[0].run: must be a list of strings, the first one not empty',
    ],
    [
      'a run that is a string',
      { event: 'stop', run: 'node guard.js' },
      'hooks[0].run: must be a list of strings, the first one not empty',
    ],
    [
      'an empty command',
      { event: 'stop', run: [''] },
      'hooks[0].run: must be a list of strings, the first one not empty',
    ],
    [
      'a NUL in an argument',
      { event: 'stop', run: ['node', 'a\u0000b'] },
      'hooks[0].run: must be a list of strings, the first one not empty',
    ],
    [
      'an absolute command',
      { event: 'stop', run: ['/bin/sh'] },
      'hooks[0].run: /bin/sh must be node, a command on PATH, or a file in the hook folder',
    ],
    [
      'a path out of the folder',
      { event: 'stop', run: ['../x.sh'] },
      'hooks[0].run: ../x.sh must be node, a command on PATH, or a file in the hook folder',
    ],
    [
      'a missing script',
      { event: 'stop', run: ['./nope.sh'] },
      'hooks[0].run: ./nope.sh is not a file in the hook folder',
    ],
  ])('should refuse %s', (_label, entry, problem) => {
    const { problems } = checkHook(
      JSON.stringify({ ...valid(), hooks: [entry] }),
      dir,
      { onPath }
    );
    expect(problems).toContain(problem);
  });

  test.skipIf(!CAN_LINK_FILES)('should refuse a linked script', () => {
    fs.writeFileSync(path.join(path.dirname(dir), 'real.sh'), '');
    fs.symlinkSync(
      path.join(path.dirname(dir), 'real.sh'),
      path.join(dir, 'link.sh')
    );
    const value = valid();
    value.hooks[0].run = ['./link.sh'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'hooks[0].run: ./link.sh is not a file in the hook folder',
    ]);
  });
});

describe('onSystemPath', () => {
  test('should find a file in a PATH folder', () => {
    const bin = path.join(path.dirname(dir), 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tool'), '');
    expect(onSystemPath('tool', { PATH: bin }, 'linux')).toBe(true);
    expect(onSystemPath('other', { PATH: bin }, 'linux')).toBe(false);
    expect(onSystemPath('tool', {}, 'linux')).toBe(false);
  });

  test('should try PATHEXT extensions on Windows', () => {
    const bin = path.join(path.dirname(dir), 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tool.EXE'), '');
    expect(onSystemPath('tool', { Path: bin }, 'win32')).toBe(true);
    expect(onSystemPath('tool', { Path: bin, PATHEXT: '.CMD' }, 'win32')).toBe(
      false
    );
  });
});

describe('resolveCommand', () => {
  test('should run node with the Node running kyoten', () => {
    expect(resolveCommand(['node', 'guard.js'], dir)).toEqual({
      command: process.execPath,
      args: ['guard.js'],
    });
  });

  test('should run a file in the folder by its path', () => {
    expect(resolveCommand(['guard.js', '-x'], dir)).toEqual({
      command: path.join(dir, 'guard.js'),
      args: ['-x'],
    });
    expect(resolveCommand(['./guard.js'], dir).command).toBe(
      path.join(dir, 'guard.js')
    );
  });

  test('should leave a PATH command to the system', () => {
    expect(resolveCommand(['notify-send', 'hi'], dir)).toEqual({
      command: 'notify-send',
      args: ['hi'],
    });
  });
});

describe('checkHook cli and resolveCliCommand', () => {
  test('should accept an optional valid cli argv and reject invalid cli values', () => {
    const value = valid();
    value.cli = ['node', 'guard.js'];
    const ok = checkHook(JSON.stringify(value), dir, { onPath });
    expect(ok.problems).toEqual([]);
    expect(ok.hook?.cli).toEqual(['node', 'guard.js']);

    value.cli = [];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'cli: must be a list of strings, the first one not empty',
    ]);

    value.cli = ['/usr/bin/env', 'node'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'cli: /usr/bin/env must be node, a command on PATH, or a file in the hook folder',
    ]);

    value.cli = ['node', 'missing.js'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'cli: missing.js is not a file in the hook folder',
    ]);

    value.cli = ['node', '../outside.js'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'cli: ../outside.js is not a file in the hook folder',
    ]);

    value.cli = ['node', '/abs/script.js'];
    expect(checkHook(JSON.stringify(value), dir, { onPath }).problems).toEqual([
      'cli: /abs/script.js is not a file in the hook folder',
    ]);

    value.cli = ['missing-cli'];
    expect(checkHook(JSON.stringify(value), dir, { onPath })).toMatchObject({
      problems: [],
      warnings: ['cli: missing-cli is not on PATH'],
    });
  });

  test('should resolve a folder script for node cli commands and leave flags or outside paths alone', () => {
    expect(resolveCliCommand(['node', 'guard.js', 'on'], dir)).toEqual({
      command: process.execPath,
      args: [path.join(dir, 'guard.js'), 'on'],
    });
    expect(resolveCliCommand(['node', '-e', '1'], dir)).toEqual({
      command: process.execPath,
      args: ['-e', '1'],
    });
    expect(resolveCliCommand(['node', '../outside.js'], dir)).toEqual({
      command: process.execPath,
      args: ['../outside.js'],
    });
    expect(resolveCliCommand(['notify-send', 'hi'], dir)).toEqual({
      command: 'notify-send',
      args: ['hi'],
    });
  });
});

describe('wiredEvents', () => {
  test('should read the plugin events each harness wires', () => {
    expect([...wiredEvents('claude', PLUGIN_HOOKS)]).toEqual([
      'pre_tool',
      'post_tool',
      'stop',
      'prompt',
      'approval',
    ]);
    expect([...wiredEvents('codex', PLUGIN_HOOKS)]).toEqual([
      'pre_tool',
      'post_tool',
      'stop',
      'prompt',
      'approval',
    ]);
    expect([...wiredEvents('dsh', PLUGIN_HOOKS)]).toEqual([
      'pre_tool',
      'post_tool',
      'stop',
      'prompt',
    ]);
    expect([...wiredEvents('agy', PLUGIN_HOOKS)]).toEqual([
      'post_tool',
      'stop',
      'prompt',
    ]);
  });

  test('should wire nothing when the manifest has no plugin entries', () => {
    expect(wiredEvents('claude', []).size).toBe(0);
  });
});

describe('hookReach and hookNotes', () => {
  const hook = () =>
    /** @type {import('../hooks.js').HookFile} */ ({
      ...valid(),
      harnesses: ['claude', 'codex', 'agy'],
      hooks: [
        {
          event: 'pre_tool',
          tools: ['shell', 'read'],
          run: ['node', 'guard.js'],
        },
        { event: 'stop', run: ['node', 'guard.js'] },
      ],
    });

  test('should reach the listed harnesses in use that wire one of its events', () => {
    expect(
      hookReach(hook(), ['claude', 'codex', 'dsh', 'agy'], PLUGIN_HOOKS)
    ).toEqual(['claude', 'codex', 'agy']);
    expect(hookReach(hook(), ['codex'], PLUGIN_HOOKS)).toEqual(['codex']);
  });

  test('should note where a hook can never run', () => {
    expect(
      hookNotes(hook(), ['claude', 'codex', 'dsh', 'agy'], PLUGIN_HOOKS)
    ).toEqual([
      'pre_tool is not wired on agy yet',
      'pre_tool read never runs on codex (Codex reads files through the shell)',
    ]);
  });

  test('should only note harnesses in use', () => {
    expect(hookNotes(hook(), ['claude'], PLUGIN_HOOKS)).toEqual([]);
  });
});
