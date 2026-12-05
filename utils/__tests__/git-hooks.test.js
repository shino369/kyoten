import { spawnSync } from 'child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import { HOME_INFO } from '../kyoten/home.js';
import {
  HOME_MARKER,
  COMMIT_TYPES,
  filterByExtension,
  getCurrentBranch,
  getIgnoredFiles,
  getStagedFiles,
  isKyotenHome,
  main,
  resolveBin,
  runCommitMsg,
  runPreCommit,
  shellQuote,
  validateBranchCommit,
  validateCommitMessage,
} from '../git-hooks.js';

/** @type {string[]} */
let tempDirs = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))
  );
  tempDirs = [];
});

/**
 * @param {string} content
 * @returns {Promise<string>}
 */
async function writeMessage(content) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'git-hooks-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'COMMIT_EDITMSG');
  await writeFile(file, content);
  return file;
}

/**
 * Build a fake spawn. `staged` is the git diff output; `ignored` is what
 * `git check-ignore` reports; `statuses` maps the resolved bin basename
 * (prettier/eslint, see `fakeResolve`) to an exit status.
 *
 * `added` is what `git diff --diff-filter=ACR` lists (defaults to `staged`).
 *
 * @param {{ staged?: string[], added?: string[], ignored?: string[], gitStatus?: number | null, stdout?: string | null, statuses?: Record<string, number | null> }} [options]
 */
function makeSpawn({
  staged = [],
  added = staged,
  ignored = [],
  gitStatus = 0,
  stdout,
  statuses = {},
} = {}) {
  /** @type {Array<{ command: string, args: string[], options: any }>} */
  const calls = [];
  const spawn = (
    /** @type {string} */ command,
    /** @type {string[]} */ args,
    /** @type {any} */ options
  ) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'check-ignore') {
      return {
        status: ignored.length > 0 ? 0 : 1,
        stdout: ignored.map((file) => `${file}\0`).join(''),
      };
    }
    if (command === 'git') {
      const files = args.includes('--diff-filter=ACR') ? added : staged;
      return {
        status: gitStatus,
        stdout: stdout === undefined ? files.join('\0') + '\0' : stdout,
      };
    }
    return { status: statuses[path.basename(args[0])] ?? 0 };
  };
  return { calls, spawn };
}

/** Fake bin resolver: `/fake/bin/<pkg>`. */
const fakeResolve = (/** @type {string} */ pkgName) =>
  path.join('/fake/bin', pkgName);

const fakeNode = '/fake/node';

function makeLog() {
  /** @type {string[]} */
  const lines = [];
  return { lines, log: (/** @type {string} */ line) => lines.push(line) };
}

/**
 * Validate a message that must fail and return the typed failure.
 *
 * @param {string} message
 */
function fail(message) {
  const result = validateCommitMessage(message);
  if (result.ok) throw new Error(`Expected "${message}" to fail validation`);
  return result;
}

