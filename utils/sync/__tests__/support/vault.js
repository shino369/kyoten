// Shared fixtures for the vault-*.test.js files. vitest.config.js excludes
// __tests__/support/, and Vitest loads this module once per test file, so the
// temp dir below is per file.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { memoryDir } from '../../../memory/store.js';

// Many git spawns per test. Windows runs them several times slower, so scale the
// budget the way vitest.config.js scales testTimeout there.
export const TIMEOUT = process.platform === 'win32' ? 120_000 : 30_000;

/** @type {string} */
let tmp;

/** Give each test a fresh temp dir; call once at the top of a test file. */
export function useVaultTmp() {
  beforeEach(() => {
    tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-sync-vault-'))
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

/** The current test's temp dir. */
export function tmpDir() {
  return tmp;
}

/** @param {string} [name] */
export function makeBareVault(name = 'vault.git') {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const res = spawnSync('git', ['init', '--bare', '-b', 'main', dir], {
    encoding: 'utf-8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`git init --bare failed: ${res.stderr}`);
  }
  return dir;
}

/** @param {string} name */
export function makeWorkspace(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(memoryDir(dir), { recursive: true });
  return dir;
}

/**
 * Push a commit from a scratch clone into a bare vault.
 *
 * @param {string} vault
 * @param {(dir: string) => void} mutate
 * @param {string} [message]
 */
export function mutateBareVault(vault, mutate, message = 'test: mutate vault') {
  const scratch = path.join(
    tmp,
    `scratch-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  );
  const runGit = (/** @type {string[]} */ args) => {
    const res = spawnSync('git', args, {
      encoding: 'utf-8',
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    }
  };
  runGit(['clone', '-q', vault, scratch]);
  mutate(scratch);
  runGit(['-C', scratch, 'add', '-A']);
  runGit([
    '-C',
    scratch,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@kyoten.local',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '--no-gpg-sign',
    '-m',
    message,
  ]);
  runGit(['-C', scratch, 'push', '-q', 'origin', 'HEAD']);
  fs.rmSync(scratch, { recursive: true, force: true });
}
