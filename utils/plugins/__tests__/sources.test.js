import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';

import {
  checkUrl,
  copyItem,
  fetchSource,
  fileProblems,
  findItem,
  listItems,
  missingItemMessage,
  removeStaging,
  stageCopy,
} from '../sources.js';
import { CAN_LINK_FILES, linkDir } from '../../__tests__/support/links.js';

/** @type {string} */
let root;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugsrc-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * @param {string} base
 * @param {Record<string, string>} files
 */
function writeTree(base, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

const skillMd = (/** @type {string} */ name) =>
  `---\nname: ${name}\ndescription: A skill\n---\nBody\n`;
const agentMd = (/** @type {string} */ name) =>
  `---\nname: ${name}\ndescription: An agent\ntools: Read\n---\nBody\n`;
const hookJson = (/** @type {string} */ name) =>
  JSON.stringify({ schema: 1, name, harnesses: ['claude'], hooks: [] });

describe('checkUrl', () => {
  test.each([
    ['someone/agent-kit', 'https://github.com/someone/agent-kit.git'],
    ['someone/agent-kit.git', 'https://github.com/someone/agent-kit.git'],
    ['https://gitlab.com/a/b.git', 'https://gitlab.com/a/b.git'],
    ['ssh://git@example.com/a/b.git', 'ssh://git@example.com/a/b.git'],
    [
      'git@github.com:someone/agent-kit.git',
      'git@github.com:someone/agent-kit.git',
    ],
  ])('should accept %s', (input, url) => {
    expect(checkUrl(input)).toEqual({ url, label: input });
  });

  test.each([
    ['https://user:token@github.com/a/b.git'],
    ['https://token@github.com/a/b.git'],
    ['ssh://git:pw@example.com/a/b.git'],
    ['http://github.com/a/b.git'],
    ['file:///etc'],
    ['ext::sh -c touch% /tmp/x'],
    ['-uupload-pack=touch'],
    ['git@github.com:-x/y'],
    ['git@-oProxyCommand=x:a/b'],
    ['ssh://-host/a/b.git'],
    ['a/b/c'],
    ['https://'],
    ['someone/agent kit'],
    ['someone/agent-kit\n'],
    [''],
  ])('should refuse %j', (input) => {
    expect(() => checkUrl(input)).toThrow(
      /Fix: use https:\/\/…, ssh:\/\/…, git@host:path, or owner\/repo/
    );
  });
});

describe('fetchSource', () => {
  const opts = () => ({
    rootDir: root,
    cwd: root,
    now: new Date('2026-12-03T10:00:00.000Z'),
    pid: 42,
  });

  test('should clone a URL into staging, record the commit, and drop .git', () => {
    const run = vi.fn((_cmd, args, options) => {
      if (args[0] === 'clone') {
        const dest = args.at(-1);
        writeTree(dest, { '.git/HEAD': 'ref', 'agents/a.md': agentMd('a') });
        return { status: 0 };
      }
      expect(options.encoding).toBe('utf8');
      return { status: 0, stdout: 'abc123\n' };
    });
    const fetched = fetchSource({
      ...opts(),
      url: 'someone/agent-kit',
      run,
      env: { GIT_DIR: '/bad', GIT_SSH_COMMAND: 'ssh -i k', PATH: '/bin' },
    });
    expect(fetched.source).toEqual({
      url: 'https://github.com/someone/agent-kit.git',
      commit: 'abc123',
    });
    expect(fetched.label).toBe('someone/agent-kit');
    expect(fetched.staging).toBe(
      path.join(
        root,
        '.kyoten',
        'tmp',
        `plugin-add-42-${Date.parse('2026-12-03T10:00:00.000Z')}`
      )
    );
    expect(fs.existsSync(path.join(fetched.root, 'agents', 'a.md'))).toBe(true);
    expect(fs.existsSync(path.join(fetched.root, '.git'))).toBe(false);
    const [cmd, args, options] = run.mock.calls[0];
    expect(cmd).toBe('git');
    expect(args).toEqual([
      'clone',
      '--depth',
      '1',
      '--no-recurse-submodules',
      '--',
      'https://github.com/someone/agent-kit.git',
      path.join(fetched.staging, 'src'),
    ]);
    expect(options.stdio).toBe('inherit');
    // The repository-redirecting variables go; the user's git settings stay.
    expect(options.env).toEqual({ GIT_SSH_COMMAND: 'ssh -i k', PATH: '/bin' });
  });

  test('should remove staging and fail with a Fix line when the clone fails', () => {
    const run = vi.fn(() => ({ status: 128 }));
    expect(() =>
      fetchSource({ ...opts(), url: 'someone/agent-kit', run, env: {} })
    ).toThrow(/Could not clone someone\/agent-kit[\s\S]*Fix:/);
    expect(fs.readdirSync(path.join(root, '.kyoten', 'tmp'))).toEqual([]);
  });

  test('should remove staging when the commit cannot be read', () => {
    const run = vi.fn((_cmd, args) =>
      args[0] === 'clone' ? { status: 0 } : { status: 1, stdout: '' }
    );
    expect(() =>
      fetchSource({ ...opts(), url: 'someone/agent-kit', run, env: {} })
    ).toThrow(/Could not read the commit/);
    expect(fs.readdirSync(path.join(root, '.kyoten', 'tmp'))).toEqual([]);
  });

  test('should refuse a bad URL before running git', () => {
    const run = vi.fn();
    expect(() => fetchSource({ ...opts(), url: 'file:///x', run })).toThrow(
      /Fix:/
    );
    expect(run).not.toHaveBeenCalled();
  });

  test('should use a folder in place, resolved from cwd', () => {
    const src = path.join(root, 'src', 'kit');
    writeTree(src, { 'agents/a.md': agentMd('a') });
    const fetched = fetchSource({
      ...opts(),
      cwd: path.join(root, 'src'),
      dir: 'kit',
    });
    expect(fetched.root).toBe(src);
    expect(fetched.source).toEqual({ dir: src.split(path.sep).join('/') });
    expect(fetched.label).toBe(src.split(path.sep).join('/'));
    expect(fs.existsSync(fetched.staging)).toBe(true);
    removeStaging(fetched.staging);
    expect(fs.existsSync(fetched.staging)).toBe(false);
  });

  test('should refuse a folder that does not exist', () => {
    expect(() => fetchSource({ ...opts(), dir: 'nope' })).toThrow(
      /is not a folder[\s\S]*Fix:/
    );
  });
});

describe('findItem', () => {
  test('should find a skill at the root, under skills/, or as a folder', () => {
    writeTree(root, { 'SKILL.md': skillMd('top') });
    expect(findItem(root, 'skill', 'top')).toBe('.');
    expect(findItem(root, 'skill', 'other')).toBeNull();
    writeTree(root, {
      'skills/one/SKILL.md': skillMd('one'),
      'two/SKILL.md': skillMd('two'),
    });
    expect(findItem(root, 'skill', 'one')).toBe('skills/one');
    expect(findItem(root, 'skill', 'two')).toBe('two');
  });

  test('should prefer agents/<name>.md over <name>.md', () => {
    writeTree(root, { 'x.md': agentMd('x') });
    expect(findItem(root, 'agent', 'x')).toBe('x.md');
    expect(findItem(root, 'agent', 'y')).toBeNull();
    writeTree(root, { 'agents/x.md': agentMd('x') });
    expect(findItem(root, 'agent', 'x')).toBe('agents/x.md');
  });

  test('should find a hook under hooks/ or at the root by its name', () => {
    writeTree(root, { 'hook.json': hookJson('top') });
    expect(findItem(root, 'hook', 'top')).toBe('.');
    expect(findItem(root, 'hook', 'x')).toBeNull();
    writeTree(root, { 'hooks/x/hook.json': hookJson('x') });
    expect(findItem(root, 'hook', 'x')).toBe('hooks/x');
  });

  test('should ignore a root hook.json that is not JSON', () => {
    writeTree(root, { 'hook.json': '{' });
    expect(findItem(root, 'hook', 'x')).toBeNull();
  });

  test.skipIf(!CAN_LINK_FILES)(
    'should find a linked item so the copy can refuse it',
    () => {
      writeTree(root, { 'real.md': agentMd('x') });
      fs.mkdirSync(path.join(root, 'agents'));
      fs.symlinkSync(
        path.join(root, 'real.md'),
        path.join(root, 'agents', 'x.md')
      );
      expect(findItem(root, 'agent', 'x')).toBe('agents/x.md');
    }
  );

  test('should refuse an unsafe name', () => {
    expect(() => findItem(root, 'agent', '../x')).toThrow(/not a valid name/);
  });
});

describe('listItems and missingItemMessage', () => {
  test('should list every kind of item in a source', () => {
    writeTree(root, {
      'SKILL.md': skillMd('top-skill'),
      'skills/one/SKILL.md': skillMd('one'),
      'two/SKILL.md': skillMd('two'),
      'agents/a.md': agentMd('a'),
      'b.md': agentMd('b'),
      'README.md': '# readme\n',
      'hooks/h/hook.json': hookJson('h'),
      'hook.json': hookJson('top-hook'),
      'agents/Bad.md': agentMd('Bad'),
    });
    expect(listItems(root)).toEqual({
      skill: ['one', 'top-skill', 'two'],
      agent: ['a', 'b'],
      hook: ['h', 'top-hook'],
    });
  });

  test('should list nothing for an empty folder', () => {
    expect(listItems(root)).toEqual({ skill: [], agent: [], hook: [] });
  });

  test('should name the asked kind first and other kinds that exist', () => {
    expect(
      missingItemMessage('someone/agent-kit', 'hook', 'guard', {
        skill: [],
        agent: ['sql-reviewer'],
        hook: ['no-prod-db'],
      })
    ).toBe(
      'someone/agent-kit has no hook "guard". Hooks in it: no-prod-db. Agents in it: sql-reviewer.'
    );
    expect(
      missingItemMessage('kit', 'skill', 'x', {
        skill: [],
        agent: [],
        hook: [],
      })
    ).toBe('kit has no skill "x". Skills in it: none.');
  });
});

describe('stageCopy', () => {
  test('should copy an item into staging and report its problems', () => {
    writeTree(root, {
      'src/hooks/x/hook.json': hookJson('x'),
      'src/hooks/x/.env': '',
      'src/hooks/x/.ENV.local': '',
      'src/hooks/x/Cert.PEM': '',
      'src/hooks/x/Secrets/token.txt': '',
    });
    const staging = path.join(root, 'staging');
    expect(
      stageCopy({
        root: path.join(root, 'src'),
        kind: 'hook',
        name: 'x',
        staging,
        label: 'src',
      })
    ).toEqual({
      rel: 'hooks/x',
      staged: path.join(staging, 'hooks', 'x'),
      problems: [
        '.ENV.local: looks like a secret (move it out of the item)',
        '.env: looks like a secret (move it out of the item)',
        'Cert.PEM: looks like a secret (move it out of the item)',
        'Secrets: looks like a secret (move it out of the item)',
      ],
    });
  });

  test('should refuse an item reached through a linked folder', () => {
    writeTree(root, { 'outside/x.md': agentMd('x') });
    fs.mkdirSync(path.join(root, 'src'));
    linkDir(path.join(root, 'outside'), path.join(root, 'src', 'agents'));
    expect(() =>
      stageCopy({
        root: path.join(root, 'src'),
        kind: 'agent',
        name: 'x',
        staging: path.join(root, 'staging'),
        label: 'src',
      })
    ).toThrow(/agents\/x\.md is reached through a link[\s\S]*Fix:/);
    expect(fs.existsSync(path.join(root, 'staging'))).toBe(false);
  });
});

describe('copyItem and fileProblems', () => {
  test('should copy a folder without .git and node_modules', () => {
    const from = path.join(root, 'from');
    writeTree(from, {
      'hook.json': '{}',
      'lib/guard.js': 'x',
      '.git/HEAD': 'x',
      'node_modules/p/index.js': 'x',
    });
    const to = path.join(root, 'to');
    expect(copyItem(from, to)).toEqual({ links: [] });
    expect(fs.readdirSync(to).sort()).toEqual(['hook.json', 'lib']);
    expect(fs.readFileSync(path.join(to, 'lib', 'guard.js'), 'utf8')).toBe('x');
    expect(fileProblems(to, [])).toEqual([]);
  });

  test('should copy a single file', () => {
    writeTree(root, { 'a.md': 'x' });
    const to = path.join(root, 'out', 'a.md');
    expect(copyItem(path.join(root, 'a.md'), to)).toEqual({ links: [] });
    expect(fs.readFileSync(to, 'utf8')).toBe('x');
    expect(fileProblems(to, [])).toEqual([]);
  });

  test.skipIf(!CAN_LINK_FILES)('should not copy links and report them', () => {
    const from = path.join(root, 'from');
    writeTree(from, { 'hook.json': '{}', 'real.js': 'x' });
    fs.symlinkSync(path.join(from, 'real.js'), path.join(from, 'link.js'));
    const to = path.join(root, 'to');
    const { links } = copyItem(from, to);
    expect(links).toEqual(['link.js']);
    expect(fs.existsSync(path.join(to, 'link.js'))).toBe(false);
    expect(fileProblems(to, links)).toEqual([
      'link.js: is a link (only regular files are allowed)',
    ]);
  });

  test.skipIf(!CAN_LINK_FILES)('should report a linked item itself', () => {
    writeTree(root, { 'real.md': 'x' });
    fs.symlinkSync(path.join(root, 'real.md'), path.join(root, 'a.md'));
    const { links } = copyItem(
      path.join(root, 'a.md'),
      path.join(root, 'b.md')
    );
    expect(links).toEqual(['.']);
    expect(fileProblems(path.join(root, 'b.md'), links)).toEqual([
      '.: is a link (only regular files are allowed)',
    ]);
  });

  test.each([
    ['.env'],
    ['.env.local'],
    ['.envrc'],
    ['credentials.json'],
    ['id.pem'],
    ['server.key'],
    ['secrets/a.txt'],
  ])('should report the secret-looking file %s', (rel) => {
    const dir = path.join(root, 'item');
    writeTree(dir, { 'hook.json': '{}', [rel]: 'x' });
    expect(fileProblems(dir, [])).toEqual([
      `${rel.split('/')[0]}: looks like a secret (move it out of the item)`,
    ]);
  });

  test('should check a single file name', () => {
    writeTree(root, { '.env': 'x' });
    expect(fileProblems(path.join(root, '.env'), [])).toEqual([
      '.env: looks like a secret (move it out of the item)',
    ]);
  });
});
