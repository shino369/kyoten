import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addNote, memoryDir } from '../../memory/store.js';
import { HELP, runCli } from '../cli.js';
import { SyncError, syncDir } from '../vault.js';

/** @type {string} */
let tmp;

beforeEach(() => {
  tmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'kyoten-sync-cli-'))
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeBareVault() {
  const dir = path.join(tmp, 'vault.git');
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '--bare', '-b', 'main', dir], {
    encoding: 'utf-8',
    windowsHide: true,
  });
  return dir;
}

/** @param {string} root @param {string[]} argv @param {Partial<import('../cli.js').CliDeps>} [extra] */
function cli(root, argv, extra = {}) {
  /** @type {string[]} */
  const lines = [];
  const code = runCli(argv, {
    rootDir: root,
    cwd: root,
    out: (line) => lines.push(line),
    ...extra,
  });
  return { code, lines, text: lines.join('\n') };
}

// Many git spawns per test. Windows runs them several times slower, so scale the
// budget the way vitest.config.js scales testTimeout there.
const TIMEOUT = process.platform === 'win32' ? 120_000 : 30_000;

describe('sync cli', { timeout: TIMEOUT }, () => {
  test('prints Usage help with no args, help, or --help and documents --repo-allowlist and repos commands', () => {
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(memoryDir(ws), { recursive: true });

    for (const args of [[], ['help'], ['--help'], ['-h']]) {
      const res = cli(ws, args);
      expect(res.code).toBe(0);
      expect(res.text).toBe(HELP);
      expect(res.text.startsWith('Usage:')).toBe(true);
      expect(res.text).toContain('--repo-allowlist');
      expect(res.text).toContain('repos list');
      expect(res.text).toContain('repos add');
      expect(res.text).toContain('repos rm');
      expect(res.text).not.toContain('--zone');
      expect(res.text).not.toContain('--compartments');
      expect(res.text).not.toContain('root rotate');
    }
  });

  test('runs init, status, repos, mode, root backup, device, push, and pull commands', () => {
    const vault = makeBareVault();
    const home = path.join(tmp, 'home');
    const peer = path.join(tmp, 'peer');
    fs.mkdirSync(memoryDir(home), { recursive: true });
    fs.mkdirSync(memoryDir(peer), { recursive: true });

    expect(cli(home, ['status']).text).toContain('Sync is not initialized');

    const initHomeRes = cli(home, [
      'init',
      '--vault',
      vault,
      '--name',
      'home',
      '--mode',
      'full',
      '--bootstrap',
      '--repo-allowlist',
      'kyoten',
    ]);
    expect(initHomeRes.code).toBe(0);
    expect(initHomeRes.text).toContain('Initialized sync device');
    expect(initHomeRes.text).toContain('Root key:');

    const rootShow = JSON.parse(cli(home, ['root', 'show', '--json']).text);
    expect(rootShow.holdsRootKey).toBe(true);
    expect(cli(home, ['root', 'show']).text).toContain(
      rootShow.rootFingerprint
    );

    const statusJson = cli(home, ['status', '--json']);
    expect(JSON.parse(statusJson.text).config.name).toBe('home');
    expect(cli(home, ['status']).text).toContain('Repo allowlist: kyoten');

    // Manage repo allowlist via `pnpm sync repos list|add|rm`
    expect(cli(home, ['repos', 'list']).text).toBe('kyoten');
    expect(cli(home, ['repos', 'add', 'alpha#deadbeef1234']).text).toContain(
      'Added "alpha#deadbeef1234"'
    );
    expect(cli(home, ['repos', 'add', 'kyoten']).text).toContain(
      'already in sync repo allowlist'
    );
    expect(JSON.parse(cli(home, ['repos', 'list', '--json']).text)).toEqual([
      'kyoten',
      'alpha#deadbeef1234',
    ]);
    expect(cli(home, ['repos', 'rm', 'alpha#deadbeef1234']).text).toContain(
      'Removed "alpha#deadbeef1234"'
    );
    expect(cli(home, ['repos', 'rm', 'missing']).text).toContain(
      'was not in sync repo allowlist'
    );
    expect(cli(home, ['repos', 'rm', 'kyoten']).text).toContain(
      'Removed "kyoten"'
    );
    expect(cli(home, ['repos', 'list']).text).toContain(
      'Repo allowlist is empty'
    );

    const initPeerRes = cli(peer, [
      'init',
      '--vault',
      vault,
      '--name',
      'peer',
      '--mode',
      'receive',
      '--root-fingerprint',
      rootShow.rootFingerprint,
      '--json',
    ]);
    const peerData = JSON.parse(initPeerRes.text);
    const peerId = peerData.config.deviceId;

    const addRes = cli(home, [
      'device',
      'add',
      '--pubkey',
      path.join(syncDir(peer), 'device-pub.json'),
    ]);
    expect(addRes.text).toContain(`Enrolled device ${peerId}`);
    expect(cli(home, ['device', 'list']).text).toContain(peerId);

    // Export root key backup via env and import on peer via stdin
    const backupFile = path.join(tmp, 'root-backup.json');
    const exportRes = cli(
      home,
      [
        'root',
        'export',
        '--out',
        backupFile,
        '--passphrase-env',
        'MY_SYNC_PASS',
      ],
      { env: { MY_SYNC_PASS: 'recovery-pass-123' } }
    );
    expect(exportRes.text).toContain('Exported encrypted root key backup');
    const importRes = cli(
      peer,
      ['root', 'import', '--in', backupFile, '--passphrase-stdin'],
      { stdin: 'recovery-pass-123\n' }
    );
    expect(importRes.text).toContain('Imported root signing key');
    // --passphrase CLI flag must be rejected to keep secrets out of shell history / ps
    expect(() =>
      cli(home, [
        'root',
        'export',
        '--out',
        backupFile,
        '--passphrase',
        'recovery-pass-123',
      ])
    ).toThrow(/Unknown option/);
    expect(() => cli(home, ['root', 'rotate'])).toThrow(
      /Unknown root subcommand/
    );
    expect(cli(peer, ['status']).text).toContain('Root fingerprint:');

    expect(cli(home, ['push']).text).toBe('Nothing new to push.');
    addNote(memoryDir(home), {
      scope: 'user',
      type: 'fact',
      text: 'Shared fact via sync CLI.',
    });
    expect(cli(home, ['push', '--dry-run']).text).toContain(
      '[dry-run] Would push'
    );
    // First push shows dry-run preview and asks once: declining cancels without pushing
    const declined = cli(home, ['push'], { stdin: 'n\n' });
    expect(declined.code).toBe(1);
    expect(declined.text).toContain('[dry-run] Would push');
    expect(declined.text).toContain('First push cancelled.');
    expect(cli(peer, ['pull']).text).toContain('Applied 0 op(s)');

    // Confirming first push succeeds and marks confirmed so subsequent pushes do not prompt
    const firstPush = cli(home, ['push'], { stdin: 'y\n' });
    expect(firstPush.code).toBe(0);
    expect(firstPush.text).toContain('[dry-run] Would push');
    expect(firstPush.text).toContain('Pushed seq=1');

    // Second push does not prompt even with empty stdin
    addNote(memoryDir(home), {
      scope: 'user',
      type: 'fact',
      text: 'Second shared fact without prompt.',
    });
    const secondPush = cli(home, ['push'], { stdin: '' });
    expect(secondPush.code).toBe(0);
    expect(secondPush.text).toContain('Pushed seq=2');

    const pullRes = cli(peer, ['pull']);
    expect(pullRes.text).toContain('Applied 2 op(s)');

    expect(cli(home, ['mode', 'receive']).text).toBe(
      'Sync mode set to receive.'
    );
    expect(cli(home, ['device', 'revoke', peerId]).text).toContain(
      `Revoked device ${peerId}`
    );

    // Re-init on owner preserves identity/root key; --new-device requires --force
    const reinitJson = JSON.parse(
      cli(home, ['init', '--vault', vault, '--json']).text
    );
    expect(reinitJson.isOwner).toBe(true);
    expect(() => cli(home, ['init', '--vault', vault, '--new-device'])).toThrow(
      /already initialized.*--force/i
    );
    const forcedJson = JSON.parse(
      cli(home, [
        'init',
        '--vault',
        vault,
        '--new-device',
        '--force',
        '--trust-vault-root',
        '--json',
      ]).text
    );
    expect(forcedJson.config.deviceId).not.toBe(reinitJson.config.deviceId);
  }, 40_000);

  test('throws clear SyncError messages on invalid options or commands', () => {
    const ws = path.join(tmp, 'err-ws');
    fs.mkdirSync(memoryDir(ws), { recursive: true });

    expect(() => cli(ws, ['unknown'])).toThrow(SyncError);
    expect(() => cli(ws, ['status', '--bogus'])).toThrow(/Unknown option/);
    expect(() => cli(ws, ['init', '--vault'])).toThrow(/needs a value/);
    expect(() => cli(ws, ['init', '--zone', 'work'])).toThrow(/Unknown option/);
    expect(() => cli(ws, ['init', '--compartments', 'personal'])).toThrow(
      /Unknown option/
    );
    expect(() => cli(ws, ['mode'])).toThrow(/Mode is required/);
    expect(() => cli(ws, ['repos', 'add'])).toThrow(
      /Repository name or identity is required/
    );
    expect(() => cli(ws, ['repos', 'rm'])).toThrow(
      /Repository name or identity is required/
    );
    expect(() => cli(ws, ['repos', 'bogus'])).toThrow(
      /Unknown repos subcommand/
    );
    expect(() => cli(ws, ['device', 'list'])).toThrow(/not initialized/);
    expect(() => cli(ws, ['device', 'add'])).toThrow(/--pubkey/);
    expect(() => cli(ws, ['device', 'revoke'])).toThrow(
      /Device id is required/
    );
    expect(() => cli(ws, ['device', 'bogus'])).toThrow(
      /Unknown device subcommand/
    );
    expect(() => cli(ws, ['root', 'show'])).toThrow(/not initialized/);
    expect(() => cli(ws, ['root', 'export'])).toThrow(/--out/);
    expect(() => cli(ws, ['root', 'export', '--out', 'b.json'])).toThrow(
      /passphrase is required/
    );
    expect(() => cli(ws, ['root', 'import'])).toThrow(/--in/);
    expect(() => cli(ws, ['root', 'import', '--in', 'b.json'])).toThrow(
      /passphrase is required/
    );
    expect(() => cli(ws, ['root', 'bogus'])).toThrow(/Unknown root subcommand/);
  });

  test('redacts userinfo credentials from vault URL in pnpm sync status', () => {
    const vault = makeBareVault();
    const ws = path.join(tmp, 'url-ws');
    fs.mkdirSync(memoryDir(ws), { recursive: true });
    cli(ws, [
      'init',
      '--vault',
      vault,
      '--name',
      'home',
      '--mode',
      'full',
      '--bootstrap',
    ]);
    const cfgPath = path.join(syncDir(ws), 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    cfg.vault = 'https://alice:super-secret-token@github.com/alice/vault.git';
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const status = cli(ws, ['status']);
    expect(status.text).toContain(
      'https://[REDACTED]@github.com/alice/vault.git'
    );
    expect(status.text).not.toContain('super-secret-token');
  });
});
