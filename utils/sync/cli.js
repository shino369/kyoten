#!/usr/bin/env node
/**
 * `pnpm sync <command> [options]` — E2EE Git Vault memory sync.
 */
import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from '../module-runner.js';
import { mainCheckout } from '../memory/repo.js';
import { redactSecrets } from '../redact.js';
import { ROOT_DIR } from '../workspace-config.js';
import {
  SyncError,
  addSyncRepo,
  enrollDevice,
  exportRootKey,
  importRootKey,
  initSync,
  isFirstPushConfirmed,
  listSyncRepos,
  pullSync,
  pushSync,
  removeSyncRepo,
  revokeDevice,
  seedDevice,
  setSyncMode,
  syncStatus,
} from './vault.js';

export const HELP = `Usage: pnpm sync <command> [options]

E2EE Git Vault sync for personal memory, personas, task digests, and instructions.

Commands
  init --vault <url-or-path> [--name <name>] [--mode full|receive|off]
       [--bootstrap] [--repo-allowlist <list>] [--new-device] [--force]
       [--root-key <b64> | --root-fingerprint <16-hex> | --trust-vault-root]
  status [--json]
  pair serve --origin <https://pc.tailnet.ts.net> [--port <8734>] [--setup]
  pair --vault <url> [--name <name>] [--mode receive|full] [--with-current]
       [--root-fingerprint <16-hex> [--owner-id <id>] | --via <trusted-origin>]
  pair reset --yes     Forget the local approval passkey
  mode <full|receive|off>
  push [--dry-run] [--yes] [--json]
  pull [--dry-run] [--json]
  repos list [--json]
  repos add <repo> [--json]
  repos rm <repo> [--json]
  root show [--json]
  root export --out <file> [--passphrase-env <var> | --passphrase-stdin] [--json]
  root import --in <file> [--passphrase-env <var> | --passphrase-stdin] [--json]
  device list [--json]
  device add --pubkey <file-or-json> [--name <name>] [--mode full|receive] [--with-current]
  device seed <device-id> [--dry-run] [--json]   Send current shared notes and settings
  device revoke <device-id>
  help

Options
  --help, -h   Show this help
  --json       Machine-readable JSON output`;

/**
 * @typedef {{ rootDir?: string, cwd?: string, out?: (line: string) => void, run?: import('../spawn.js').Spawn, env?: NodeJS.ProcessEnv, stdin?: string, confirm?: (prompt: string) => boolean }} CliDeps
 */

/**
 * Redact embedded URL credentials (`https://user:token@host/...`) and secret
 * patterns before displaying a vault URL in CLI output.
 *
 * @param {string} vaultUrl
 * @returns {string}
 */
function redactVaultUrl(vaultUrl) {
  return redactSecrets(
    vaultUrl.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@')
  );
}

/**
 * Format a push result summary line (used for both dry-run previews and real pushes).
 *
 * @param {ReturnType<typeof pushSync>} result
 */
function formatPushSummary(result) {
  if (!result.batch && !result.consolidation) return 'Nothing new to push.';
  const prefix = result.dryRun ? '[dry-run] Would push' : 'Pushed';
  if (!result.batch) {
    return `${prefix} shared consolidation record (${result.consolidation?.at}).`;
  }
  const b = result.batch;
  return `${prefix} seq=${b.seq} (${b.ops} op(s), personalization=${b.hasPersonalization}, personas=${b.personas.length}, instructions=${b.hasInstructions}) to [${b.recipients.join(', ')}].`;
}

/**
 * Prompt once on the first push of a machine.
 *
 * @param {{ prompt: string, yes: boolean, stdin?: string, confirm?: (prompt: string) => boolean }} input
 * @returns {{ confirmed: boolean, nonInteractive: boolean }}
 */
function confirmFirstPush({ prompt, yes, stdin, confirm }) {
  if (yes) return { confirmed: true, nonInteractive: false };
  if (confirm)
    return { confirmed: Boolean(confirm(prompt)), nonInteractive: false };
  if (stdin !== undefined) {
    return {
      confirmed: /^\s*y(es)?\s*$/i.test(stdin),
      nonInteractive: false,
    };
  }
  /* c8 ignore start - interactive TTY prompt; unit tests pass stdin or confirm */
  if (!process.stdin.isTTY) {
    return { confirmed: false, nonInteractive: true };
  }
  process.stdout.write(prompt);
  const buf = Buffer.alloc(64);
  const bytes = fs.readSync(0, buf, 0, buf.length, null);
  const answer = buf.subarray(0, bytes).toString('utf-8');
  return { confirmed: /^\s*y(es)?\s*$/i.test(answer), nonInteractive: false };
  /* c8 ignore stop */
}

