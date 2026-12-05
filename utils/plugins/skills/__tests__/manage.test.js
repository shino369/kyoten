import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';

import {
  addDirSkill,
  addUrlSkills,
  listSkillInfo,
  removeSkill,
} from '../manage.js';
import { CAN_LINK_FILES, linkDir } from '../../../__tests__/support/links.js';

/** @type {string} */
let root;
/** @type {string} */
let staging;
const NOW = new Date('2026-12-03T10:00:00');

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugskl-')));
  staging = path.join(root, '.kyoten', 'tmp', 'stage');
  fs.mkdirSync(staging, { recursive: true });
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
const skillMd = (/** @type {string} */ name) =>
  `---\nname: ${name}\ndescription: A skill\n---\nBody\n`;
/** @param {Record<string, unknown>} skills */
const lock = (skills) => JSON.stringify({ version: 1, skills });

function workspace() {
  write('.agents/skills/web-browsing/SKILL.md', skillMd('web-browsing'));
  write('.agents/skills/tdd/SKILL.md', skillMd('tdd'));
  write('.agents/skills/pdf-tools/SKILL.md', skillMd('pdf-tools'));
  write('.agents/skills/my-notes/SKILL.md', skillMd('my-notes'));
  write('skills-lock.json', lock({ tdd: { source: 'mattpocock/skills' } }));
  write(
    'skills-lock.local.json',
    lock({
      'pdf-tools': { source: 'someone/agent-skills' },
      gone: { source: 'someone/gone' },
    })
  );
}

describe('listSkillInfo', () => {
  test('should list built-in, added, missing, and local skills', async () => {
    workspace();
    expect(listSkillInfo(root)).toEqual([
      { name: 'tdd', status: 'built-in', source: 'mattpocock/skills' },
      { name: 'web-browsing', status: 'built-in', source: 'kyoten' },
      { name: 'gone', status: 'missing', source: 'someone/gone' },
      { name: 'pdf-tools', status: 'added', source: 'someone/agent-skills' },
      { name: 'my-notes', status: 'local', source: '.agents/skills/my-notes' },
    ]);
  });

  test('should list nothing in an empty workspace', async () => {
    expect(listSkillInfo(root)).toEqual([]);
  });

  test('should list pnpm-linked skills as built-in without duplicating folder copies', () => {
    workspace();
    const target = path.join(root, 'node_modules', 'agent-browser', 'skill');
    write(
      'node_modules/agent-browser/skill/SKILL.md',
      skillMd('agent-browser')
    );
    linkDir(
      target,
      path.join(root, '.agents/skills/pnpm-agent-browser-agent-browser')
    );
    const dupTarget = path.join(root, 'node_modules', 'tdd', 'skill');
    write('node_modules/tdd/skill/SKILL.md', skillMd('tdd'));
    linkDir(dupTarget, path.join(root, '.agents/skills/pnpm-tdd-tdd'));

    expect(listSkillInfo(root)).toContainEqual({
      name: 'agent-browser',
      status: 'built-in',
      source: 'pnpm',
    });
    expect(
      listSkillInfo(root).filter((item) => item.name === 'tdd')
    ).toHaveLength(1);
    expect(() =>
      removeSkill({ rootDir: root, name: 'pnpm-agent-browser-agent-browser' })
    ).toThrow(/built in/);
  });
});

