import { spawnSync } from 'child_process';
import path from 'path';
import { describe, expect, test, vi } from 'vitest';

import { REPLACEMENTS, printLegacyNotice } from '../legacy.js';
import { ROOT_DIR } from '../install.js';

describe('printLegacyNotice', () => {
  test.each(Object.entries(REPLACEMENTS))(
    'names the kyoten plugin command for skills:%s',
    (script, replacement) => {
      const write = vi.fn();
      printLegacyNotice(script, write);
      expect(write).toHaveBeenCalledOnce();
      expect(write).toHaveBeenCalledWith(
        `Note: pnpm skills:${script} goes away in a later release. Use: ${replacement}\n`
      );
    }
  );

  test('refuses an unknown script', () => {
    expect(() => printLegacyNotice('nope', vi.fn())).toThrow(
      'Unknown skills script: nope'
    );
  });

  test('writes to stderr by default', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      printLegacyNotice('link');
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining('Use: kyoten plugin sync')
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('moved skills scripts', () => {
  test('resolve the workspace root from utils/plugins/skills', () => {
    expect(path.join(ROOT_DIR, 'utils', 'plugins', 'skills')).toBe(
      path.resolve(import.meta.dirname, '..')
    );
  });

  test('print the notice on stderr and keep stdout for the output', () => {
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT_DIR, 'utils/plugins/skills/link.js'), '--help'],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(0);
    expect(result.stdout.startsWith('Usage:')).toBe(true);
    expect(result.stderr).toBe(
      'Note: pnpm skills:link goes away in a later release. Use: kyoten plugin sync\n'
    );
  });
});