/**
 * Read backup passphrase from stdin (`--passphrase-stdin`) or environment variable
 * (never from CLI argv, so passphrases stay out of shell history and `ps`).
 *
 * @param {{ flags: Set<string>, values: Record<string, string>, env: NodeJS.ProcessEnv, stdin?: string }} input
 * @returns {string}
 */
function resolvePassphrase({ flags, values, env, stdin }) {
  let passphrase;
  if (flags.has('--passphrase-stdin')) {
    const raw = stdin !== undefined ? stdin : fs.readFileSync(0, 'utf-8');
    passphrase = raw.replace(/\r?\n$/, '');
  } else {
    passphrase = env[values.passphraseEnv ?? 'KYOTEN_SYNC_PASSPHRASE'];
  }
  if (!passphrase) {
    throw new SyncError(
      'Backup passphrase is required.',
      'Set KYOTEN_SYNC_PASSPHRASE (or pass --passphrase-env <VAR> / --passphrase-stdin).'
    );
  }
  return passphrase;
}

/**
 * @param {string[]} argv
 * @param {Record<string, string>} valueFlags
 * @param {string[]} boolFlags
 */
function parseOptions(argv, valueFlags = {}, boolFlags = []) {
  /** @type {Record<string, string>} */
  const values = {};
  /** @type {Set<string>} */
  const flags = new Set();
  /** @type {string[]} */
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (boolFlags.includes(arg)) {
      flags.add(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flagName = eq >= 0 ? arg.slice(0, eq) : arg;
    if (Object.hasOwn(valueFlags, flagName)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[(i += 1)];
      if (value === undefined || value.startsWith('--')) {
        throw new SyncError(`Option ${flagName} needs a value.`);
      }
      values[valueFlags[flagName]] = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new SyncError(`Unknown option "${arg}".`, 'Run pnpm sync --help');
    }
    positionals.push(arg);
  }
  return { values, flags, positionals };
}

/**
 * @param {string[]} argv
 * @param {CliDeps} [deps]
 * @returns {number | Promise<number>}
 */
export function runCli(argv, deps = {}) {
  const {
    rootDir = mainCheckout(ROOT_DIR),
    cwd = process.cwd(),
    out = console.log,
    run,
    env = process.env,
    stdin,
    confirm,
  } = deps;
  const [command, ...rest] = argv;
  if (
    !command ||
    command === 'help' ||
    command === '--help' ||
    command === '-h'
  ) {
    out(HELP);
    return 0;
  }

  if (command === 'pair') {
    return import('./pair/cli.js').then(({ runPair }) =>
      runPair(rest, { rootDir, out })
    );
  }
  if (command === 'init') {
    const { values, flags } = parseOptions(
      rest,
      {
        '--vault': 'vault',
        '--name': 'name',
        '--mode': 'mode',
        '--root-key': 'rootPublicKey',
        '--root-fingerprint': 'rootFingerprint',
        '--repo-allowlist': 'repoAllowlist',
      },
      ['--trust-vault-root', '--bootstrap', '--new-device', '--force', '--json']
    );
    const result = initSync(rootDir, {
      vault: values.vault,
      name: values.name,
      mode: values.mode,
      repoAllowlist: values.repoAllowlist
        ? values.repoAllowlist
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
      rootPublicKey: values.rootPublicKey,
      rootFingerprint: values.rootFingerprint,
      trustVaultRoot: flags.has('--trust-vault-root'),
      bootstrap: flags.has('--bootstrap'),
      newDevice: flags.has('--new-device'),
      force: flags.has('--force'),
      run,
    });
    if (flags.has('--json')) {
      out(JSON.stringify(result, null, 2));
    } else {
      out(
        `Initialized sync device ${result.config.deviceId} (${result.config.name}, mode=${result.config.mode}).`
      );
      out(`Root key fingerprint: ${result.rootFingerprint}`);
      if (result.isOwner) {
        out(`Root key: ${result.rootPublicKey}`);
      }
      if (result.trustedOnFirstUse) {
        out(
          'Warning: trusted vault root on first use (--trust-vault-root); verify fingerprint with owner.'
        );
      }
      if (result.mdmSuggestedReceive) {
        out('MDM/endpoint agent detected: defaulted sync mode to "receive".');
      }
    }
    return 0;
  }

  if (command === 'status') {
    const { flags } = parseOptions(rest, {}, ['--json']);
    const status = syncStatus(rootDir);
    if (flags.has('--json')) {
      out(JSON.stringify(status, null, 2));
    } else if (!status.initialized) {
      out(
        'Sync is not initialized. Run: pnpm sync init --vault <git-url-or-path>'
      );
    } else {
      const { config, devices, epoch, isOwner, rootFingerprint } = status;
      if (!config) return 0;
      out(
        `Device: ${config.deviceId} (${config.name}) | mode=${config.mode} | owner=${isOwner}`
      );
      out(`Root fingerprint: ${rootFingerprint}`);
      out(
        `Repo allowlist: ${config.repoAllowlist.length > 0 ? config.repoAllowlist.join(', ') : '(empty)'}`
      );
      out(
        `Vault: ${redactVaultUrl(config.vault)} (epoch ${epoch}, ${devices.length} device(s))`
      );
    }
    return 0;
  }

  if (command === 'repos') {
    const [sub, ...subRest] = rest;
    if (sub === 'list') {
      const { flags } = parseOptions(subRest, {}, ['--json']);
      const repos = listSyncRepos(rootDir);
      if (flags.has('--json')) {
        out(JSON.stringify(repos, null, 2));
      } else if (repos.length === 0) {
        out('Repo allowlist is empty (no repo-scope notes will be synced).');
      } else {
        for (const repo of repos) out(repo);
      }
      return 0;
    }
    if (sub === 'add') {
      const { flags, positionals } = parseOptions(subRest, {}, ['--json']);
      if (!positionals[0]) {
        throw new SyncError(
          'Repository name or identity is required.',
          'Run pnpm sync repos add <name|hash|name#hash>'
        );
      }
      const res = addSyncRepo(rootDir, positionals[0]);
      if (flags.has('--json')) {
        out(JSON.stringify(res, null, 2));
      } else {
        out(
          res.added
            ? `Added "${res.repo}" to sync repo allowlist.`
            : `"${res.repo}" is already in sync repo allowlist.`
        );
      }
      return 0;
    }
    if (sub === 'rm') {
      const { flags, positionals } = parseOptions(subRest, {}, ['--json']);
      if (!positionals[0]) {
        throw new SyncError(
          'Repository name or identity is required.',
          'Run pnpm sync repos rm <name|hash|name#hash>'
        );
      }
      const res = removeSyncRepo(rootDir, positionals[0]);
      if (flags.has('--json')) {
        out(JSON.stringify(res, null, 2));
      } else {
        out(
          res.removed
            ? `Removed "${res.repo}" from sync repo allowlist.`
            : `"${res.repo}" was not in sync repo allowlist.`
        );
      }
      return 0;
    }
    throw new SyncError(
      `Unknown repos subcommand "${sub ?? ''}".`,
      'Use: pnpm sync repos list | add <repo> | rm <repo>'
    );
  }

  if (command === 'root') {
    const [sub, ...subRest] = rest;
    if (sub === 'show') {
      const { flags } = parseOptions(subRest, {}, ['--json']);
      const status = syncStatus(rootDir);
      if (!status.initialized || !status.rootPublicKey) {
        throw new SyncError(
          'Sync is not initialized.',
          'Run pnpm sync init --vault <url>'
        );
      }
      const view = {
        rootPublicKey: status.rootPublicKey,
        rootFingerprint: status.rootFingerprint,
        holdsRootKey: status.isOwner,
        epoch: status.epoch,
      };
      if (flags.has('--json')) out(JSON.stringify(view, null, 2));
      else {
        out(`Root key: ${view.rootPublicKey}`);
        out(`Root fingerprint: ${view.rootFingerprint}`);
        out(`Holds root private key: ${view.holdsRootKey}`);
      }
      return 0;
    }
    if (sub === 'export') {
      const { values, flags } = parseOptions(
        subRest,
        {
          '--out': 'outFile',
          '--passphrase-env': 'passphraseEnv',
        },
        ['--passphrase-stdin', '--json']
      );
      if (!values.outFile) {
        throw new SyncError(
          'Output file (--out <file>) is required.',
          'Run pnpm sync root export --out <file> --passphrase-env KYOTEN_SYNC_PASSPHRASE'
        );
      }
      const passphrase = resolvePassphrase({ flags, values, env, stdin });
      const res = exportRootKey(rootDir, {
        passphrase,
        outFile: path.resolve(cwd, values.outFile),
      });
      if (flags.has('--json')) out(JSON.stringify(res, null, 2));
      else {
        out(
          `Exported encrypted root key backup (${res.rootFingerprint}) to ${res.outFile}.`
        );
      }
      return 0;
    }
    if (sub === 'import') {
      const { values, flags } = parseOptions(
        subRest,
        {
          '--in': 'inFile',
          '--passphrase-env': 'passphraseEnv',
        },
        ['--passphrase-stdin', '--json']
      );
      if (!values.inFile) {
        throw new SyncError(
          'Backup file (--in <file>) is required.',
          'Run pnpm sync root import --in <file> --passphrase-env KYOTEN_SYNC_PASSPHRASE'
        );
      }
      const passphrase = resolvePassphrase({ flags, values, env, stdin });
      const backup = JSON.parse(
        fs.readFileSync(path.resolve(cwd, values.inFile), 'utf-8')
      );
      const res = importRootKey(rootDir, { backup, passphrase, run });
      if (flags.has('--json')) out(JSON.stringify(res, null, 2));
      else {
        out(`Imported root signing key (${res.rootFingerprint}).`);
      }
      return 0;
    }
    throw new SyncError(
      `Unknown root subcommand "${sub ?? ''}".`,
      'Use: pnpm sync root show | export | import'
    );
  }

  if (command === 'mode') {
    const { flags, positionals } = parseOptions(rest, {}, ['--json']);
    if (!positionals[0]) {
      throw new SyncError(
        'Mode is required.',
        'Run pnpm sync mode full|receive|off'
      );
    }
    const config = setSyncMode(rootDir, positionals[0]);
    if (flags.has('--json')) out(JSON.stringify(config, null, 2));
    else out(`Sync mode set to ${config.mode}.`);
    return 0;
  }

  if (command === 'push') {
    const { flags } = parseOptions(rest, {}, [
      '--dry-run',
      '--yes',
      '-y',
      '--json',
    ]);
    const dryRun = flags.has('--dry-run');
    if (!dryRun && !isFirstPushConfirmed(rootDir)) {
      const preview = pushSync(rootDir, { dryRun: true, run });
      if (!preview.batch && !preview.consolidation) {
        if (flags.has('--json')) out(JSON.stringify(preview, null, 2));
        else out('Nothing new to push.');
        return 0;
      }
      if (!flags.has('--json')) {
        out(formatPushSummary(preview));
      }
      const { confirmed, nonInteractive } = confirmFirstPush({
        prompt: 'Proceed with first push? [y/N] ',
        yes: flags.has('--yes') || flags.has('-y'),
        stdin,
        confirm,
      });
      if (!confirmed) {
        if (flags.has('--json')) {
          out(
            JSON.stringify(
              { cancelled: true, nonInteractive, preview },
              null,
              2
            )
          );
        } else {
          out(
            nonInteractive
              ? 'First push cancelled (non-interactive terminal; re-run with --yes to confirm).'
              : 'First push cancelled.'
          );
        }
        return 1;
      }
    }
    const result = pushSync(rootDir, { dryRun, run });
    if (flags.has('--json')) {
      out(JSON.stringify(result, null, 2));
    } else {
      out(formatPushSummary(result));
    }
    return 0;
  }

  if (command === 'pull') {
    const { flags } = parseOptions(rest, {}, ['--dry-run', '--json']);
    const result = pullSync(rootDir, {
      dryRun: flags.has('--dry-run'),
      run,
    });
    if (flags.has('--json')) {
      out(JSON.stringify(result, null, 2));
    } else {
      const verb = result.dryRun ? '[dry-run] Would apply' : 'Applied';
      const count = result.dryRun ? result.opsToApply : result.applied;
      const skipped = result.dryRun
        ? ''
        : `, skipped=${result.skippedOps}, missing=${result.missing}`;
      out(
        `${verb} ${count} op(s) across ${result.batchesDecrypted} batch(es); quarantined=${result.quarantined}, refused=${result.refused}, not-addressed=${result.skippedBatches}${skipped}.`
      );
      if (result.missing)
        out(
          'Missing original notes. Ask the vault owner to run pnpm sync device seed <your-device-id>.'
        );
    }
    return 0;
  }

  if (command === 'device') {
    const [sub, ...subRest] = rest;
    if (sub === 'list') {
      const { flags } = parseOptions(subRest, {}, ['--json']);
      const status = syncStatus(rootDir);
      if (!status.initialized || !status.devices) {
        throw new SyncError(
          'Sync is not initialized.',
          'Run pnpm sync init --vault <url>'
        );
      }
      if (flags.has('--json')) {
        out(JSON.stringify(status.devices, null, 2));
      } else {
        for (const d of status.devices) {
          const state = d.revokedAt ? `revoked (${d.revokedAt})` : 'active';
          out(
            `${d.deviceId}  ${d.name}  mode=${d.mode ?? 'receive'}  ${state}`
          );
        }
      }
      return 0;
    }
    if (sub === 'seed') {
      const { flags, positionals } = parseOptions(subRest, {}, [
        '--json',
        '--dry-run',
      ]);
      if (positionals.length !== 1)
        throw new SyncError('Expected one active device id.');
      const result = seedDevice(rootDir, positionals[0], {
        dryRun: flags.has('--dry-run'),
        run,
      });
      out(
        flags.has('--json')
          ? JSON.stringify(result, null, 2)
          : `${result.dryRun ? '[dry-run] Would send' : 'Sent'} ${result.notes} note(s) and ${result.settings} setting(s) to ${result.deviceId}.`
      );
      return 0;
    }
    if (sub === 'add') {
      const { values, flags } = parseOptions(
        subRest,
        {
          '--pubkey': 'pubkey',
          '--name': 'name',
          '--mode': 'mode',
        },
        ['--json', '--with-current']
      );
      if (!values.pubkey) {
        throw new SyncError(
          'A device public key bundle (--pubkey <file-or-json>) is required.'
        );
      }
      const raw = values.pubkey.trim().startsWith('{')
        ? values.pubkey
        : fs.readFileSync(path.resolve(cwd, values.pubkey), 'utf-8');
      const result = enrollDevice(rootDir, {
        pubkey: JSON.parse(raw),
        withCurrent: flags.has('--with-current'),
        name: values.name,
        mode: values.mode,
        run,
      });
      if (flags.has('--json')) out(JSON.stringify(result, null, 2));
      else {
        out(
          `Enrolled device ${result.device.deviceId} (${result.device.name}) at epoch ${result.epoch}.${result.seed ? ` Sent current shared state (${result.seed.notes} notes, ${result.seed.settings} settings).` : ' To include current memory, run pnpm sync device seed ' + result.device.deviceId + '.'}`
        );
      }
      return 0;
    }
    if (sub === 'revoke') {
      const { flags, positionals } = parseOptions(subRest, {}, ['--json']);
      if (!positionals[0]) {
        throw new SyncError(
          'Device id is required.',
          'Run pnpm sync device revoke <id>'
        );
      }
      const result = revokeDevice(rootDir, positionals[0], { run });
      if (flags.has('--json')) out(JSON.stringify(result, null, 2));
      else out(`Revoked device ${result.deviceId} at epoch ${result.epoch}.`);
      return 0;
    }
    throw new SyncError(
      `Unknown device subcommand "${sub ?? ''}".`,
      'Use: pnpm sync device list | add | seed | revoke'
    );
  }

  throw new SyncError(
    `Unknown sync command "${command}".`,
    'Run pnpm sync --help'
  );
}

/* c8 ignore start - CLI entry point; runCli is tested directly */
runIfMain(import.meta.url, async () => {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
});
/* c8 ignore stop */