describe('validateCommitMessage', () => {
  test.each(COMMIT_TYPES)('accepts type %s', (type) => {
    expect(validateCommitMessage(`${type}: do the thing`)).toEqual({
      ok: true,
    });
  });

  test('accepts scope, breaking marker, body, and comments', () => {
    expect(
      validateCommitMessage(
        '# Please enter the commit message\n\nfeat(hooks)!: add context monitor  \n\nWhy it matters.\n'
      )
    ).toEqual({ ok: true });
  });

  test('accepts a description starting with a digit', () => {
    expect(validateCommitMessage('chore(deps): 2 bumps')).toEqual({
      ok: true,
    });
  });

  test.each([
    'Merge branch x',
    'Revert "feat: x"',
    'fixup! a',
    'squash! a',
    'amend! a',
  ])('skips validation for %s', (message) => {
    expect(validateCommitMessage(message)).toEqual({ ok: true });
  });

  test('rejects an empty message', () => {
    const result = fail('# only comments\n\n');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Commit message is empty.');
    expect(result.hint).toContain('fix(hooks): handle missing transcript');
  });

  test('rejects a non-conventional header', () => {
    const result = fail('Added feature.');
    expect(result.ok).toBe(false);
    expect(result.error).toBe(
      'Commit header "Added feature." is not in Conventional Commits format.'
    );
  });

  test('rejects an unknown type', () => {
    const result = fail('feature: add thing');
    expect(result.error).toContain('Unknown commit type "feature"');
  });

  test('rejects an invalid scope', () => {
    expect(fail('fix(Hooks): x').error).toContain('Invalid scope "Hooks"');
    expect(fail('fix(): x').error).toContain('Invalid scope ""');
  });

  test('rejects a header with no description', () => {
    expect(fail('fix: ').error).toBe(
      'Commit header "fix:" is not in Conventional Commits format.'
    );
  });

  test('rejects an uppercase description with a corrected example', () => {
    const scoped = fail('fix(hooks): Handle it');
    expect(scoped.error).toContain('lowercase');
    expect(scoped.hint).toBe('e.g. "fix(hooks): handle it"');
    expect(fail('fix: Handle it').hint).toBe('e.g. "fix: handle it"');
  });

  test('rejects a trailing period with a corrected example', () => {
    expect(fail('docs(docs): explain it.').hint).toBe(
      'e.g. "docs(docs): explain it"'
    );
    expect(fail('docs: explain it...').hint).toBe('e.g. "docs: explain it"');
  });

  test('rejects a description over 50 characters', () => {
    const result = fail(`feat: ${'a'.repeat(51)}`);
    expect(result.error).toBe('Description is 51 characters; the limit is 50.');
    expect(validateCommitMessage(`feat: ${'a'.repeat(50)}`).ok).toBe(true);
  });
});

describe('validateCommitMessage attribution', () => {
  test.each([
    ['feat: add x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n'],
    ['feat: add x\n\nco-authored-by: Someone <a@b.c>\n'],
    [
      'feat: add x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n',
    ],
    ['feat: add x\n\nGenerated by Codex\n'],
  ])('should reject the attribution line in %j', (message) => {
    expect(fail(message)).toEqual({
      ok: false,
      error:
        'Commit message has an attribution line; this workspace does not add them.',
      hint: 'Remove the Co-Authored-By / "Generated with …" line(s) and commit again.',
    });
  });

  test('should ignore attribution text in comments and below the scissors line', () => {
    const message = [
      'feat: add x',
      '',
      '# Co-Authored-By: template comment',
      '# ------------------------ >8 ------------------------',
      '+Co-Authored-By: in the diff',
      'Co-Authored-By: also in the diff',
    ].join('\n');
    expect(validateCommitMessage(message)).toEqual({ ok: true });
  });

  test('should accept a body that mentions generated files', () => {
    const message =
      'docs: regenerate cli docs\n\nGenerated with pnpm docs:cli.\n';
    expect(validateCommitMessage(message)).toEqual({ ok: true });
  });
});

describe('resolveBin', () => {
  test('resolves a string bin relative to the package directory', () => {
    const resolve = (/** @type {string} */ request) => {
      expect(request).toBe('prettier/package.json');
      return path.join('/nm', 'prettier', 'package.json');
    };
    const readJson = () => ({ bin: './bin/prettier.cjs' });
    expect(resolveBin('prettier', { resolve, readJson })).toBe(
      path.join('/nm', 'prettier', 'bin', 'prettier.cjs')
    );
  });

  test('resolves an object bin keyed by the package name', () => {
    const resolve = () => path.join('/nm', 'eslint', 'package.json');
    const readJson = () => ({ bin: { eslint: './bin/eslint.js' } });
    expect(resolveBin('eslint', { resolve, readJson })).toBe(
      path.join('/nm', 'eslint', 'bin', 'eslint.js')
    );
  });

  test.each([[{}], [{ bin: { other: './x.js' } }], [{ bin: '' }], [null]])(
    'throws when the manifest has no usable bin (%j)',
    (manifest) => {
      const resolve = () => '/nm/pkg/package.json';
      expect(() =>
        resolveBin('pkg', { resolve, readJson: () => manifest })
      ).toThrow('pkg has no "bin" entry in its package.json');
    }
  );

  test('resolves the real installed prettier and eslint by default', () => {
    expect(resolveBin('prettier')).toMatch(/prettier/);
    expect(resolveBin('eslint')).toMatch(/eslint/);
  });

  test('propagates resolution errors for missing packages', () => {
    expect(() => resolveBin('definitely-not-installed-pkg-xyz')).toThrow();
  });
});

