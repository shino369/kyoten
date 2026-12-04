import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';

import { PLUGIN_HOOKS } from '../../harness/hooks.js';
import {
  addPlugins,
  listPlugins,
  removePlugins,
  runHookCli,
  setHarnesses,
  sourceLabel,
  syncAgentFiles,
  syncPlugins,
} from '../items.js';
import { readState } from '../state.js';
import { CAN_LINK_FILES } from '../../__tests__/support/links.js';

/** @type {string} */
let root;
const NOW = new Date('2026-12-03T10:00:00');
const onPath = () => true;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugitm-')));
  for (const dir of [
    '.claude/agents',
    '.codex/agents',
    '.agents/agents',
    '.agents/skills',
  ]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  write('.claude/agents/reviewer.md', agentMd('reviewer'));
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
/** @param {string} rel */
const exists = (rel) => fs.existsSync(path.join(root, rel));

/** @param {string} name */
function agentMd(name) {
  return `---\nname: ${name}\ndescription: Reviews SQL\ntools: Read\n---\nBody\n`;
}
/** @param {string} name @param {object} [extra] */
function hookJson(name, extra = {}) {
  return JSON.stringify({
    schema: 1,
    name,
    harnesses: ['claude', 'codex', 'agy'],
    hooks: [{ event: 'pre_tool', tools: ['shell'], run: ['node', 'guard.js'] }],
    ...extra,
  });
}
const skillMd = (/** @type {string} */ name) =>
  `---\nname: ${name}\ndescription: S\n---\nBody\n`;

/** A source folder with one agent, one hook, and one skill. */
function kit() {
  write('kit/agents/sql-reviewer.md', agentMd('sql-reviewer'));
  write('kit/hooks/no-prod-db/hook.json', hookJson('no-prod-db'));
  write('kit/hooks/no-prod-db/guard.js', '');
  write('kit/skills/my-skill/SKILL.md', skillMd('my-skill'));
}

/** @param {Partial<Parameters<typeof addPlugins>[0]>} options */
const add = (options) =>
  addPlugins({
    rootDir: root,
    cwd: root,
    now: NOW,
    log: () => {},
    specs: PLUGIN_HOOKS,
    onPath,
    ...options,
  });

describe('sourceLabel', () => {
  test('should shorten GitHub URLs and show the commit', () => {
    expect(
      sourceLabel({
        url: 'https://github.com/a/b.git',
        commit: '3f2a9c1deadbeef',
      })
    ).toBe('a/b (3f2a9c1)');
    expect(sourceLabel({ url: 'git@host:a/b.git' })).toBe('git@host:a/b.git');
    expect(sourceLabel({ dir: '/src/x' })).toBe('/src/x');
  });
});

describe('addPlugins from a folder', () => {
  test('should land an agent, a hook, and a skill and record their sources', async () => {
    kit();
    const result = await add({
      dir: 'kit',
      agents: ['sql-reviewer'],
      hooks: ['no-prod-db'],
      skills: ['my-skill'],
    });
    expect(result.failed).toEqual([]);
    expect(result.codex).toBe(true);
    expect(result.added.map((a) => a.line)).toEqual([
      'Added agent sql-reviewer → claude, codex, agy (new sessions)',
      'Added hook no-prod-db → claude, codex: pre_tool (shell) node guard.js (from the next tool call)',
      'Added skill my-skill (.agents/skills/my-skill) → every harness',
    ]);
    expect(exists('plugins/agents/sql-reviewer.md')).toBe(true);
    expect(exists('plugins/hooks/no-prod-db/guard.js')).toBe(true);
    expect(exists('.agents/skills/my-skill/SKILL.md')).toBe(true);
    expect(exists('.claude/agents/plugin--sql-reviewer.md')).toBe(true);
    expect(exists('.codex/agents/plugin--sql-reviewer.toml')).toBe(true);
    const state = readState(root);
    expect(state.agents['sql-reviewer'].source).toEqual({
      dir: `${root.split(path.sep).join('/')}/kit`,
      path: 'agents/sql-reviewer.md',
    });
    expect(state.hooks['no-prod-db'].source.path).toBe('hooks/no-prod-db');
    expect(Object.keys(state.generated)).toHaveLength(3);
    expect(fs.readdirSync(path.join(root, '.kyoten', 'tmp'))).toEqual([]);
  });

  test('should refuse a name the source does not have and add the rest', async () => {
    kit();
    const result = await add({ dir: 'kit', agents: ['nope', 'sql-reviewer'] });
    expect(result.added.map((a) => a.name)).toEqual(['sql-reviewer']);
    expect(result.failed).toEqual([
      {
        kind: 'agent',
        name: 'nope',
        problem: expect.stringContaining(
          'has no agent "nope". Agents in it: sql-reviewer. Skills in it: my-skill. Hooks in it: no-prod-db.'
        ),
      },
    ]);
  });

  test('should refuse an invalid hook and a built-in agent name', async () => {
    write('kit/hooks/bad/hook.json', hookJson('bad', { extra: 1 }));
    write('kit/agents/reviewer.md', agentMd('reviewer'));
    const result = await add({
      dir: 'kit',
      hooks: ['bad'],
      agents: ['reviewer'],
    });
    expect(result.added).toEqual([]);
    expect(result.failed.map((f) => f.problem.split('\n')[0])).toEqual([
      'agent reviewer: name: "reviewer" is a built-in role.',
      'hook bad: extra: unknown key.',
    ]);
    expect(exists('plugins')).toBe(false);
  });

  test('should refuse a hook folder without hook.json', async () => {
    write('kit/hooks/empty/x.js', '');
    write('kit/hooks/empty/hook.json', hookJson('empty'));
    fs.rmSync(path.join(root, 'kit/hooks/empty/hook.json'));
    const result = await add({ dir: 'kit/hooks/empty', hooks: ['empty'] });
    expect(result.failed[0].problem).toMatch(/has no hook "empty"/);
  });

  test('should refuse an item that is already added', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'] });
    const result = await add({ dir: 'kit', agents: ['sql-reviewer'] });
    expect(result.failed[0].problem).toMatch(
      /already added[\s\S]*Fix: kyoten plugin remove --agent sql-reviewer/
    );
  });

  test('should adopt a hook copied into plugins/ by hand', async () => {
    write('plugins/hooks/mine/hook.json', hookJson('mine'));
    write('plugins/hooks/mine/guard.js', '');
    expect(
      listPlugins({ rootDir: root, specs: PLUGIN_HOOKS, onPath }).hooks[0]
    ).toMatchObject({
      name: 'mine',
      status: 'not added',
      problems: [
        expect.stringContaining(
          'Fix: kyoten plugin add --dir plugins/hooks/mine --hook mine'
        ),
      ],
    });
    const result = await add({ dir: 'plugins/hooks/mine', hooks: ['mine'] });
    expect(result.failed).toEqual([]);
    expect(readState(root).hooks.mine.source.dir).toMatch(
      /plugins\/hooks\/mine$/
    );
    expect(exists('plugins/hooks/mine/guard.js')).toBe(true);
  });

  test('should refuse to overwrite a hand-made item from another source', async () => {
    kit();
    write('plugins/agents/sql-reviewer.md', 'mine\n');
    const result = await add({ dir: 'kit', agents: ['sql-reviewer'] });
    expect(result.failed[0].problem).toMatch(
      /plugins\/agents\/sql-reviewer\.md already exists but was not added/
    );
    expect(
      fs.readFileSync(path.join(root, 'plugins/agents/sql-reviewer.md'), 'utf8')
    ).toBe('mine\n');
  });

  test('should report a skill that cannot be added', async () => {
    kit();
    const result = await add({ dir: 'kit', skills: ['nope'] });
    expect(result.failed[0]).toMatchObject({ kind: 'skill', name: 'nope' });
  });

  test('should refuse no source, two sources, and no items', async () => {
    await expect(add({ agents: ['a'] })).rejects.toThrow(/--url or --dir/);
    await expect(add({ url: 'a/b', dir: '.', agents: ['a'] })).rejects.toThrow(
      /--url or --dir/
    );
    await expect(add({ dir: '.' })).rejects.toThrow(/Name the items/);
    await expect(add({ url: 'file:///x', agents: ['a'] })).rejects.toThrow(
      /Fix: use https/
    );
  });
});

