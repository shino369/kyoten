/**
 * `kyoten update`: bring a home kyoten created up to this kyoten's snapshot.
 *
 * The new snapshot becomes a commit on `kyoten/upstream` (plumbing, with a
 * scratch index, so the user's index and files are untouched), then
 * `git merge kyoten/upstream` brings it into the user's branch: a
 * fast-forward when they changed nothing, a merge commit otherwise, and git
 * conflicts when both sides changed the same lines. Nothing is overwritten.
 */
import fs from 'fs';
import path from 'path';
import { crossSpawn } from '../spawn.js';
import {
  LEVEL_ROLES,
  claudeRoleEdit,
  parseRole,
  renderCodexRole,
} from '../harness/roles.js';
import { gitEnv } from './git-env.js';
import { readHomeInfo, writeHomeInfo } from './home.js';
import { runSetup } from './init.js';
import {
  UPSTREAM,
  checkNode,
  checkTool,
  commitTree,
  compareVersions,
  mergeEnv,
  updateBlocker,
  writeTree,
} from './repo.js';
import { capture, materialize } from './snapshot.js';

/**
 * @typedef {import('../spawn.js').Spawn} Spawn
 * @typedef {import('./snapshot.js').SnapshotSource} SnapshotSource
 */

/**
 * Commit `source` onto kyoten/upstream unless it holds that tree already.
 *
 * @param {{ home: string, source: SnapshotSource, run: Spawn, env: NodeJS.ProcessEnv }} input
 * @returns {boolean}  whether kyoten/upstream moved
 */
