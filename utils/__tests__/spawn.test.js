import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import {
  PNPM_INSTALL,
  crossSpawn,
  pnpmInstall,
  quoteCmdArg,
  resolveCommand,
  resolveLauncher,
  which,
} from '../spawn.js';

/**
 * A Windows-like file check: case-insensitive, like NTFS.
 *
 * @param {string[]} files
 */
const winFiles =
  (...files) =>
  (/** @type {string} */ f) =>
    files.some((x) => x.toLowerCase() === f.toLowerCase());

const WIN = {
  env: {
    Path: 'C:\\nvm4w\\nodejs',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ComSpec: 'C:\\Windows\\cmd.exe',
  },
  platform: /** @type {const} */ ('win32'),
};

describe('which', () => {
  test('should prefer a PATHEXT shim over an extensionless POSIX script on Windows', () => {
    // nvm4w / npm put both `pnpm` (a sh script) and `pnpm.cmd` in one folder.
    const isExecutable = winFiles(
      'C:\\nvm4w\\nodejs\\pnpm',
      'C:\\nvm4w\\nodejs\\pnpm.cmd'
    );
    expect(which('pnpm', { ...WIN, isExecutable })).toBe(
      'C:\\nvm4w\\nodejs\\pnpm.CMD'
    );
  });

  test('should still find an extensionless file on Windows when nothing else matches', () => {
    expect(
      which('tool', {
        ...WIN,
        isExecutable: (f) => f === 'C:\\nvm4w\\nodejs\\tool',
      })
    ).toBe('C:\\nvm4w\\nodejs\\tool');
  });
});

describe('quoteCmdArg', () => {
  test('should leave plain arguments and quote ones with spaces or cmd characters', () => {
    expect(quoteCmdArg('--version')).toBe('--version');
    expect(quoteCmdArg('C:\\Program Files (x86)\\x.cmd')).toBe(
      '"C:\\Program Files (x86)\\x.cmd"'
    );
    expect(quoteCmdArg('a&b')).toBe('"a&b"');
    expect(quoteCmdArg('')).toBe('""');
  });

  test('should quote cmd.exe batch delimiters (= and ,)', () => {
    expect(quoteCmdArg('--add-dir=C:\\repo')).toBe('"--add-dir=C:\\repo"');
    expect(quoteCmdArg('a,b')).toBe('"a,b"');
    expect(quoteCmdArg('memory,personalization')).toBe(
      '"memory,personalization"'
    );
  });

  test('should double trailing backslashes so they do not escape the closing quote', () => {
    expect(quoteCmdArg('C:\\x y\\')).toBe('"C:\\x y\\\\"');
    expect(quoteCmdArg('C:\\x y\\\\')).toBe('"C:\\x y\\\\\\\\"');
    // Unquoted, a trailing backslash is literal and stays as it is.
    expect(quoteCmdArg('C:\\x\\')).toBe('C:\\x\\');
  });

  test('should refuse characters cmd.exe expands even inside quotes', () => {
    for (const bad of ['a"b', '%PATH%', 'x!y', 'a\nb', 'a\rb']) {
      expect(() => quoteCmdArg(bad)).toThrow(/cannot be passed safely/);
    }
  });
});

describe('resolveLauncher', () => {
  test('keeps native executables separate from batch command lines', () => {
    const isExecutable = winFiles('C:\\nvm4w\\nodejs\\tool.exe');
    expect(resolveLauncher('tool', ['100%'], { ...WIN, isExecutable })).toEqual(
      {
        file: 'C:\\nvm4w\\nodejs\\tool.EXE',
      }
    );
    expect(
      resolveLauncher('tool.cmd', ['100%'], { platform: 'linux' })
    ).toEqual({
      file: 'tool.cmd',
    });
  });

  test('only returns checked shell arguments for a batch launcher', () => {
    const file = 'C:\\Agent Tools\\agent.bat';
    const deps = { ...WIN, isExecutable: winFiles(file) };
    expect(resolveLauncher(file, ['--settings', 'a b.json'], deps)).toEqual({
      shimArgs: [
        '/d',
        '/s',
        '/c',
        '""C:\\Agent Tools\\agent.bat" --settings "a b.json""',
      ],
    });
    expect(() => resolveLauncher(file, ['100%'], deps)).toThrow(/safely/);
    expect(() => resolveLauncher('bad%.cmd', [], deps)).toThrow(/safely/);
  });
});