describe('addPlugins rollback', () => {
  test('should move items back and keep the state when the agent sync fails', async () => {
    kit();
    // A foreign plugin-- file must go to the trash, and the trash is a file.
    write('.claude/agents/plugin--foreign.md', 'not ours\n');
    write('tasks/.trash', 'not a folder');
    await expect(
      add({ dir: 'kit', agents: ['sql-reviewer'], hooks: ['no-prod-db'] })
    ).rejects.toThrow(/not a folder/);
    expect(exists('plugins/agents/sql-reviewer.md')).toBe(false);
    expect(exists('plugins/hooks/no-prod-db')).toBe(false);
    expect(readState(root)).toEqual({
      schema: 1,
      agents: {},
      hooks: {},
      generated: {},
    });
    expect(exists('.claude/agents/plugin--foreign.md')).toBe(true);
    expect(fs.readdirSync(path.join(root, '.kyoten', 'tmp'))).toEqual([]);
  });
});

describe('addPlugins from a URL', () => {
  test('should install skills with skills.sh and agents from a clone', async () => {
    const addSkills = vi.fn(async () => 0);
    /** @type {any} */
    const run = vi.fn((_cmd, args) => {
      if (args[0] === 'clone') {
        const dest = args.at(-1);
        fs.mkdirSync(path.join(dest, 'agents'), { recursive: true });
        fs.writeFileSync(
          path.join(dest, 'agents', 'sql-reviewer.md'),
          agentMd('sql-reviewer')
        );
        return { status: 0 };
      }
      return { status: 0, stdout: 'abc1234def\n' };
    });
    const result = await add({
      url: 'someone/agent-kit',
      skills: ['pdf-tools'],
      agents: ['sql-reviewer'],
      run,
      addSkills,
      env: {},
    });
    expect(addSkills).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'someone/agent-kit',
        skills: ['pdf-tools'],
      })
    );
    expect(result.added.map((a) => a.line)).toEqual([
      'Added skill pdf-tools (skills-lock.local.json) → every harness',
      'Added agent sql-reviewer → claude, codex, agy (new sessions)',
    ]);
    expect(readState(root).agents['sql-reviewer'].source).toEqual({
      url: 'https://github.com/someone/agent-kit.git',
      commit: 'abc1234def',
      path: 'agents/sql-reviewer.md',
    });
  });

  test('should not clone for skills only, and report a failed install', async () => {
    const run = vi.fn();
    const result = await add({
      url: 'a/b',
      skills: ['x'],
      run,
      addSkills: async () => 1,
    });
    expect(run).not.toHaveBeenCalled();
    expect(result.failed).toEqual([
      expect.objectContaining({
        name: 'x',
        problem: expect.stringContaining('Fix: kyoten plugin sync'),
      }),
    ]);
  });
});