describe('addUrlSkills', () => {
  test('should install the names that pass and report the others', async () => {
    workspace();
    const add = vi.fn(async () => 0);
    const result = await addUrlSkills({
      rootDir: root,
      source: 'someone/agent-skills',
      names: ['new-one', 'tdd', 'pdf-tools', 'Bad'],
      add,
      log: () => {},
    });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'someone/agent-skills',
        skills: ['new-one'],
        rootDir: root,
      })
    );
    expect(result.installed).toEqual(['new-one']);
    expect(result.status).toBe(0);
    expect(
      result.failed.map((f) => [f.name, f.problem.split('\n')[0]])
    ).toEqual([
      ['tdd', 'skill tdd is built in.'],
      ['pdf-tools', 'skill pdf-tools is already installed.'],
      ['Bad', expect.stringContaining('is not a valid name')],
    ]);
  });

  test('should not run the install when every name fails', async () => {
    workspace();
    const add = vi.fn(async () => 0);
    const result = await addUrlSkills({
      rootDir: root,
      source: 'a/b',
      names: ['web-browsing'],
      add,
    });
    expect(add).not.toHaveBeenCalled();
    expect(result.installed).toEqual([]);
  });

  test('should report a failed install', async () => {
    const result = await addUrlSkills({
      rootDir: root,
      source: 'a/b',
      names: ['x'],
      add: async () => 1,
      log: () => {},
    });
    expect(result).toEqual({ failed: [], installed: [], status: 1 });
  });

  test('should refuse a name taken by a real folder in .claude/skills', async () => {
    write('.claude/skills/x/SKILL.md', skillMd('x'));
    const result = await addUrlSkills({
      rootDir: root,
      source: 'a/b',
      names: ['x'],
      add: async () => 0,
    });
    expect(result.failed[0].problem).toMatch(
      /\.claude\/skills\/x already exists and is not a link/
    );
  });

  test('should accept a Claude link that already points at the skill', async () => {
    fs.mkdirSync(path.join(root, '.claude/skills'), { recursive: true });
    linkDir(
      path.join('..', '..', '.agents', 'skills', 'x'),
      path.join(root, '.claude/skills/x')
    );
    const add = vi.fn(async () => 0);
    await addUrlSkills({ rootDir: root, source: 'a/b', names: ['x'], add });
    expect(add).toHaveBeenCalled();
  });
});

describe('addDirSkill', () => {
  /** @param {Partial<Parameters<typeof addDirSkill>[0]>} options */
  const add = (options) =>
    addDirSkill({
      rootDir: root,
      sourceRoot: path.join(root, 'src'),
      label: '/src',
      name: 'my-skill',
      staging,
      ...options,
    });

  test('should copy the skill into .agents/skills and link it for Claude', async () => {
    write('src/skills/my-skill/SKILL.md', skillMd('my-skill'));
    write('src/skills/my-skill/ref.md', 'ref');
    expect(add({})).toBe('.agents/skills/my-skill');
    expect(
      fs.readFileSync(path.join(root, '.agents/skills/my-skill/ref.md'), 'utf8')
    ).toBe('ref');
    expect(
      fs.lstatSync(path.join(root, '.claude/skills/my-skill')).isSymbolicLink()
    ).toBe(true);
    expect(exists('src/skills/my-skill/SKILL.md')).toBe(true);
  });

  test('should list what the source has when the skill is not there', async () => {
    write('src/skills/other/SKILL.md', skillMd('other'));
    expect(() => add({})).toThrow(
      '/src has no skill "my-skill". Skills in it: other.'
    );
  });

  test('should refuse a SKILL.md whose name is not the folder', async () => {
    write('src/my-skill/SKILL.md', skillMd('something-else'));
    expect(() => add({})).toThrow(/SKILL\.md: name must be "my-skill"/);
    expect(exists('.agents/skills/my-skill')).toBe(false);
  });

  test.skipIf(!CAN_LINK_FILES)(
    'should refuse links and secret-looking files',
    async () => {
      write('src/my-skill/SKILL.md', skillMd('my-skill'));
      write('src/my-skill/.env', 'X=1');
      write('src/target.md', 'x');
      fs.symlinkSync(
        path.join(root, 'src/target.md'),
        path.join(root, 'src/my-skill/link.md')
      );
      expect(() => add({})).toThrow(
        /link\.md: is a link.*\.env: looks like a secret/
      );
    }
  );

  test('should refuse a skill that is already installed', async () => {
    workspace();
    write('src/pdf-tools/SKILL.md', skillMd('pdf-tools'));
    expect(() => add({ name: 'pdf-tools' })).toThrow(
      /already installed[\s\S]*Fix: kyoten plugin remove --skill pdf-tools/
    );
  });

  test('should move the skill back when linking fails', async () => {
    write('src/my-skill/SKILL.md', skillMd('my-skill'));
    const link = vi.fn(() => [
      {
        target: '.claude/skills',
        name: 'my-skill',
        status: /** @type {const} */ ('conflict'),
      },
    ]);
    expect(() => add({ link })).toThrow(
      /could not link it \(\.claude\/skills\/my-skill conflict\); nothing was added/
    );
    expect(exists('.agents/skills/my-skill')).toBe(false);
    expect(link).toHaveBeenCalledTimes(2);
  });
});

