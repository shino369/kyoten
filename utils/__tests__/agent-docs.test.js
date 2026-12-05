/**
 * Keeps the always-loaded agent instructions honest: every section that code
 * or docs cite exists, every `pnpm <script>` they name is a real script, and
 * every repository path they name is tracked (or is git-ignored local state).
 * Text that restates the repo is only worth its context if it cannot drift.
 */
import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import path from 'path';
import { ROOT_DIR } from '../workspace-config.js';

const ROOT_DOCS = ['AGENTS.md', 'CLAUDE.md'];
const PNPM_BUILTINS = new Set([
  'add',
  'audit',
  'dlx',
  'exec',
  'install',
  'list',
  'outdated',
  'publish',
  'remove',
  'run',
  'update',
  'why',
]);
const TEXT_FILE = /\.(?:js|mjs|cjs|md|json|toml|ya?ml)$/;
const PLACEHOLDER = /[<>*…~$|{}\s]/;

/** @param {string[]} args */
function git(args, input = '') {
  return spawnSync('git', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    input,
    shell: false,
  });
}

const tracked = git(['ls-files', '-z']).stdout.split('\0').filter(Boolean);
const read = (/** @type {string} */ file) =>
  readFileSync(path.join(ROOT_DIR, file), 'utf8');
const agents = read('AGENTS.md');

/** Section numbers (`1`, `4.5`) and titles of AGENTS.md headings. */
const sections = [...agents.matchAll(/^#{2,3} (\d+(?:\.\d+)?)\.? (.+)$/gm)];
const sectionNumbers = new Set(sections.map((m) => m[1]));
const sectionTitles = sections.map((m) => m[2]);

/**
 * @param {string} text
 * @param {RegExp} pattern
 */
const captures = (text, pattern) =>
  [...text.matchAll(pattern)].map((m) => m[1]);

/** @param {string[]} paths */
function ignoredPaths(paths) {
  const result = git(
    ['check-ignore', '--no-index', '-z', '--stdin'],
    paths.join('\0')
  );
  return new Set(result.stdout.split('\0').filter(Boolean));
}

/** @param {string} candidate */
const isTracked = (candidate) => {
  const prefix = candidate.replace(/\/$/, '');
  return tracked.some(
    (file) => file === prefix || file.startsWith(`${prefix}/`)
  );
};

const TASK_SUBDIRS = new Set(['scripts/', 'docs/', 'tmp/', 'translated/']);

/** Backticked repository paths in a root doc (skips placeholders and slugs). */
function repoPaths(/** @type {string} */ text) {
  const rootEntries = new Set(tracked.map((file) => file.split('/')[0]));
  return [
    ...new Set(
      captures(text, /`([^`]+)`/g)
        .filter((token) => token.includes('/') && !PLACEHOLDER.test(token))
        .filter((token) => !/^(?:-|https?:|@|#|\/)/.test(token))
        .filter((token) => !TASK_SUBDIRS.has(token))
    ),
  ].filter((token) => {
    const first = token.split('/')[0];
    return (
      /\.[a-z0-9]+$/i.test(token) ||
      first.startsWith('.') ||
      rootEntries.has(first) ||
      ignoredPaths([first]).size > 0
    );
  });
}

describe('AGENTS.md section references', () => {
  test('should resolve every "AGENTS.md §N" cited in tracked files', () => {
    const cited = tracked
      .filter((file) => TEXT_FILE.test(file))
      .flatMap((file) =>
        captures(read(file), /AGENTS\.md §\s?(\d+(?:\.\d+)?)/g).map(
          (n) => `${file}: §${n}`
        )
      );
    const missing = cited.filter(
      (ref) => !sectionNumbers.has(ref.split('§')[1])
    );
    expect(cited.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  test('should resolve every "AGENTS.md → <title>" cited in tracked files', () => {
    const cited = tracked
      .filter((file) => TEXT_FILE.test(file))
      .flatMap((file) =>
        captures(read(file), /AGENTS\.md → ([A-Za-z][A-Za-z ]*[A-Za-z])/g).map(
          (title) => ({
            file,
            title,
          })
        )
      );
    const missing = cited.filter(
      ({ title }) => !sectionTitles.some((heading) => heading.includes(title))
    );
    expect(cited.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  test.each(ROOT_DOCS)('should resolve every bare §N inside %s', (doc) => {
    const missing = captures(read(doc), /§(\d+(?:\.\d+)?)/g).filter(
      (n) => !sectionNumbers.has(n)
    );
    expect(missing).toEqual([]);
  });
});

describe.each(ROOT_DOCS)('%s commands and paths', (doc) => {
  const text = read(doc);

  test('should name only existing package.json scripts after "pnpm"', () => {
    const scripts = Object.keys(JSON.parse(read('package.json')).scripts);
    const code = [
      ...captures(text, /```\w*\r?\n([\s\S]*?)```/g),
      ...captures(text.replace(/```[\s\S]*?```/g, ''), /`([^`]+)`/g),
    ].join('\n');
    const unknown = [
      ...new Set(captures(code, /\bpnpm ([a-z][\w:-]*)/g)),
    ].filter((name) => !PNPM_BUILTINS.has(name) && !scripts.includes(name));
    expect(unknown).toEqual([]);
  });

  test('should name only tracked or git-ignored repository paths', () => {
    const paths = repoPaths(text);
    const ignored = ignoredPaths(paths);
    const missing = paths.filter((p) => !isTracked(p) && !ignored.has(p));
    expect(missing).toEqual([]);
  });
});