describe('listPlugins', () => {
  test('should show added items, where they reach, problems, and notes', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'], hooks: ['no-prod-db'] });
    write('plugins/agents/loose.md', agentMd('loose'));
    const data = listPlugins({ rootDir: root, specs: PLUGIN_HOOKS, onPath });
    expect(data.harnesses).toEqual(['claude', 'codex', 'dsh', 'agy']);
    expect(data.agents).toEqual([
      {
        name: 'loose',
        status: 'not added',
        source: '',
        reaches: [],
        problems: [
          expect.stringContaining(
            'kyoten plugin add --dir plugins/agents --agent loose'
          ),
        ],
        notes: [],
      },
      {
        name: 'sql-reviewer',
        status: 'added',
        source: `${root.split(path.sep).join('/')}/kit`,
        reaches: ['claude', 'codex', 'agy'],
        problems: [],
        notes: [
          'DSH has no agent files; tell a DSH agent to follow plugins/agents/sql-reviewer.md',
        ],
      },
    ]);
    expect(data.hooks).toEqual([
      expect.objectContaining({
        name: 'no-prod-db',
        reaches: ['claude', 'codex'],
        entries: [
          { event: 'pre_tool', tools: ['shell'], run: ['node', 'guard.js'] },
        ],
        notes: ['pre_tool is not wired on agy yet'],
      }),
    ]);
  });

  test('should report a missing or broken item', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'], hooks: ['no-prod-db'] });
    fs.rmSync(path.join(root, 'plugins/agents/sql-reviewer.md'));
    fs.writeFileSync(
      path.join(root, 'plugins/hooks/no-prod-db/hook.json'),
      '{'
    );
    write('.claude/agents/sql-reviewer.md', agentMd('sql-reviewer'));
    const data = listPlugins({ rootDir: root, specs: PLUGIN_HOOKS, onPath });
    expect(data.agents[0].problems).toEqual([
      'clashes with the built-in role sql-reviewer; it does not run',
      'plugins/agents/sql-reviewer.md is missing',
    ]);
    expect(data.hooks[0].problems).toEqual(['hook.json: not valid JSON']);
    fs.rmSync(path.join(root, 'plugins/hooks/no-prod-db/hook.json'));
    expect(
      listPlugins({ rootDir: root, specs: PLUGIN_HOOKS, onPath }).hooks[0]
        .problems
    ).toEqual(['plugins/hooks/no-prod-db/hook.json is missing']);
  });

  test.skipIf(!CAN_LINK_FILES)('should report a linked item', () => {
    write('elsewhere.md', agentMd('x'));
    fs.mkdirSync(path.join(root, 'plugins/agents'), { recursive: true });
    fs.symlinkSync(
      path.join(root, 'elsewhere.md'),
      path.join(root, 'plugins/agents/x.md')
    );
    expect(
      listPlugins({ rootDir: root, specs: PLUGIN_HOOKS, onPath }).agents[0]
        .problems[0]
    ).toMatch(/plugins\/agents\/x\.md is a link/);
  });

  test('should fail when the state cannot be read', () => {
    write('.kyoten/plugins.json', '{');
    expect(() => listPlugins({ rootDir: root })).toThrow(/is not valid/);
  });
});