describe('getStagedFiles', () => {
  test('parses NUL-separated output without a shell', () => {
    const { calls, spawn } = makeSpawn({ staged: ['a.js', 'dir/b c.md'] });
    expect(getStagedFiles(spawn)).toEqual(['a.js', 'dir/b c.md']);
    expect(calls[0].args).toEqual([
      'diff',
      '--cached',
      '--name-only',
      '--diff-filter=ACMR',
      '-z',
    ]);
    expect(calls[0].options.shell).toBe(false);
  });

  test('treats missing stdout as no files', () => {
    const { spawn } = makeSpawn({ stdout: null });
    expect(getStagedFiles(spawn)).toEqual([]);
  });

  test('throws when git fails', () => {
    const { spawn } = makeSpawn({ gitStatus: 128 });
    expect(() => getStagedFiles(spawn)).toThrow('Could not list staged files');
  });
});

describe('getStagedFiles filter', () => {
  test('should pass the requested diff filter to git', () => {
    const { calls, spawn } = makeSpawn({ staged: ['a.md'] });
    getStagedFiles(spawn, 'ACR');
    expect(calls[0].args).toContain('--diff-filter=ACR');
  });
});

describe('filterByExtension', () => {
  test('matches extensions case-insensitively', () => {
    expect(
      filterByExtension(['A.JS', 'b.png', 'c.md'], ['.js', '.md'])
    ).toEqual(['A.JS', 'c.md']);
  });
});