describe('resolveCommand', () => {
  test('should change nothing off Windows', () => {
    expect(
      resolveCommand('pnpm', ['-v'], { platform: 'darwin', env: {} })
    ).toEqual({
      bin: 'pnpm',
      args: ['-v'],
      options: {},
    });
  });

  test('should run a .cmd shim through cmd.exe with verbatim, quoted arguments', () => {
    const isExecutable = winFiles('C:\\nvm4w\\nodejs\\pnpm.cmd');
    expect(
      resolveCommand('pnpm', ['--version'], { ...WIN, isExecutable })
    ).toEqual({
      bin: 'C:\\Windows\\cmd.exe',
      args: ['/d', '/s', '/c', '"C:\\nvm4w\\nodejs\\pnpm.CMD --version"'],
      options: { windowsVerbatimArguments: true },
    });
    // A recorded extensionless path (an old registry entry) finds its .cmd too.
    expect(
      resolveCommand('C:\\nvm4w\\nodejs\\pnpm', [], { ...WIN, isExecutable })
        .args
    ).toEqual(['/d', '/s', '/c', '"C:\\nvm4w\\nodejs\\pnpm.CMD"']);
  });

  test('should spawn an .exe directly and fall back to cmd.exe without ComSpec', () => {
    expect(
      resolveCommand('gh', ['auth'], {
        ...WIN,
        isExecutable: (f) => f === 'C:\\nvm4w\\nodejs\\gh.EXE',
      })
    ).toEqual({
      bin: 'C:\\nvm4w\\nodejs\\gh.EXE',
      args: ['auth'],
      options: {},
    });
    expect(
      resolveCommand('x', [], {
        platform: 'win32',
        env: { Path: 'C:\\b' },
        isExecutable: (f) => f === 'C:\\b\\x.BAT',
      }).bin
    ).toBe('cmd.exe');
  });

  test('should leave an unknown command for spawn to report', () => {
    expect(
      resolveCommand('nope', ['-v'], { ...WIN, isExecutable: () => false })
    ).toEqual({
      bin: 'nope',
      args: ['-v'],
      options: {},
    });
  });
});

describe('crossSpawn', () => {
  test('should pass the resolved command and merge the options', () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    const run = crossSpawn(spawn, {
      ...WIN,
      isExecutable: winFiles('C:\\nvm4w\\nodejs\\codex.cmd'),
    });
    expect(run('codex', ['exec', '-'], { cwd: 'C:\\w' })).toEqual({
      status: 0,
    });
    expect(spawn).toHaveBeenCalledWith(
      'C:\\Windows\\cmd.exe',
      ['/d', '/s', '/c', '"C:\\nvm4w\\nodejs\\codex.CMD exec -"'],
      { cwd: 'C:\\w', windowsVerbatimArguments: true }
    );
  });

  test('should run a real executable with the process defaults', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-'));
    try {
      const result = crossSpawn()(process.execPath, ['-e', 'console.log(42)'], {
        cwd: dir,
        encoding: 'utf-8',
      });
      expect(String(result.stdout).trim()).toBe('42');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.runIf(process.platform === 'win32')(
    'should run a real .cmd shim on Windows',
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn shim '));
      try {
        const shim = path.join(dir, 'hello.cmd');
        fs.writeFileSync(shim, '@echo off\r\necho hello %1\r\n');
        // Plain spawnSync cannot run it (EINVAL since CVE-2024-27980)…
        expect(spawnSync(shim, ['x']).error).toBeDefined();
        // …crossSpawn can, even from a folder with spaces.
        const result = crossSpawn()(shim, ['world'], { encoding: 'utf-8' });
        expect(String(result.stdout).trim()).toBe('hello world');

        // Batch delimiters (= and ,) stay part of %1 rather than splitting it.
        const argShim = path.join(dir, 'arg1.cmd');
        fs.writeFileSync(argShim, '@echo off\r\necho %~1\r\n');
        const eq = crossSpawn()(argShim, ['--add-dir=C:\\repo'], {
          encoding: 'utf-8',
        });
        expect(String(eq.stdout).trim()).toBe('--add-dir=C:\\repo');
        const comma = crossSpawn()(argShim, ['a,b'], { encoding: 'utf-8' });
        expect(String(comma.stdout).trim()).toBe('a,b');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('pnpmInstall', () => {
  test('should run pnpm install with the output shown', () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    expect(pnpmInstall('/w', spawn, { platform: 'darwin', env: {} })).toEqual({
      status: 0,
    });
    expect(spawn).toHaveBeenCalledWith('pnpm', PNPM_INSTALL, {
      cwd: '/w',
      stdio: 'inherit',
    });
  });

  test('should run the pnpm.cmd shim through cmd.exe on Windows', () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    pnpmInstall('C:\\w', spawn, {
      ...WIN,
      isExecutable: winFiles('C:\\nvm4w\\nodejs\\pnpm.cmd'),
    });
    expect(spawn).toHaveBeenCalledWith(
      'C:\\Windows\\cmd.exe',
      [
        '/d',
        '/s',
        '/c',
        '"C:\\nvm4w\\nodejs\\pnpm.CMD install --frozen-lockfile --prefer-offline"',
      ],
      { cwd: 'C:\\w', stdio: 'inherit', windowsVerbatimArguments: true }
    );
  });

  test('should default to the real spawnSync', () => {
    // A missing folder fails fast without running an install.
    const result = pnpmInstall(path.join(os.tmpdir(), 'no-such-dir-spawn'));
    expect(result.error ?? result.status).toBeTruthy();
  });
});
