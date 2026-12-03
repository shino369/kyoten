import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  HARNESSES,
  STATE_FILE,
  checkName,
  emptyState,
  harnessesInUse,
  parseHarnessList,
  readState,
  resolveUnder,
  withStateLock,
  writeState,
} from '../state.js';
import { CAN_LINK_FILES, linkDir } from '../../__tests__/support/links.js';

/** @type {string} */
let root;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {unknown} value */
function writeRaw(value) {
  fs.mkdirSync(path.join(root, '.kyoten'), { recursive: true });
  fs.writeFileSync(
    path.join(root, STATE_FILE),
    typeof value === 'string' ? value : JSON.stringify(value)
  );
}

describe('readState', () => {
  test('should return an empty state when the file does not exist', () => {
    expect(readState(root)).toEqual(emptyState());
    expect(emptyState()).toEqual({
      schema: 1,
      agents: {},
      hooks: {},
      generated: {},
    });
  });

  test('should read back what writeState wrote', () => {
    /** @type {import('../state.js').PluginState} */
    const state = {
      ...emptyState(),
      harnesses: ['claude', 'codex'],
      agents: {
        'sql-reviewer': {
          source: {
            url: 'https://github.com/someone/agent-kit.git',
            commit: 'abc123',
            path: 'agents/sql-reviewer.md',
          },
        },
      },
      hooks: { 'no-prod-db': { source: { dir: '/src/hooks/no-prod-db' } } },
      generated: {
        '.claude/agents/plugin--sql-reviewer.md': {
          agent: 'sql-reviewer',
          sha256: 'f'.repeat(64),
        },
      },
    };
    writeState(root, state);
    expect(readState(root)).toEqual(state);
    expect(fs.readFileSync(path.join(root, STATE_FILE), 'utf8')).toMatch(/\n$/);
  });

  test('should leave harnesses out when every harness is in use', () => {
    writeState(root, { ...emptyState(), harnesses: undefined });
    const raw = JSON.parse(
      fs.readFileSync(path.join(root, STATE_FILE), 'utf8')
    );
    expect(raw).not.toHaveProperty('harnesses');
  });

  test('should name the files to move aside when the file is not JSON', () => {
    writeRaw('{ nope');
    expect(() => readState(root)).toThrow(
      /\.kyoten\/plugins\.json is not valid[\s\S]*Fix: move \.kyoten\/plugins\.json and every plugin--\* file in \.claude\/agents, \.codex\/agents, and \.agents\/agents aside/
    );
  });

  test.each([
    ['an array', []],
    ['another schema', { ...emptyState(), schema: 2 }],
    ['agents that are not an object', { ...emptyState(), agents: [] }],
    [
      'a bad agent name',
      { ...emptyState(), agents: { Bad: { source: { dir: '/x' } } } },
    ],
    [
      'an agent without a source',
      { ...emptyState(), agents: { ok: { source: null } } },
    ],
    [
      'a source with both url and dir',
      { ...emptyState(), hooks: { ok: { source: { url: 'u', dir: 'd' } } } },
    ],
    [
      'a source field that is not a string',
      { ...emptyState(), hooks: { ok: { source: { dir: 3 } } } },
    ],
    ['an unknown harness', { ...emptyState(), harnesses: ['claude', 'emacs'] }],
    [
      'a generated path outside the agent folders',
      {
        ...emptyState(),
        generated: { 'utils/x.js': { agent: 'a', sha256: 'f'.repeat(64) } },
      },
    ],
    [
      'a generated path that climbs out',
      {
        ...emptyState(),
        generated: {
          '.claude/agents/plugin--../../x.md': {
            agent: 'a',
            sha256: 'f'.repeat(64),
          },
        },
      },
    ],
    [
      'a generated entry without a hash',
      {
        ...emptyState(),
        generated: { '.claude/agents/plugin--a.md': { agent: 'a' } },
      },
    ],
  ])('should refuse %s', (_label, value) => {
    writeRaw(value);
    expect(() => readState(root)).toThrow(/Fix: move \.kyoten\/plugins\.json/);
  });
});

