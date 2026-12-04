import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';

import { PLUGIN_HOOKS } from '../../harness/hooks.js';
import { HELP, main, parseArgs } from '../cli.js';

/** @type {string} */
let root;
/** @type {string[]} */
let out;
/** @type {string[]} */
let err;
const NOW = new Date('2026-12-03T10:00:00');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugcli-')));
  for (const dir of [
    '.claude/agents',
    '.codex/agents',
    '.agents/agents',
    '.agents/skills',
  ]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  out = [];
  err = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {string} rel @param {string} content */
function write(rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function kit() {
  write(
    'kit/agents/sql-reviewer.md',
    '---\nname: sql-reviewer\ndescription: Reviews SQL\ntools: Read\n---\nBody\n'
  );
  write(
    'kit/hooks/no-prod-db/hook.json',
    JSON.stringify({
      schema: 1,
      name: 'no-prod-db',
      harnesses: ['claude', 'codex'],
      hooks: [
        { event: 'pre_tool', tools: ['shell'], run: ['node', 'guard.js'] },
      ],
    })
  );
  write('kit/hooks/no-prod-db/guard.js', '');
}

/** @param {string[]} argv @param {Record<string, unknown>} [extra] */
const cli = (argv, extra = {}) =>
  main({
    argv,
    deps: {
      rootDir: root,
      cwd: path.join(root, 'kit'),
      env: {},
      now: () => NOW,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      add: { specs: PLUGIN_HOOKS, onPath: () => true },
      list: { specs: PLUGIN_HOOKS, onPath: () => true },
      ...extra,
    },
  });

describe('parseArgs', () => {
  test('should read names after a kind flag until the next option', () => {
    expect(
      parseArgs([
        'add',
        '--url',
        'a/b',
        '--skill',
        'x',
        'y,z',
        '--agent=q',
        '--json',
      ])
    ).toEqual({
      command: 'add',
      url: 'a/b',
      skills: ['x', 'y', 'z'],
      agents: ['q'],
      hooks: null,
      positional: [],
      json: true,
      help: false,
    });
  });

  test('should keep a bare kind flag as an empty filter', () => {
    expect(parseArgs(['list', '--hook']).hooks).toEqual([]);
  });

  test('should take positional arguments and --dir=', () => {
    expect(parseArgs(['harness', 'claude,codex'])).toMatchObject({
      command: 'harness',
      positional: ['claude,codex'],
    });
    expect(parseArgs(['add', '--dir=../x']).dir).toBe('../x');
  });

  test.each([[['add', '--url']], [['add', '--dir=']]])(
    'should refuse %j without a value',
    (argv) => {
      expect(() => parseArgs(argv)).toThrow(/needs a value/);
    }
  );

  test('should want the command before its options', () => {
    expect(() => parseArgs(['--json', 'add', '--dir', '.'])).toThrow(
      /Put the command first[\s\S]*Fix: kyoten plugin help/
    );
    expect(parseArgs(['--help']).help).toBe(true);
  });

  test('should refuse an unknown option', () => {
    expect(() => parseArgs(['list', '--nope'])).toThrow(
      /Unknown option --nope[\s\S]*Fix: kyoten plugin help/
    );
  });

  test('should forward every flag and argument after run <hook> untouched', () => {
    expect(
      parseArgs([
        'run',
        'kyoten-voice',
        'test',
        '--harness',
        'agy',
        '--help',
        '--dir=.',
      ])
    ).toMatchObject({
      command: 'run',
      positional: [
        'kyoten-voice',
        'test',
        '--harness',
        'agy',
        '--help',
        '--dir=.',
      ],
      help: false,
    });
    expect(parseArgs(['run', '--help']).help).toBe(true);
  });
});

describe('main', () => {
  test('should print help', async () => {
    for (const argv of [[], ['help'], ['list', '--help'], ['-h']]) {
      out = [];
      expect(await cli(argv)).toBe(0);
      expect(out).toEqual([HELP]);
    }
  });

  test('should refuse an unknown command', async () => {
    await expect(cli(['enable'])).rejects.toThrow(/Unknown command "enable"/);
  });

  test('should add from a folder relative to the caller, then list', async () => {
    kit();
    expect(
      await cli([
        'add',
        '--dir',
        '.',
        '--agent',
        'sql-reviewer',
        '--hook',
        'no-prod-db',
      ])
    ).toBe(0);
    expect(out).toEqual([
      'Added agent sql-reviewer → claude, codex, agy (new sessions)',
      'Added hook no-prod-db → claude, codex: pre_tool (shell) node guard.js (from the next tool call)',
      "Codex: run /hooks once in Codex if you have not trusted kyoten's plugin entries yet.",
    ]);
    out = [];
    expect(await cli(['list'])).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('Skills\n  (none)');
    expect(text).toMatch(/\n {2}sql-reviewer {4}\S+\/kit +claude, codex, agy/);
    expect(text).toContain('pre_tool (shell) node guard.js');
    expect(text).toContain('! DSH has no agent files');
    expect(text).toContain(
      'Harnesses in use: claude, codex, dsh, agy (kyoten plugin harness …)'
    );
    expect(text).toContain('Hook failures: logs/<YYYYMMDD>/plugins.jsonl');
  });

  test('should filter list by kind and print JSON', async () => {
    expect(await cli(['list', '--hook', '--json'])).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      harnesses: ['claude', 'codex', 'dsh', 'agy'],
      hooks: [],
      log: 'logs/<YYYYMMDD>/plugins.jsonl',
    });
    out = [];
    await cli(['list', '--skill']);
    expect(out.join('\n')).not.toContain('Hooks');
  });

  test('should show a missing skill with its Fix line', async () => {
    write(
      'skills-lock.local.json',
      JSON.stringify({ version: 1, skills: { gone: { source: 'a/b' } } })
    );
    await cli(['list', '--skill']);
    expect(out.join('\n')).toContain(
      '! its folder is missing. Fix: kyoten plugin sync'
    );
  });

  test('should print failures and exit 1', async () => {
    kit();
    expect(await cli(['add', '--dir', '.', '--agent', 'nope'])).toBe(1);
    expect(err[0]).toMatch(/^✗ .*has no agent "nope"/);
    expect(err.at(-1)).toBe('  Fix: check the agent name');
  });

  test('should print add results as JSON', async () => {
    kit();
    expect(
      await cli(['add', '--dir', '.', '--agent', 'sql-reviewer', '--json'])
    ).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({
      added: [{ kind: 'agent', name: 'sql-reviewer' }],
      failed: [],
    });
  });

  test('should remove items and report failures', async () => {
    kit();
    await cli(['add', '--dir', '.', '--hook', 'no-prod-db']);
    out = [];
    expect(
      await cli(['remove', '--hook', 'no-prod-db', '--agent', 'nope'])
    ).toBe(1);
    expect(out[0]).toMatch(
      /^Removed hook no-prod-db: plugins\/hooks\/no-prod-db → tasks\/\.trash\//
    );
    expect(err[0]).toBe('✗ no agent named nope.');
    out = [];
    expect(await cli(['remove', '--agent', 'nope', '--json'])).toBe(1);
    expect(JSON.parse(out.join('\n')).failed[0].name).toBe('nope');
  });

  test('should set the harnesses', async () => {
    kit();
    await cli(['add', '--dir', '.', '--agent', 'sql-reviewer']);
    out = [];
    expect(await cli(['harness', 'claude,codex'])).toBe(0);
    expect(out).toEqual([
      'Harnesses in use: claude, codex.',
      'Removed .agents/agents/plugin--sql-reviewer.md.',
      'Hooks follow at their next event. Skills are in every harness.',
    ]);
    out = [];
    await cli(['harness', 'all', '--json']);
    expect(JSON.parse(out.join('\n')).harnesses).toEqual([
      'claude',
      'codex',
      'dsh',
      'agy',
    ]);
    await expect(cli(['harness'])).rejects.toThrow(/Name the harnesses/);
  });

  test('should sync and report problems', async () => {
    write('plugins/agents/x.md', 'no frontmatter\n');
    write(
      '.kyoten/plugins.json',
      JSON.stringify({
        schema: 1,
        agents: { x: { source: { dir: '/x' } } },
        hooks: {},
        generated: {},
      })
    );
    write('.claude/agents/plugin--old.md', 'stale\n');
    const sync = {
      install: async () => 0,
      link: () => [
        {
          target: '.claude/skills',
          name: 'y',
          status: 'conflict',
          detail: 'a file',
        },
      ],
    };
    expect(await cli(['sync'], { sync })).toBe(1);
    expect(out).toEqual([
      expect.stringMatching(
        /^Moved \.claude\/agents\/plugin--old\.md to tasks\/\.trash\/.* \(it was changed or not ours\)\.$/
      ),
      'Sync finished with problems (above).',
    ]);
    expect(err).toEqual([
      '✗ .claude/skills/y conflict — a file',
      expect.stringMatching(/^! agent x: frontmatter: missing/),
    ]);
    out = [];
    expect(
      await cli(['sync', '--json'], {
        sync: { install: async () => 0, link: () => [] },
      })
    ).toBe(1);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      installStatus: 0,
      linkProblems: [],
    });
  });

  test('should say when everything is in sync', async () => {
    expect(
      await cli(['sync'], { sync: { install: async () => 0, link: () => [] } })
    ).toBe(0);
    expect(out).toEqual(['Plugins are in sync.']);
  });

  test('should use INIT_CWD for a relative --dir under pnpm', async () => {
    kit();
    const code = await main({
      argv: ['add', '--dir', 'kit', '--agent', 'sql-reviewer'],
      deps: {
        rootDir: root,
        env: { INIT_CWD: root },
        now: () => NOW,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      },
    });
    expect(code).toBe(0);
    expect(
      fs.existsSync(path.join(root, 'plugins/agents/sql-reviewer.md'))
    ).toBe(true);
  });

  test('should run an added hook cli, pass caller cwd, and show cli in list', async () => {
    write(
      'kit/hooks/voice-demo/hook.json',
      JSON.stringify({
        schema: 1,
        name: 'voice-demo',
        harnesses: ['claude'],
        hooks: [{ event: 'stop', run: ['node', 'hook.js'] }],
        cli: ['node', 'manage.js'],
      })
    );
    write('kit/hooks/voice-demo/hook.js', '');
    write('kit/hooks/voice-demo/manage.js', '');
    await cli(['add', '--dir', '.', '--hook', 'voice-demo']);
    out = [];
    await cli(['list', '--hook']);
    expect(out.join('\n')).toContain('cli: node manage.js');

    const spawnSyncFn = vi.fn(() => ({ status: 0 }));
    const caller = path.join(root, 'caller');
    expect(
      await main({
        argv: ['run', 'voice-demo', 'on', '--flag'],
        deps: {
          rootDir: root,
          env: { KYOTEN_CALLER_CWD: caller },
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          run: { spawnSyncFn: /** @type {any} */ (spawnSyncFn) },
        },
      })
    ).toBe(0);
    expect(spawnSyncFn).toHaveBeenCalledWith(
      process.execPath,
      [path.join(root, 'plugins/hooks/voice-demo/manage.js'), 'on', '--flag'],
      expect.objectContaining({
        cwd: caller,
        stdio: 'inherit',
        env: expect.objectContaining({
          KYOTEN_PLUGIN_DIR: path.join(root, 'plugins/hooks/voice-demo'),
          KYOTEN_ROOT: root,
        }),
      })
    );
    await expect(cli(['run'])).rejects.toThrow(
      /Name a hook plugin to run[\s\S]*Fix: kyoten plugin list --hook/
    );
  });
});