function advanceUpstream({ home, source, run, env }) {
  const ref = `refs/heads/${UPSTREAM}`;
  const clean = gitEnv(env);
  const found = run('git', ['-C', home, 'rev-parse', '--verify', '-q', ref], {
    encoding: 'utf-8',
    env: clean,
  });
  if (found.status !== 0) {
    throw new Error(
      `${home} has no ${UPSTREAM} branch, so kyoten cannot tell its snapshot from your changes.\nFix: restore the branch (git branch ${UPSTREAM} <the commit kyoten made>), then run kyoten update again`
    );
  }
  const parent = String(found.stdout).trim();
  const scratch = path.join(
    home,
    '.kyoten',
    'tmp',
    `update-${process.pid}-${Date.now()}`
  );
  try {
    const tree = path.join(scratch, 'tree');
    fs.mkdirSync(tree, { recursive: true });
    materialize(source, tree, { run });
    const next = writeTree({
      run,
      home,
      workTree: tree,
      index: path.join(scratch, 'index'),
      env,
    });
    const current = capture(
      run,
      'git',
      ['-C', home, 'rev-parse', `${parent}^{tree}`],
      { env: clean }
    ).trim();
    if (next === current) return false;
    const commit = commitTree({
      run,
      home,
      tree: next,
      version: source.version,
      parent,
      env,
    });
    capture(run, 'git', ['-C', home, 'update-ref', ref, commit, parent], {
      env: clean,
    });
    return true;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Present while a setup started by `kyoten update` has not finished. */
const SETUP_PENDING = path.join('.kyoten', 'setup-pending');

const LEVEL_FILE = path.join('.kyoten', 'harness', 'level');
const SYNC_FIX = 'kyoten run harness sync';

/** @param {string} home */
function readLevelFile(home) {
  try {
    return fs.readFileSync(path.join(home, LEVEL_FILE), 'utf-8').trim();
  } catch {
    return '';
  }
}

/**
 * What `pnpm harness level high` produces from HEAD for the files it
 * manages: the five roles' Claude and Codex files.
 *
 * @param {{ run: Spawn, home: string, env: NodeJS.ProcessEnv }} input
 * @returns {Map<string, string>}  path to content
 */
function highRendering({ run, home, env }) {
  const out = new Map();
  for (const name of LEVEL_ROLES) {
    const source = `.claude/agents/${name}.md`;
    const shown = run('git', ['-C', home, 'show', `HEAD:${source}`], {
      encoding: 'utf-8',
      env: gitEnv(env),
    });
    if (shown.status !== 0) continue;
    const content = String(shown.stdout);
    const role = parseRole(content, `${name}.md`);
    if (!role) continue;
    out.set(source, claudeRoleEdit(source, content, 'inherit').content);
    out.set(
      `.codex/agents/${name}.toml`,
      renderCodexRole({ ...role, model: 'inherit' }, source)
    );
  }
  return out;
}

/**
 * Whether every changed path is a level-managed file holding exactly what
 * level high renders from HEAD.
 *
 * @param {{ run: Spawn, home: string, env: NodeJS.ProcessEnv, paths: string[] }} input
 */
function onlyHighRendering({ run, home, env, paths }) {
  try {
    const expected = highRendering({ run, home, env });
    return paths.every((file) => {
      const want = expected.get(file);
      return (
        want !== undefined &&
        fs.readFileSync(path.join(home, file), 'utf-8') === want
      );
    });
  } catch {
    return false;
  }
}

/**
 * @param {{ home: string, source: SnapshotSource, log: (text: string) => void, setup?: boolean, run?: Spawn, env?: NodeJS.ProcessEnv, now?: () => Date }} input
 * @returns {{ changed: boolean }}
 */
export function updateHome({
  home,
  source,
  log,
  setup = true,
  run = crossSpawn(),
  env = process.env,
  now = () => new Date(),
}) {
  const info = readHomeInfo(home);
  if (!info) {
    throw new Error(
      `${home} was not created by kyoten init (a clone?), so kyoten does not update it.\nFix: update it with git pull`
    );
  }
  if (compareVersions(source.version, info.version) < 0) {
    throw new Error(
      `this kyoten (${source.version}) is older than the home (${info.version}); updating would take the home back.\nFix: npx kyoten@latest update`
    );
  }
  /** @type {string[]} */
  let aside = [];
  const high = readLevelFile(home) === 'high';
  const blocker = updateBlocker({
    run,
    home,
    env,
    tolerate: high
      ? (paths) => {
          if (!onlyHighRendering({ run, home, env, paths })) return false;
          aside = paths;
          return true;
        }
      : undefined,
  });
  if (blocker) throw new Error(blocker);
  checkNode();
  if (setup) checkTool({ run, bin: 'pnpm' });
  const args = { home, source, log, setup, run, env, now, info };
  if (aside.length === 0) return applyUpdate({ ...args, aside: false });
  // The saved level stays; only the generated files go back to HEAD, and the
  // sync below applies the level again whatever happens.
  const clean = gitEnv(env);
  const restored = run(
    'git',
    ['-C', home, 'checkout', 'HEAD', '--', ...aside],
    { encoding: 'utf-8', env: clean }
  );
  if (restored.error || restored.status !== 0) {
    throw new Error(
      `could not put the harness level files back to HEAD in ${home}.\nFix: ${SYNC_FIX}, then run kyoten update again`
    );
  }
  try {
    return applyUpdate({ ...args, aside: true });
  } finally {
    if (!fs.existsSync(path.join(home, '.git', 'MERGE_HEAD'))) {
      const synced = run(
        process.execPath,
        [path.join('utils', 'harness', 'cli.js'), 'sync'],
        { cwd: home, stdio: 'inherit', env }
      );
      if (synced.error || synced.status !== 0) {
        log(`could not apply harness level high again.\nFix: ${SYNC_FIX}`);
      }
    }
  }
}

/**
 * @param {{ home: string, source: SnapshotSource, log: (text: string) => void, setup: boolean, run: Spawn, env: NodeJS.ProcessEnv, now: () => Date, info: import('./home.js').HomeInfo, aside: boolean }} input
 * @returns {{ changed: boolean }}
 */
function applyUpdate({ home, source, log, setup, run, env, now, info, aside }) {
  const advanced = advanceUpstream({ home, source, run, env });
  const contained =
    run('git', ['-C', home, 'merge-base', '--is-ancestor', UPSTREAM, 'HEAD'], {
      encoding: 'utf-8',
      env: gitEnv(env),
    }).status === 0;
  if (!contained) {
    log(`merging kyoten ${source.version} (${UPSTREAM}) into your branch`);
    const merge = run('git', ['-C', home, 'merge', '--no-edit', UPSTREAM], {
      stdio: 'inherit',
      env: mergeEnv({ run, home, env }),
    });
    if (merge.error || merge.status !== 0) {
      throw new Error(
        `the merge of kyoten ${source.version} did not finish (see git's message above).\nFix: in ${home}, resolve the conflicts and git commit (or git merge --abort), then run kyoten update again${aside ? '.\nYour harness level high comes back when kyoten update finishes after the commit, or with kyoten run harness sync' : ''}`
      );
    }
  }
  // A failed setup leaves the marker, so a retry finishes it even though the
  // branch tips and the version already match.
  const pending = path.join(home, SETUP_PENDING);
  const changed =
    advanced ||
    !contained ||
    info.version !== source.version ||
    info.sourceCommit !== source.commit ||
    fs.existsSync(pending);
  if (!changed) {
    log(`${home} already has kyoten ${source.version}`);
    return { changed };
  }
  if (setup) {
    fs.mkdirSync(path.dirname(pending), { recursive: true });
    fs.writeFileSync(pending, `${source.version}\n`);
    runSetup({ home, log, run, env });
    fs.rmSync(pending, { force: true });
  }
  writeHomeInfo(home, {
    ...info,
    version: source.version,
    sourceCommit: source.commit,
    updatedAt: now().toISOString(),
  });
  log(`${home} is on kyoten ${source.version}`);
  return { changed };
}