describe('runPreCommit', () => {
  const deps = { execPath: fakeNode, resolveBinPath: fakeResolve };

  test('exits quietly when no formattable files are staged', () => {
    const { calls, spawn } = makeSpawn({ staged: ['image.png'] });
    const { lines, log } = makeLog();
    expect(runPreCommit({ spawn, log, ...deps })).toBe(0);
    expect(calls).toHaveLength(3);
    expect(lines).toEqual([]);
  });

  test('runs prettier and eslint through node with argument arrays', () => {
    const { calls, spawn } = makeSpawn({
      staged: ['a.js', 'README.md', 'x.png'],
    });
    const { lines, log } = makeLog();
    expect(runPreCommit({ spawn, log, ...deps })).toBe(0);
    expect(calls[3]).toEqual({
      command: fakeNode,
      args: [
        fakeResolve('prettier'),
        '--check',
        '--ignore-unknown',
        '--',
        'a.js',
        'README.md',
      ],
      options: { stdio: 'inherit', shell: false },
    });
    expect(calls[4]).toEqual({
      command: fakeNode,
      args: [fakeResolve('eslint'), '--no-warn-ignored', '--', 'a.js'],
      options: { stdio: 'inherit', shell: false },
    });
    expect(lines).toEqual([]);
  });

  test('skips eslint (and its resolution) when no lintable files are staged', () => {
    const { calls, spawn } = makeSpawn({ staged: ['README.md'] });
    /** @type {string[]} */
    const resolved = [];
    const resolveBinPath = (/** @type {string} */ pkgName) => {
      resolved.push(pkgName);
      return fakeResolve(pkgName);
    };
    expect(
      runPreCommit({ spawn, log: () => {}, execPath: fakeNode, resolveBinPath })
    ).toBe(0);
    expect(calls).toHaveLength(4);
    expect(resolved).toEqual(['prettier']);
  });

  test('tells the user to install dependencies when a tool is missing', () => {
    const { calls, spawn } = makeSpawn({ staged: ['a.js'] });
    const { lines, log } = makeLog();
    const resolveBinPath = (/** @type {string} */ pkgName) => {
      if (pkgName === 'eslint') throw new Error('Cannot find module');
      return fakeResolve(pkgName);
    };
    expect(
      runPreCommit({ spawn, log, execPath: fakeNode, resolveBinPath })
    ).toBe(1);
    expect(lines).toEqual(['✗ Could not find eslint. Fix: pnpm install']);
    expect(calls).toHaveLength(3);
  });

  test('reports the prettier fix command', () => {
    const { spawn } = makeSpawn({
      staged: ['a b.md'],
      statuses: { prettier: 1 },
    });
    const { lines, log } = makeLog();
    expect(runPreCommit({ spawn, log, ...deps })).toBe(1);
    expect(lines).toContain(
      "Fix: pnpm exec prettier --write -- 'a b.md' && git add -- 'a b.md'"
    );
    expect(lines.at(-1)).toContain('git commit --no-verify');
  });

  test('reports the eslint fix command', () => {
    const { spawn } = makeSpawn({
      staged: ['a.ts'],
      statuses: { eslint: 1 },
    });
    const { lines, log } = makeLog();
    expect(runPreCommit({ spawn, log, ...deps })).toBe(1);
    expect(lines).toContain('✗ ESLint: staged files have lint errors.');
    expect(lines).toContain(
      "Fix: pnpm exec eslint --fix -- 'a.ts', fix the rest by hand, then git add -- 'a.ts'"
    );
  });

  test('defaults to process.execPath and the real bin resolver', () => {
    const { calls, spawn } = makeSpawn({ staged: ['a.js'] });
    expect(runPreCommit({ spawn, log: () => {} })).toBe(0);
    expect(calls[3].command).toBe(process.execPath);
    expect(calls[3].args[0]).toBe(resolveBin('prettier'));
    expect(calls[4].args[0]).toBe(resolveBin('eslint'));
  });

  test('uses the default logger', () => {
    const { spawn } = makeSpawn();
    expect(runPreCommit({ spawn })).toBe(0);
  });

  test('should refuse force-added git-ignored files before formatting', () => {
    const { calls, spawn } = makeSpawn({
      staged: ['tasks/x-261205/plan.md', 'a.js', 'memory/notes.json'],
      ignored: ['tasks/x-261205/plan.md', 'memory/notes.json'],
    });
    const { lines, log } = makeLog();
    expect(runPreCommit({ spawn, log, ...deps })).toBe(1);
    expect(calls).toHaveLength(3);
    expect(lines).toEqual([
      '✗ Staged files are git-ignored machine-local state and must not be committed: "tasks/x-261205/plan.md" "memory/notes.json"',
      "Fix: git restore --staged -- 'tasks/x-261205/plan.md' 'memory/notes.json'",
      'Humans only, in an emergency: git commit --no-verify skips these checks.',
    ]);
  });

  test('should refuse an ignored file even when nothing is formattable', () => {
    const { spawn } = makeSpawn({
      staged: ['logs/20261205/logging.jsonl.png'],
      ignored: ['logs/20261205/logging.jsonl.png'],
    });
    expect(runPreCommit({ spawn, log: () => {}, ...deps })).toBe(1);
  });

  test('should not refuse an edited tracked file that a global exclude ignores', () => {
    const { spawn } = makeSpawn({
      staged: ['CLAUDE.md'],
      added: [],
      ignored: ['CLAUDE.md'],
    });
    expect(runPreCommit({ spawn, log: () => {}, ...deps })).toBe(0);
  });

  test('should keep command substitution in a file name out of the Fix line', () => {
    const name = 'tasks/x/$(touch pwned).md';
    const { spawn } = makeSpawn({ staged: [name], ignored: [name] });
    const { lines, log } = makeLog();
    runPreCommit({ spawn, log, ...deps });
    expect(lines[1]).toBe(
      "Fix: git restore --staged -- 'tasks/x/$(touch pwned).md'"
    );
  });
});

describe('shellQuote', () => {
  test('should single-quote a name so the shell expands nothing', () => {
    expect(shellQuote('a $(b) `c` d.md')).toBe("'a $(b) `c` d.md'");
  });

  test('should escape a single quote inside the name', () => {
    expect(shellQuote("it's.md")).toBe("'it'\\''s.md'");
  });
});