describe('removePlugins', () => {
  test('should trash an agent, its generated files, and a hook', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'], hooks: ['no-prod-db'] });
    const result = removePlugins({
      rootDir: root,
      agents: ['sql-reviewer'],
      hooks: ['no-prod-db'],
      now: NOW,
    });
    expect(result.failed).toEqual([]);
    expect(result.removed.map((r) => r.line)).toEqual([
      expect.stringMatching(
        /^Removed agent sql-reviewer: \.agents\/agents\/plugin--sql-reviewer\.md, \.claude\/agents\/plugin--sql-reviewer\.md, \.codex\/agents\/plugin--sql-reviewer\.toml; plugins\/agents\/sql-reviewer\.md → tasks\/\.trash\/20261203-100000\/workspace\/plugins\/agents\/sql-reviewer\.md$/
      ),
      expect.stringMatching(
        /^Removed hook no-prod-db: plugins\/hooks\/no-prod-db → tasks\/\.trash\//
      ),
    ]);
    expect(exists('.claude/agents/plugin--sql-reviewer.md')).toBe(false);
    expect(exists('plugins/hooks/no-prod-db')).toBe(false);
    const state = readState(root);
    expect(state.agents).toEqual({});
    expect(state.hooks).toEqual({});
    expect(state.generated).toEqual({});
  });

  test('should remove a skill', async () => {
    kit();
    await add({ dir: 'kit', skills: ['my-skill'] });
    const result = removePlugins({
      rootDir: root,
      skills: ['my-skill'],
      now: NOW,
    });
    expect(result.removed[0].line).toMatch(
      /^Removed skill my-skill: \.agents\/skills\/my-skill → tasks\/\.trash\//
    );
  });

  test('should refuse built-in, unknown, and secret-holding items', async () => {
    kit();
    await add({ dir: 'kit', hooks: ['no-prod-db'] });
    write('plugins/hooks/no-prod-db/.envrc', 'X=1');
    const result = removePlugins({
      rootDir: root,
      agents: ['reviewer', 'nope'],
      hooks: ['no-prod-db'],
      skills: ['nope'],
      now: NOW,
    });
    expect(result.removed).toEqual([]);
    expect(result.failed.map((f) => f.problem.split('\n')[0])).toEqual([
      'agent reviewer is a built-in role and cannot be removed.',
      'no agent named nope.',
      expect.stringContaining(
        'holds .envrc, which looks like a secret; nothing was removed'
      ),
      'no skill named nope.',
    ]);
    expect(exists('plugins/hooks/no-prod-db/guard.js')).toBe(true);
    expect(readState(root).hooks).toHaveProperty('no-prod-db');
  });

  test('should drop a state entry whose files are gone', async () => {
    kit();
    await add({ dir: 'kit', hooks: ['no-prod-db'] });
    fs.rmSync(path.join(root, 'plugins/hooks/no-prod-db'), { recursive: true });
    const result = removePlugins({
      rootDir: root,
      hooks: ['no-prod-db'],
      now: NOW,
    });
    expect(result.removed[0].line).toBe('Removed hook no-prod-db');
    expect(readState(root).hooks).toEqual({});
  });

  test('should refuse no items', () => {
    expect(() => removePlugins({ rootDir: root })).toThrow(/Name the items/);
  });
});

