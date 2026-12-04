#!/usr/bin/env node
/**
 * `pnpm plugin <command>` (`kyoten plugin …` from any folder): the user's own
 * skills, subagents, and hooks for every harness, kept across kyoten updates.
 * The work is in utils/plugins/items.js; this file parses and prints.
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { runIfMain } from '../module-runner.js';
import { toPosix } from '../paths.js';
import { entryLabel } from './hooks.js';
import {
  addPlugins,
  listPlugins,
  removePlugins,
  runHookCli,
  setHarnesses,
  syncPlugins,
} from './items.js';

export const ROOT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..'
);

export const HELP = `Usage: kyoten plugin <command> [options]      (pnpm plugin … inside the workspace)

Your own skills, subagents, and hooks for every harness, kept across kyoten updates.

Commands
  list [--skill|--agent|--hook]          What is installed, where it reaches, and problems
  add (--url <repo> | --dir <folder>) [--skill <name>…] [--agent <name>…] [--hook <name>…]
                                         Install items from a git URL (or owner/repo) or a folder
  remove [--skill <name>…] [--agent <name>…] [--hook <name>…]
                                         Uninstall items (folders go to tasks/.trash/ for 7 days)
  harness <claude,codex,dsh,agy>|all     The harnesses you use; agent files follow
  sync                                   Install missing skills, link them, re-write agent files
  run <hook> [args…]                     Run an added hook plugin's cli command

Options
  --json      Machine-readable output
  --help, -h  Show this help

Items run with your rights, like any hook. Formats and examples: docs/plugins.md.`;

const KIND_FLAGS = /** @type {const} */ ({
  '--skill': 'skills',
  '--agent': 'agents',
  '--hook': 'hooks',
});
const COMMANDS = ['list', 'add', 'remove', 'harness', 'sync', 'run', 'help'];
const FIX_HELP = 'Fix: kyoten plugin help';

/**
 * @typedef {{
 *   command: string,
 *   url?: string,
 *   dir?: string,
 *   skills: string[] | null,
 *   agents: string[] | null,
 *   hooks: string[] | null,
 *   positional: string[],
 *   json: boolean,
 *   help: boolean,
 * }} PluginArgs
 *   a kind is null when its flag was not given, [] when it was given bare
 */

/**
 * @param {string[]} argv
 * @returns {PluginArgs}
 */
