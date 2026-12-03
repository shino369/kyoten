import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  agentFiles,
  builtinRoleNames,
  checkAgent,
  syncAgents,
} from '../agents.js';
import { emptyState } from '../state.js';
import { CAN_LINK_FILES, linkDir } from '../../__tests__/support/links.js';

/** @type {string} */
let root;
const NOW = new Date('2026-12-03T10:00:00');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugagt-')));
  for (const dir of ['.claude/agents', '.codex/agents', '.agents/agents']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const agentMd = (name = 'sql-reviewer', extra = '') =>
  `---\nname: ${name}\ndescription: Reviews SQL\ntools: Read, Grep\nmodel: sonnet\n${extra}---\nCheck the SQL.\n`;

/** @param {string} rel @param {string} content */
function write(rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** @param {string} rel */
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
/** @param {string} rel */
const exists = (rel) => fs.existsSync(path.join(root, rel));
/** @param {string} text */
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** @param {string[]} names @param {string[] | undefined} [harnesses] */
function stateWith(names, harnesses = undefined) {
  const state = emptyState();
  for (const name of names) {
    state.agents[name] = { source: { dir: `/src/${name}` } };
  }
  if (harnesses)
    state.harnesses = /** @type {import("../state.js").Harness[]} */ (
      harnesses
    );
  return state;
}

describe('checkAgent', () => {
  test('should accept an agent with the allowed keys', () => {
    const { role, problems } = checkAgent(
      agentMd('sql-reviewer', 'skills: tdd, code-review\n'),
      'sql-reviewer.md',
      new Set()
    );
    expect(problems).toEqual([]);
    expect(role).toMatchObject({
      name: 'sql-reviewer',
      tools: ['Read', 'Grep'],
      model: 'sonnet',
      skills: ['tdd', 'code-review'],
    });
  });

  test('should accept CRLF line endings and mcp tool names', () => {
    const text = agentMd('a').replace('Read, Grep', 'mcp__db__query');
    const { problems } = checkAgent(
      text.replace(/\n/g, '\r\n'),
      'a.md',
      new Set()
    );
    expect(problems).toEqual([]);
  });

  test.each([
    ['no frontmatter', 'Just text\n', 'frontmatter: missing'],
    ['no description', '---\nname: a\n---\nBody\n', 'description: missing'],
    [
      'no name',
      '---\ndescription: d\n---\nBody\n',
      'name: missing (it must be "a", the file name)',
    ],
    [
      'a name that is not the file name',
      agentMd('other'),
      'name: must be "a" (the file name)',
    ],
    [
      'a disallowed key',
      agentMd('a', 'disallowedTools: Bash\n'),
      'disallowedTools: not allowed (allowed keys: name, description, tools, model, skills)',
    ],
    [
      'permissionMode',
      agentMd('a', 'permissionMode: bypassPermissions\n'),
      'permissionMode: not allowed (allowed keys: name, description, tools, model, skills)',
    ],
    [
      'a commented line',
      agentMd('a', '# tools: Read\n'),
      'frontmatter: "# tools: Read" is not a key: value line',
    ],
    [
      'a YAML list',
      agentMd('a', 'skills:\n  - tdd\n'),
      'skills: needs a value on the same line',
    ],
    ['a duplicate key', agentMd('a', 'tools: Bash\n'), 'tools: appears twice'],
    [
      'a tool with arguments',
      agentMd('a').replace('Read, Grep', 'Bash(git:*)'),
      'tools: "Bash(git:*)" is not a plain tool name',
    ],
    [
      'an empty tool entry',
      agentMd('a').replace('Read, Grep', ','),
      'tools: "" is not a plain tool name',
    ],
    [
      'a trailing comma in tools',
      agentMd('a').replace('Read, Grep', 'Read,'),
      'tools: "" is not a plain tool name',
    ],
    [
      'a model with spaces',
      agentMd('a').replace('model: sonnet', 'model: a b'),
      'model: "a b" is not a model name',
    ],
    [
      'a bad skill name',
      agentMd('a', 'skills: ../x\n'),
      'skills: "../x" is not a valid name: use lowercase words joined by single hyphens, at most 64 characters',
    ],
  ])('should refuse %s', (_label, text, problem) => {
    expect(checkAgent(text, 'a.md', new Set()).problems).toContain(problem);
  });

  test('should refuse a bad file name', () => {
    expect(checkAgent(agentMd('A'), 'A.md', new Set()).problems).toContain(
      'name: "A" is not a valid name: use lowercase words joined by single hyphens, at most 64 characters'
    );
  });

  test('should refuse a built-in role name', () => {
    expect(
      checkAgent(agentMd('reviewer'), 'reviewer.md', new Set(['reviewer']))
        .problems
    ).toEqual(['name: "reviewer" is a built-in role']);
  });
});

describe('builtinRoleNames', () => {
  test('should list built-in roles and skip plugin files', () => {
    write('.claude/agents/reviewer.md', agentMd('reviewer'));
    write('.claude/agents/plugin--x.md', agentMd('x'));
    write('.claude/agents/notes.txt', 'x');
    expect([...builtinRoleNames(root)]).toEqual(['reviewer']);
  });

  test('should return nothing without an agents folder', () => {
    fs.rmSync(path.join(root, '.claude'), { recursive: true });
    expect(builtinRoleNames(root).size).toBe(0);
  });
});

describe('agentFiles', () => {
  test('should render one file per agent harness in use', () => {
    const text = agentMd();
    const { role } = checkAgent(text, 'sql-reviewer.md', new Set());
    const files = agentFiles(
      /** @type {import('../../harness/roles.js').Role} */ (role),
      ['claude', 'codex', 'dsh', 'agy']
    );
    expect(files.map((f) => f.file)).toEqual([
      '.claude/agents/plugin--sql-reviewer.md',
      '.codex/agents/plugin--sql-reviewer.toml',
      '.agents/agents/plugin--sql-reviewer.md',
    ]);
    expect(files[0].content).toBe(
      '---\nname: sql-reviewer\ndescription: Reviews SQL\ntools: Read, Grep\nmodel: sonnet\n---\n<!-- Generated by kyoten plugin sync from plugins/agents/sql-reviewer.md; edit that file. -->\n\nCheck the SQL.\n'
    );
    expect(files[1].content).toContain(
      '# Generated by kyoten plugin sync from plugins/agents/sql-reviewer.md; do not edit.'
    );
    expect(files[1].content).toContain('name = "sql-reviewer"');
    expect(files[1].content).toContain('sandbox_mode = "read-only"');
    expect(files[2].content).toContain(
      '<!-- Generated by kyoten plugin sync from plugins/agents/sql-reviewer.md; do not edit. -->'
    );
    expect(files[2].content).toContain('commandExecutionPolicy: off');
  });

  test('should quote YAML-special descriptions and include skills in Claude agent files', () => {
    const text =
      '---\nname: audit-helper\ndescription: [Read-only helper,\ntools: Read, Grep\nmodel: sonnet\nskills: my-skill\n---\n\nCheck.\n';
    const { role } = checkAgent(text, 'audit-helper.md', new Set());
    const [claude] = agentFiles(
      /** @type {import('../../harness/roles.js').Role} */ (role),
      ['claude']
    );
    expect(claude.content).toBe(
      '---\nname: audit-helper\ndescription: "[Read-only helper,"\ntools: Read, Grep\nmodel: sonnet\nskills: my-skill\n---\n<!-- Generated by kyoten plugin sync from plugins/agents/audit-helper.md; edit that file. -->\n\nCheck.\n'
    );
  });

  test('should render nothing for dsh alone', () => {
    const text = agentMd();
    const { role } = checkAgent(text, 'sql-reviewer.md', new Set());
    expect(
      agentFiles(/** @type {import('../../harness/roles.js').Role} */ (role), [
        'dsh',
      ])
    ).toEqual([]);
  });
});

describe('syncAgents', () => {
  test('should write agent files and record them in the ledger', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    const result = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    expect(result.problems).toEqual([]);
    expect(result.changed).toBe(true);
    expect(result.actions).toEqual([
      { file: '.claude/agents/plugin--sql-reviewer.md', action: 'wrote' },
      { file: '.codex/agents/plugin--sql-reviewer.toml', action: 'wrote' },
      { file: '.agents/agents/plugin--sql-reviewer.md', action: 'wrote' },
    ]);
    const claude = read('.claude/agents/plugin--sql-reviewer.md');
    expect(result.generated).toEqual({
      '.claude/agents/plugin--sql-reviewer.md': {
        agent: 'sql-reviewer',
        sha256: sha(claude),
      },
      '.codex/agents/plugin--sql-reviewer.toml': {
        agent: 'sql-reviewer',
        sha256: sha(read('.codex/agents/plugin--sql-reviewer.toml')),
      },
      '.agents/agents/plugin--sql-reviewer.md': {
        agent: 'sql-reviewer',
        sha256: sha(read('.agents/agents/plugin--sql-reviewer.md')),
      },
    });
  });

  test('should do nothing the second time', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    const first = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    const second = syncAgents({
      rootDir: root,
      state: { ...stateWith(['sql-reviewer']), generated: first.generated },
      now: NOW,
    });
    expect(second.actions).toEqual([]);
    expect(second.changed).toBe(false);
    expect(second.generated).toEqual(first.generated);
  });

  test('should only write for the harnesses in use and remove the others', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    const first = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    const result = syncAgents({
      rootDir: root,
      state: {
        ...stateWith(['sql-reviewer'], ['claude', 'dsh']),
        generated: first.generated,
      },
      now: NOW,
    });
    expect(result.actions).toEqual([
      { file: '.codex/agents/plugin--sql-reviewer.toml', action: 'removed' },
      { file: '.agents/agents/plugin--sql-reviewer.md', action: 'removed' },
    ]);
    expect(exists('.codex/agents/plugin--sql-reviewer.toml')).toBe(false);
    expect(Object.keys(result.generated)).toEqual([
      '.claude/agents/plugin--sql-reviewer.md',
    ]);
  });

  test('should change nothing in a dry run', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    const result = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
      dryRun: true,
    });
    expect(result.changed).toBe(true);
    expect(result.actions).toHaveLength(3);
    expect(exists('.claude/agents/plugin--sql-reviewer.md')).toBe(false);
  });

  test('should move an edited file to the trash before replacing it', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    const first = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    write('.claude/agents/plugin--sql-reviewer.md', 'my edit\n');
    const result = syncAgents({
      rootDir: root,
      state: { ...stateWith(['sql-reviewer']), generated: first.generated },
      now: NOW,
    });
    expect(result.actions).toEqual([
      {
        file: '.claude/agents/plugin--sql-reviewer.md',
        action: 'trashed',
        to: expect.stringMatching(/^tasks\/\.trash\/20261203-100000\//),
      },
      { file: '.claude/agents/plugin--sql-reviewer.md', action: 'wrote' },
    ]);
    const trashed = path.join(root, result.actions[0].to ?? '');
    expect(fs.readFileSync(trashed, 'utf8')).toBe('my edit\n');
    expect(read('.claude/agents/plugin--sql-reviewer.md')).toContain(
      'Check the SQL.'
    );
  });

  test('should treat a file with the planned content as ours', () => {
    write('plugins/agents/sql-reviewer.md', agentMd());
    syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    // The ledger was lost, but the files are exactly what sync would write.
    const result = syncAgents({
      rootDir: root,
      state: stateWith(['sql-reviewer']),
      now: NOW,
    });
    expect(result.actions).toEqual([]);
    expect(Object.keys(result.generated)).toHaveLength(3);
  });

  test('should trash a foreign plugin-- file that is not in the ledger', () => {
    write('.codex/agents/plugin--old.toml', 'someone else\n');
    const result = syncAgents({ rootDir: root, state: emptyState(), now: NOW });
    expect(result.actions).toEqual([
      {
        file: '.codex/agents/plugin--old.toml',
        action: 'trashed',
        to: expect.stringMatching(/^tasks\/\.trash\//),
      },
    ]);
    expect(exists('.codex/agents/plugin--old.toml')).toBe(false);
  });

  test.skipIf(!CAN_LINK_FILES)(
    'should remove a plugin-- link without touching its target',
    () => {
      write('target.md', 'keep\n');
      fs.symlinkSync(
        path.join(root, 'target.md'),
        path.join(root, '.claude/agents/plugin--x.md')
      );
      const result = syncAgents({
        rootDir: root,
        state: emptyState(),
        now: NOW,
      });
      expect(result.actions).toEqual([
        { file: '.claude/agents/plugin--x.md', action: 'removed' },
      ]);
      expect(read('target.md')).toBe('keep\n');
      expect(exists('.claude/agents/plugin--x.md')).toBe(false);
    }
  );

  test('should report a plugin-- entry the trash refuses and leave it', () => {
    fs.mkdirSync(path.join(root, '.claude/agents/plugin--x.md'));
    write('.claude/agents/plugin--x.md/.env', 'SECRET=1\n');
    const result = syncAgents({ rootDir: root, state: emptyState(), now: NOW });
    expect(result.actions).toEqual([]);
    expect(result.problems).toEqual([
      expect.stringMatching(
        /^\.claude\/agents\/plugin--x\.md: could not move it to the trash[\s\S]*Fix: move it out of \.claude\/agents yourself/
      ),
    ]);
    expect(exists('.claude/agents/plugin--x.md/.env')).toBe(true);
  });

  test('should take out an agent whose name became a built-in role', () => {
    write('plugins/agents/reviewer.md', agentMd('reviewer'));
    const first = syncAgents({
      rootDir: root,
      state: stateWith(['reviewer']),
      now: NOW,
    });
    expect(first.problems).toEqual([]);
    write('.claude/agents/reviewer.md', agentMd('reviewer'));
    const result = syncAgents({
      rootDir: root,
      state: { ...stateWith(['reviewer']), generated: first.generated },
      now: NOW,
    });
    expect(result.problems).toEqual([
      'agent reviewer: "reviewer" is now a built-in role; its files were taken out.\nFix: kyoten plugin remove --agent reviewer, then add it under another name',
    ]);
    expect(exists('.claude/agents/plugin--reviewer.md')).toBe(false);
    expect(exists('.codex/agents/plugin--reviewer.toml')).toBe(false);
    expect(result.generated).toEqual({});
  });

  test('should report an agent whose source is missing or invalid', () => {
    write('plugins/agents/bad.md', 'no frontmatter\n');
    const result = syncAgents({
      rootDir: root,
      state: stateWith(['gone', 'bad']),
      now: NOW,
    });
    expect(result.problems).toEqual([
      'agent gone: plugins/agents/gone.md is missing.\nFix: kyoten plugin remove --agent gone, or add it again',
      'agent bad: frontmatter: missing.\nFix: edit plugins/agents/bad.md, then kyoten plugin sync',
    ]);
    expect(result.actions).toEqual([]);
  });

  test.skipIf(!CAN_LINK_FILES)(
    'should report a linked source file and skip it',
    () => {
      write('elsewhere.md', agentMd('x'));
      fs.mkdirSync(path.join(root, 'plugins/agents'), { recursive: true });
      fs.symlinkSync(
        path.join(root, 'elsewhere.md'),
        path.join(root, 'plugins/agents/x.md')
      );
      const result = syncAgents({
        rootDir: root,
        state: stateWith(['x']),
        now: NOW,
      });
      expect(result.problems).toEqual([
        expect.stringMatching(/^agent x: plugins\/agents\/x\.md is a link/),
      ]);
    }
  );

  test('should report a linked agent folder and skip that harness', () => {
    write('plugins/agents/x.md', agentMd('x'));
    fs.rmSync(path.join(root, '.agents/agents'), { recursive: true });
    fs.mkdirSync(path.join(root, 'other'));
    linkDir(path.join(root, 'other'), path.join(root, '.agents/agents'));
    const result = syncAgents({
      rootDir: root,
      state: stateWith(['x']),
      now: NOW,
    });
    expect(result.problems).toEqual([
      expect.stringMatching(/^\.agents\/agents is a link/),
    ]);
    expect(result.actions.map((a) => a.file)).toEqual([
      '.claude/agents/plugin--x.md',
      '.codex/agents/plugin--x.toml',
    ]);
    expect(fs.readdirSync(path.join(root, 'other'))).toEqual([]);
  });

  test('should create a missing agent folder', () => {
    write('plugins/agents/x.md', agentMd('x'));
    fs.rmSync(path.join(root, '.codex'), { recursive: true });
    syncAgents({ rootDir: root, state: stateWith(['x']), now: NOW });
    expect(exists('.codex/agents/plugin--x.toml')).toBe(true);
  });
});