describe('setHarnesses and sync', () => {
  test('should remove agent files for harnesses no longer in use', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'] });
    const result = setHarnesses({
      rootDir: root,
      list: 'claude,dsh',
      now: NOW,
    });
    expect(result.harnesses).toEqual(['claude', 'dsh']);
    expect(result.actions.map((a) => `${a.action} ${a.file}`)).toEqual([
      'removed .codex/agents/plugin--sql-reviewer.toml',
      'removed .agents/agents/plugin--sql-reviewer.md',
    ]);
    expect(readState(root).harnesses).toEqual(['claude', 'dsh']);
    const all = setHarnesses({ rootDir: root, list: 'all', now: NOW });
    expect(all.harnesses).toEqual(['claude', 'codex', 'dsh', 'agy']);
    expect(readState(root)).not.toHaveProperty('harnesses');
  });

  test('should report in a dry run and write in a real sync', async () => {
    kit();
    await add({ dir: 'kit', agents: ['sql-reviewer'] });
    fs.rmSync(path.join(root, '.codex/agents/plugin--sql-reviewer.toml'));
    const dry = syncAgentFiles({ rootDir: root, now: NOW, dryRun: true });
    expect(dry.changed).toBe(true);
    expect(exists('.codex/agents/plugin--sql-reviewer.toml')).toBe(false);
    const result = await syncPlugins({
      rootDir: root,
      now: NOW,
      install: async () => 0,
      link: () => [],
      log: () => {},
    });
    expect(result.installStatus).toBe(0);
    expect(result.agents.actions).toEqual([
      { file: '.codex/agents/plugin--sql-reviewer.toml', action: 'wrote' },
    ]);
    expect(exists('.codex/agents/plugin--sql-reviewer.toml')).toBe(true);
  });

  test('should report link problems from sync', async () => {
    const result = await syncPlugins({
      rootDir: root,
      now: NOW,
      install: async () => 1,
      link: () => [{ target: '.claude/skills', name: 'x', status: 'conflict' }],
      log: () => {},
    });
    expect(result.installStatus).toBe(1);
    expect(result.linkProblems).toHaveLength(1);
  });
});

describe('runHookCli', () => {
  test('should run the declared cli command and return its exit status or signal code', async () => {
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
    await add({ dir: 'kit', hooks: ['voice-demo'] });

    const spawnOk = vi.fn(() => ({ status: 0, signal: null }));
    expect(
      runHookCli({
        rootDir: root,
        name: 'voice-demo',
        args: ['status'],
        cwd: root,
        env: { FOO: '1' },
        platform: 'linux',
        spawnSyncFn: /** @type {any} */ (spawnOk),
      })
    ).toBe(0);
    expect(spawnOk).toHaveBeenCalledWith(
      process.execPath,
      [path.join(root, 'plugins/hooks/voice-demo/manage.js'), 'status'],
      expect.objectContaining({
        cwd: root,
        stdio: 'inherit',
        env: expect.objectContaining({
          FOO: '1',
          KYOTEN_PLUGIN_DIR: path.join(root, 'plugins/hooks/voice-demo'),
          KYOTEN_ROOT: root,
        }),
      })
    );

    const spawnSig = vi.fn(() => ({ status: null, signal: 'SIGTERM' }));
    expect(
      runHookCli({
        rootDir: root,
        name: 'voice-demo',
        spawnSyncFn: /** @type {any} */ (spawnSig),
      })
    ).toBe(1);

    const spawnNull = vi.fn(() => ({ status: null, signal: null }));
    expect(
      runHookCli({
        rootDir: root,
        name: 'voice-demo',
        spawnSyncFn: /** @type {any} */ (spawnNull),
      })
    ).toBe(0);

    const spawnErr = vi.fn(() => ({ error: new Error('ENOENT') }));
    expect(() =>
      runHookCli({
        rootDir: root,
        name: 'voice-demo',
        spawnSyncFn: /** @type {any} */ (spawnErr),
      })
    ).toThrow(/failed to run hook voice-demo: ENOENT/);
  });

  test('should refuse invalid names, unadded hooks, missing/invalid hook.json, and hooks without cli', async () => {
    expect(() => runHookCli({ rootDir: root, name: '../bad' })).toThrow(
      /Fix: kyoten plugin list --hook/
    );
    expect(() => runHookCli({ rootDir: root, name: 'missing' })).toThrow(
      /hook missing is not added/
    );

    kit();
    await add({ dir: 'kit', hooks: ['no-prod-db'] });
    expect(() => runHookCli({ rootDir: root, name: 'no-prod-db' })).toThrow(
      /has no cli command in hook\.json/
    );

    write('plugins/hooks/no-prod-db/hook.json', '{');
    expect(() => runHookCli({ rootDir: root, name: 'no-prod-db' })).toThrow(
      /hook no-prod-db: hook\.json: not valid JSON/
    );

    fs.rmSync(path.join(root, 'plugins/hooks/no-prod-db/hook.json'));
    expect(() => runHookCli({ rootDir: root, name: 'no-prod-db' })).toThrow(
      /plugins\/hooks\/no-prod-db\/hook\.json is missing/
    );
  });
});