export function parseArgs(argv) {
  /** @type {PluginArgs} */
  const parsed = {
    command: '',
    skills: null,
    agents: null,
    hooks: null,
    positional: [],
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // Everything after `run <hook>` belongs to the plugin's own CLI.
    if (parsed.command === 'run' && parsed.positional.length > 0) {
      parsed.positional.push(arg);
      continue;
    }
    const [flag, inline] =
      arg.startsWith('--') && arg.includes('=')
        ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
        : [arg, undefined];
    // Command first, so the ask rules for `plugin add` see it.
    if (
      !parsed.command &&
      arg.startsWith('-') &&
      !/^(?:--help|-h)$/.test(arg)
    ) {
      throw new Error(
        `Put the command first: kyoten plugin <command> [options].\n${FIX_HELP}`
      );
    }
    if (flag === '--json') {
      parsed.json = true;
    } else if (flag === '--help' || flag === '-h') {
      parsed.help = true;
    } else if (flag === '--url' || flag === '--dir') {
      const value = inline ?? argv[(i += 1)];
      if (value === undefined || value === '') {
        throw new Error(`${flag} needs a value.\n${FIX_HELP}`);
      }
      parsed[flag === '--url' ? 'url' : 'dir'] = value;
    } else if (Object.hasOwn(KIND_FLAGS, flag)) {
      const key = KIND_FLAGS[/** @type {keyof typeof KIND_FLAGS} */ (flag)];
      const names = parsed[key] ?? [];
      const values = inline !== undefined ? [inline] : [];
      while (
        inline === undefined &&
        i + 1 < argv.length &&
        !argv[i + 1].startsWith('-')
      ) {
        values.push(argv[(i += 1)]);
      }
      for (const value of values) {
        names.push(
          ...value
            .split(',')
            .map((name) => name.trim())
            .filter(Boolean)
        );
      }
      parsed[key] = names;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg}.\n${FIX_HELP}`);
    } else if (!parsed.command) {
      parsed.command = arg;
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

/** @param {string[]} items */
const joined = (items) => items.join(', ');

/**
 * @param {ReturnType<typeof listPlugins>} data
 * @param {{ skills: boolean, agents: boolean, hooks: boolean }} show
 * @returns {string}
 */
export function formatList(data, show) {
  const lines = [];
  const names = [
    ...(show.skills ? data.skills : []),
    ...(show.agents ? data.agents : []),
    ...(show.hooks ? data.hooks : []),
  ].map((item) => item.name.length);
  const width = Math.max(14, ...names) + 2;
  /** @param {string} name */
  const pad = (name) => name.padEnd(width);
  if (show.skills) {
    lines.push('Skills');
    if (data.skills.length === 0) lines.push('  (none)');
    for (const skill of data.skills) {
      lines.push(
        `  ${pad(skill.name)}${skill.status.padEnd(11)}${skill.source}`
      );
      if (skill.status === 'missing') {
        lines.push(
          `  ${pad('')}! its folder is missing. Fix: kyoten plugin sync`
        );
      }
    }
  }
  for (const [title, items, enabled] of /** @type {const} */ ([
    ['Agents', data.agents, show.agents],
    ['Hooks', data.hooks, show.hooks],
  ])) {
    if (!enabled) continue;
    lines.push(`${title.padEnd(width + 46)}reaches`);
    if (items.length === 0) lines.push('  (none)');
    for (const item of items) {
      const source = item.status === 'added' ? item.source : 'not added';
      lines.push(
        `  ${pad(item.name)}${source.padEnd(44)} ${joined(item.reaches) || '-'}`
      );
      if ('entries' in item) {
        for (const entry of item.entries) {
          lines.push(`  ${pad('')}${entryLabel(entry)}`);
        }
        if (item.cli) lines.push(`  ${pad('')}cli: ${item.cli.join(' ')}`);
      }
      for (const problem of item.problems)
        lines.push(`  ${pad('')}✗ ${problem}`);
      for (const note of item.notes) lines.push(`  ${pad('')}! ${note}`);
    }
  }
  lines.push(
    `Harnesses in use: ${joined(data.harnesses)} (kyoten plugin harness …)`
  );
  if (show.hooks) lines.push(`Hook failures: ${data.log}`);
  return lines.join('\n');
}

/**
 * @param {{ kind: string, name: string, problem: string }[]} failed
 * @param {(line: string) => void} err
 */
function printFailures(failed, err) {
  for (const failure of failed) {
    const [first, ...rest] = failure.problem.split('\n');
    err(`✗ ${first}`);
    for (const line of rest) err(`  ${line}`);
  }
}

/**
 * @typedef {{
 *   rootDir: string,
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   now: () => Date,
 *   out: (line: string) => void,
 *   err: (line: string) => void,
 *   add?: Partial<Parameters<typeof addPlugins>[0]>,
 *   sync?: Partial<Parameters<typeof syncPlugins>[0]>,
 *   list?: Partial<Parameters<typeof listPlugins>[0]>,
 *   run?: Partial<Parameters<typeof runHookCli>[0]>,
 * }} CliDeps
 */

/**
 * @param {{ argv?: string[], deps?: Partial<CliDeps> }} [options]
 * @returns {Promise<number>}
 */
export async function main({ argv = process.argv.slice(2), deps = {} } = {}) {
  const env = deps.env ?? process.env;
  /** @type {CliDeps} */
  const d = {
    rootDir: ROOT_DIR,
    // pnpm runs scripts from the workspace root; KYOTEN_CALLER_CWD / INIT_CWD is where the user was.
    cwd: env.KYOTEN_CALLER_CWD ?? env.INIT_CWD ?? process.cwd(),
    env,
    now: () => new Date(),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    ...deps,
  };
  const args = parseArgs(argv);
  if (args.help || args.command === 'help' || args.command === '') {
    d.out(HELP);
    return 0;
  }
  if (!COMMANDS.includes(args.command)) {
    throw new Error(`Unknown command "${args.command}".\n${FIX_HELP}`);
  }
  /** @param {unknown} value */
  const json = (value) => d.out(JSON.stringify(value, null, 2));

  if (args.command === 'list') {
    const data = listPlugins({ rootDir: d.rootDir, ...d.list });
    const any =
      args.skills !== null || args.agents !== null || args.hooks !== null;
    const show = {
      skills: !any || args.skills !== null,
      agents: !any || args.agents !== null,
      hooks: !any || args.hooks !== null,
    };
    if (args.json) {
      json({
        harnesses: data.harnesses,
        ...(show.skills ? { skills: data.skills } : {}),
        ...(show.agents ? { agents: data.agents } : {}),
        ...(show.hooks ? { hooks: data.hooks } : {}),
        log: data.log,
      });
    } else {
      d.out(formatList(data, show));
    }
    return 0;
  }

  if (args.command === 'add') {
    const result = await addPlugins({
      rootDir: d.rootDir,
      cwd: d.cwd,
      env: d.env,
      now: d.now(),
      ...(args.url !== undefined ? { url: args.url } : {}),
      ...(args.dir !== undefined ? { dir: args.dir } : {}),
      skills: args.skills ?? [],
      agents: args.agents ?? [],
      hooks: args.hooks ?? [],
      log: args.json ? d.err : d.out,
      ...d.add,
    });
    if (args.json) {
      json({
        added: result.added.map(({ kind, name }) => ({ kind, name })),
        failed: result.failed,
      });
    } else {
      for (const item of result.added) d.out(item.line);
      if (result.codex) {
        d.out(
          "Codex: run /hooks once in Codex if you have not trusted kyoten's plugin entries yet."
        );
      }
      printFailures(result.failed, d.err);
    }
    return result.failed.length > 0 ? 1 : 0;
  }

  if (args.command === 'remove') {
    const result = removePlugins({
      rootDir: d.rootDir,
      skills: args.skills ?? [],
      agents: args.agents ?? [],
      hooks: args.hooks ?? [],
      now: d.now(),
    });
    if (args.json) {
      json({
        removed: result.removed.map(({ kind, name }) => ({ kind, name })),
        failed: result.failed,
      });
    } else {
      for (const item of result.removed) d.out(item.line);
      printFailures(result.failed, d.err);
    }
    return result.failed.length > 0 ? 1 : 0;
  }

  if (args.command === 'harness') {
    if (args.positional.length !== 1) {
      throw new Error(
        'Name the harnesses: kyoten plugin harness claude,codex (or all).\nFix: kyoten plugin harness all'
      );
    }
    const result = setHarnesses({
      rootDir: d.rootDir,
      list: args.positional[0],
      now: d.now(),
    });
    if (args.json) {
      json(result);
    } else {
      d.out(`Harnesses in use: ${joined(result.harnesses)}.`);
      for (const action of result.actions) d.out(actionLine(action));
      for (const problem of result.problems) d.err(`! ${problem}`);
      d.out('Hooks follow at their next event. Skills are in every harness.');
    }
    return 0;
  }

  if (args.command === 'run') {
    if (args.positional.length === 0) {
      throw new Error(
        'Name a hook plugin to run: kyoten plugin run <hook> [args…].\nFix: kyoten plugin list --hook'
      );
    }
    const [name, ...runArgs] = args.positional;
    return runHookCli({
      rootDir: d.rootDir,
      name,
      args: runArgs,
      cwd: d.cwd,
      env: d.env,
      ...d.run,
    });
  }

  // sync
  const result = await syncPlugins({
    rootDir: d.rootDir,
    now: d.now(),
    log: args.json ? d.err : d.out,
    ...d.sync,
  });
  const failed =
    result.installStatus !== 0 ||
    result.linkProblems.length > 0 ||
    result.agents.problems.length > 0;
  if (args.json) {
    json({
      installStatus: result.installStatus,
      linkProblems: result.linkProblems,
      agents: {
        actions: result.agents.actions,
        problems: result.agents.problems,
      },
    });
  } else {
    for (const problem of result.linkProblems) {
      d.err(
        `✗ ${toPosix(path.join(problem.target, problem.name))} ${problem.status}${problem.detail ? ` — ${problem.detail}` : ''}`
      );
    }
    for (const action of result.agents.actions) d.out(actionLine(action));
    for (const problem of result.agents.problems) d.err(`! ${problem}`);
    d.out(
      failed ? 'Sync finished with problems (above).' : 'Plugins are in sync.'
    );
  }
  return failed ? 1 : 0;
}

/** @param {import('./agents.js').AgentAction} action */
function actionLine(action) {
  if (action.action === 'trashed') {
    return `Moved ${action.file} to ${action.to ?? 'the trash'} (it was changed or not ours).`;
  }
  return `${action.action === 'wrote' ? 'Wrote' : 'Removed'} ${action.file}.`;
}

/* c8 ignore start - process wiring; main is tested directly */
runIfMain(import.meta.url, async () => {
  try {
    process.exit(await main());
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
});
/* c8 ignore stop */