describe('removeSkill', () => {
  test('should trash an added skill and drop its lock entry', async () => {
    workspace();
    fs.mkdirSync(path.join(root, '.claude/skills'), { recursive: true });
    linkDir(
      path.join('..', '..', '.agents', 'skills', 'pdf-tools'),
      path.join(root, '.claude/skills/pdf-tools')
    );
    const result = removeSkill({
      rootDir: root,
      name: 'pdf-tools',
      now: NOW,
    });
    expect(result.lockEntry).toBe(true);
    expect(result.trashed).toMatch(
      /^tasks\/\.trash\/20261203-100000\/workspace\/\.agents\/skills\/pdf-tools$/
    );
    expect(exists('.agents/skills/pdf-tools')).toBe(false);
    expect(
      fs.lstatSync(path.join(root, '.claude/skills/pdf-tools'), {
        throwIfNoEntry: false,
      })
    ).toBeUndefined();
    expect(
      JSON.parse(
        fs.readFileSync(path.join(root, 'skills-lock.local.json'), 'utf8')
      ).skills
    ).toEqual({
      gone: { source: 'someone/gone' },
    });
  });

  test('should trash a local skill', async () => {
    workspace();
    const result = removeSkill({
      rootDir: root,
      name: 'my-notes',
      now: NOW,
    });
    expect(result).toEqual({
      trashed: expect.stringContaining('my-notes'),
      lockEntry: false,
    });
  });

  test('should drop the entry of a missing skill', async () => {
    workspace();
    const result = removeSkill({ rootDir: root, name: 'gone', now: NOW });
    expect(result).toEqual({ trashed: null, lockEntry: true });
  });

  test.each([['web-browsing'], ['tdd']])(
    'should refuse the built-in skill %s',
    async (name) => {
      workspace();
      expect(() => removeSkill({ rootDir: root, name, now: NOW })).toThrow(
        /is built in and cannot be removed/
      );
    }
  );

  test('should refuse a name with nothing installed', async () => {
    expect(() =>
      removeSkill({ rootDir: root, name: 'nope', now: NOW })
    ).toThrow('no skill named nope.\nFix: kyoten plugin list --skill');
  });

  test('should refuse a bad name', async () => {
    expect(() =>
      removeSkill({ rootDir: root, name: '../x', now: NOW })
    ).toThrow(/not a valid name/);
  });

  test('should refuse a folder holding an .envrc and change nothing', async () => {
    workspace();
    write('.agents/skills/my-notes/.envrc', 'export X=1');
    expect(() =>
      removeSkill({ rootDir: root, name: 'my-notes', now: NOW })
    ).toThrow(/holds \.envrc, which looks like a secret; nothing was removed/);
    expect(exists('.agents/skills/my-notes/SKILL.md')).toBe(true);
  });

  test('should refuse a folder the trash refuses (a .git)', async () => {
    workspace();
    write('.agents/skills/my-notes/.git/HEAD', 'ref');
    expect(() =>
      removeSkill({ rootDir: root, name: 'my-notes', now: NOW })
    ).toThrow(/git repository/);
    expect(exists('.agents/skills/my-notes/SKILL.md')).toBe(true);
  });

  // chmod cannot make a folder read-only on Windows, nor for root.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'should move the folder back when the lock cannot be written',
    async () => {
      workspace();
      fs.mkdirSync(path.join(root, 'tasks', '.trash'), { recursive: true });
      // The lock is written next to itself (a temp file, then a rename), so a
      // read-only workspace root fails the write after the folder has moved.
      fs.chmodSync(root, 0o555);
      try {
        expect(() =>
          removeSkill({ rootDir: root, name: 'pdf-tools', now: NOW })
        ).toThrow(/EACCES/);
      } finally {
        fs.chmodSync(root, 0o755);
      }
      expect(exists('.agents/skills/pdf-tools/SKILL.md')).toBe(true);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(root, 'skills-lock.local.json'), 'utf8')
        ).skills
      ).toHaveProperty('pdf-tools');
    }
  );
});