describe('getIgnoredFiles', () => {
  test('should ask git check-ignore without the index, NUL-separated, without a shell', () => {
    const { calls, spawn } = makeSpawn({ ignored: ['tasks/a.md'] });
    expect(getIgnoredFiles(['tasks/a.md', 'b.md'], spawn)).toEqual([
      'tasks/a.md',
    ]);
    expect(calls[0]).toEqual({
      command: 'git',
      args: ['check-ignore', '--no-index', '-z', '--stdin'],
      options: { encoding: 'utf8', shell: false, input: 'tasks/a.md\0b.md' },
    });
  });

  test('should return no files when git reports none ignored', () => {
    const { spawn } = makeSpawn();
    expect(getIgnoredFiles(['a.md'], spawn)).toEqual([]);
  });

  test('should not run git for an empty list', () => {
    const { calls, spawn } = makeSpawn();
    expect(getIgnoredFiles([], spawn)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test('should throw when git check-ignore fails', () => {
    const spawn = () => ({ status: 128, stdout: '' });
    expect(() => getIgnoredFiles(['a.md'], spawn)).toThrow(
      'Could not check ignored files (git check-ignore failed).'
    );
  });

  test('should treat missing stdout as no files', () => {
    const spawn = () => ({ status: 0, stdout: null });
    expect(getIgnoredFiles(['a.md'], spawn)).toEqual([]);
  });
});

describe('getCurrentBranch', () => {
  test('should read the branch with git symbolic-ref without a shell', () => {
    /** @type {any[]} */
    const calls = [];
    const spawn = (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {any} */ options
    ) => {
      calls.push({ command, args, options });
      return { status: 0, stdout: 'main\n' };
    };
    expect(getCurrentBranch(spawn)).toBe('main');
    expect(calls[0]).toEqual({
      command: 'git',
      args: ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      options: { encoding: 'utf8', shell: false },
    });
  });

  test('should return null on a detached HEAD', () => {
    expect(getCurrentBranch(() => ({ status: 1, stdout: '' }))).toBeNull();
  });

  test('should return null when git prints nothing', () => {
    expect(getCurrentBranch(() => ({ status: 0, stdout: null }))).toBeNull();
  });
});

describe('validateBranchCommit', () => {
  test('should allow a docs commit on main', () => {
    expect(validateBranchCommit('docs: fix a typo', 'main')).toEqual({
      ok: true,
    });
  });

  test('should refuse a non-docs commit on main with the branch fix', () => {
    expect(validateBranchCommit('feat(hooks): add a check', 'main')).toEqual({
      ok: false,
      error:
        'Only docs commits may go straight to main; this is a "feat" commit.',
      hint: 'Fix: git switch -c feat/<brief-description>, then commit again (staged changes move with you).',
    });
  });

  test.each([['feat/x'], [null]])(
    'should allow any type on branch %s',
    (branch) => {
      expect(validateBranchCommit('feat: add a check', branch)).toEqual({
        ok: true,
      });
    }
  );

  test.each([["Merge branch 'x'"], ['Revert "feat: x"'], ['fixup! feat: x']])(
    'should allow git-generated message %s on main',
    (message) => {
      expect(validateBranchCommit(message, 'main')).toEqual({ ok: true });
    }
  );

  test('should not emit an undefined type when called directly with a non-conventional header', () => {
    expect(validateBranchCommit('not conventional', 'main')).toEqual({
      ok: true,
    });
  });
});

describe('runCommitMsg', () => {
  test('accepts a valid message file', async () => {
    const file = await writeMessage('fix(hooks): handle missing transcript\n');
    expect(runCommitMsg(file, { log: () => {}, branch: () => 'fix/x' })).toBe(
      0
    );
  });

  test('prints the error, hint, and escape hatch for an invalid message', async () => {
    const file = await writeMessage('Added feature.\n');
    const { lines, log } = makeLog();
    expect(runCommitMsg(file, { log })).toBe(1);
    expect(lines).toEqual([
      '✗ Commit header "Added feature." is not in Conventional Commits format.',
      'Expected "<type>(<scope>): <description>", e.g. "fix(hooks): handle missing transcript"',
      'Rules: AGENTS.md → Git conventions.',
      'Humans only, in an emergency: git commit --no-verify skips these checks.',
    ]);
  });

  test('prints the corrected example as the hint', () => {
    const { lines, log } = makeLog();
    const readFile = () => 'fix: Bad';
    expect(runCommitMsg('msg', { readFile, log })).toBe(1);
    expect(lines[1]).toBe('e.g. "fix: bad"');
  });

  test('requires a message path', () => {
    const { lines, log } = makeLog();
    expect(runCommitMsg(undefined, { log })).toBe(2);
    expect(lines[0]).toContain('Usage');
  });

  test('uses the default logger and the real branch for a docs commit', async () => {
    const file = await writeMessage('docs: ok');
    expect(runCommitMsg(file)).toBe(0);
  });

  test('should refuse a non-docs commit on main with the rules pointer', () => {
    const { lines, log } = makeLog();
    const readFile = () => 'fix: bad thing';
    expect(runCommitMsg('msg', { readFile, log, branch: () => 'main' })).toBe(
      1
    );
    expect(lines).toEqual([
      '✗ Only docs commits may go straight to main; this is a "fix" commit.',
      'Fix: git switch -c fix/<brief-description>, then commit again (staged changes move with you).',
      'Rules: AGENTS.md → Git conventions.',
      'Humans only, in an emergency: git commit --no-verify skips these checks.',
    ]);
  });

  test('should allow any commit on main in a kyoten home', () => {
    const readFile = () => 'feat: add my helper';
    const options = {
      readFile,
      log: () => {},
      branch: () => 'main',
      home: () => true,
    };
    expect(runCommitMsg('msg', options)).toBe(0);
  });
});

describe('isKyotenHome', () => {
  test('should use the same marker file that kyoten writes into a home', () => {
    expect(HOME_MARKER).toBe(HOME_INFO);
  });

  test('should look for the marker under the given root', () => {
    /** @type {string[]} */
    const seen = [];
    const exists = (/** @type {string} */ file) => (seen.push(file), true);
    expect(isKyotenHome('/repo', exists)).toBe(true);
    expect(seen).toEqual([path.join('/repo', HOME_INFO)]);
  });

  test('should be false for this repository, which is not a home', () => {
    expect(isKyotenHome()).toBe(false);
  });
});

describe('commit-msg hook in a real repository', () => {
  const hooksScript = path.resolve(import.meta.dirname, '..', 'git-hooks.js');

  /** @param {boolean} home */
  async function makeRepo(home) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'git-hooks-repo-'));
    tempDirs.push(dir);
    const git = (/** @type {string[]} */ args) =>
      spawnSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        {
          cwd: dir,
          encoding: 'utf8',
        }
      );
    git(['init', '-q', '-b', 'main']);
    await mkdir(path.join(dir, '.hooks'));
    const posix = (/** @type {string} */ p) => p.replace(/\\/g, '/');
    await writeFile(
      path.join(dir, '.hooks', 'commit-msg'),
      `#!/bin/sh\nexec "${posix(process.execPath)}" "${posix(hooksScript)}" commit-msg "$1"\n`,
      { mode: 0o755 }
    );
    git(['config', 'core.hooksPath', '.hooks']);
    if (home) {
      await mkdir(path.join(dir, '.kyoten'));
      await writeFile(path.join(dir, HOME_INFO), '{}');
    }
    return git;
  }

  test('should refuse a feat commit on main outside a kyoten home', async () => {
    const git = await makeRepo(false);
    const result = git([
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'feat: add my helper',
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'Only docs commits may go straight to main'
    );
  });

  test('should accept a feat commit on main in a kyoten home', async () => {
    const git = await makeRepo(true);
    const result = git([
      'commit',
      '--allow-empty',
      '-q',
      '-m',
      'feat: add my helper',
    ]);
    expect(result.status).toBe(0);
  });
});

describe('main', () => {
  test('dispatches pre-commit with the injected node and resolver', () => {
    const { calls, spawn } = makeSpawn({ staged: ['a.md'] });
    expect(
      main({
        argv: ['pre-commit'],
        spawn,
        log: () => {},
        execPath: fakeNode,
        resolveBinPath: fakeResolve,
      })
    ).toBe(0);
    expect(calls[3].command).toBe(fakeNode);
    expect(calls[3].args[0]).toBe(fakeResolve('prettier'));
  });

  test('dispatches commit-msg', () => {
    const readFile = () => 'Added feature.';
    expect(main({ argv: ['commit-msg', 'f'], readFile, log: () => {} })).toBe(
      1
    );
  });

  test('prints usage for unknown commands', () => {
    const { lines, log } = makeLog();
    expect(main({ argv: ['nope'], log })).toBe(2);
    expect(lines[0]).toContain('Usage');
  });

  test('defaults argv and log', () => {
    const original = process.argv;
    process.argv = ['node', 'git-hooks.js'];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(main()).toBe(2);
    } finally {
      process.argv = original;
      errorSpy.mockRestore();
    }
  });
});