describe('harnessesInUse', () => {
  test('should default to every harness', () => {
    expect(harnessesInUse(emptyState())).toEqual(HARNESSES);
  });

  test('should return the stored list', () => {
    expect(harnessesInUse({ ...emptyState(), harnesses: ['codex'] })).toEqual([
      'codex',
    ]);
  });
});

describe('parseHarnessList', () => {
  test('should return null for all', () => {
    expect(parseHarnessList('all')).toBeNull();
  });

  test('should sort, dedupe, and accept spaces', () => {
    expect(parseHarnessList('agy, claude,claude')).toEqual(['claude', 'agy']);
  });

  test('should refuse an unknown harness', () => {
    expect(() => parseHarnessList('claude,emacs')).toThrow(
      /Unknown harness "emacs"[\s\S]*Fix: kyoten plugin harness claude,codex,dsh,agy/
    );
  });

  test.each([[''], [' , '], [undefined]])('should refuse %j', (value) => {
    expect(() => parseHarnessList(value)).toThrow(/Fix:/);
  });
});

describe('checkName', () => {
  test.each([['a'], ['sql-reviewer'], ['a1-b2'], ['x'.repeat(64)]])(
    'should accept %s',
    (name) => {
      expect(checkName(name)).toBeNull();
    }
  );

  test.each([
    [''],
    ['Bad'],
    ['a--b'],
    ['-a'],
    ['a-'],
    ['a_b'],
    ['..'],
    ['a/b'],
    ['x'.repeat(65)],
    [3],
  ])('should refuse %j', (name) => {
    expect(checkName(name)).toMatch(/lowercase words joined by single hyphens/);
  });
});

describe('resolveUnder', () => {
  test('should return the absolute path of a missing item under real folders', () => {
    fs.mkdirSync(path.join(root, 'plugins', 'agents'), { recursive: true });
    expect(resolveUnder(root, ['plugins', 'agents', 'x.md'])).toBe(
      path.join(root, 'plugins', 'agents', 'x.md')
    );
  });

  test('should accept folders that do not exist yet', () => {
    expect(resolveUnder(root, ['plugins', 'hooks', 'x'])).toBe(
      path.join(root, 'plugins', 'hooks', 'x')
    );
  });

  test('should refuse a symlinked folder on the way', () => {
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.mkdirSync(path.join(root, 'plugins'));
    linkDir(path.join(root, 'elsewhere'), path.join(root, 'plugins', 'hooks'));
    expect(() => resolveUnder(root, ['plugins', 'hooks', 'x'])).toThrow(
      /plugins\/hooks is a link[\s\S]*Fix:/
    );
  });

  test.skipIf(!CAN_LINK_FILES)('should refuse a symlinked item', () => {
    fs.mkdirSync(path.join(root, 'plugins', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, 'target.md'), 'x');
    fs.symlinkSync(
      path.join(root, 'target.md'),
      path.join(root, 'plugins', 'agents', 'x.md')
    );
    expect(() => resolveUnder(root, ['plugins', 'agents', 'x.md'])).toThrow(
      /plugins\/agents\/x\.md is a link/
    );
  });

  test('should refuse a file where a folder is expected', () => {
    fs.writeFileSync(path.join(root, 'plugins'), 'x');
    expect(() => resolveUnder(root, ['plugins', 'agents'])).toThrow(
      /plugins is not a folder/
    );
  });

  test.each([[['..', 'x']], [['plugins', '..', '..']], [['/etc']], [['a/b']]])(
    'should refuse the segment list %j',
    (parts) => {
      expect(() => resolveUnder(root, parts)).toThrow(/Unsafe path/);
    }
  );
});

describe('withStateLock', () => {
  test('should run the function under .kyoten/.lock and release it', () => {
    const seen = withStateLock(root, () =>
      fs.existsSync(path.join(root, '.kyoten', '.lock'))
    );
    expect(seen).toBe(true);
    expect(fs.existsSync(path.join(root, '.kyoten', '.lock'))).toBe(false);
  });

  test('should name kyoten plugin when the lock is held', () => {
    fs.mkdirSync(path.join(root, '.kyoten'));
    fs.writeFileSync(path.join(root, '.kyoten', '.lock'), '');
    expect(() => withStateLock(root, () => 1, { timeoutMs: 0 })).toThrow(
      /kyoten plugin is locked by another process/
    );
  });
});
