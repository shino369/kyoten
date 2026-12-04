/**
 * What `kyoten plugin` does, apart from parsing and printing: list items,
 * add them from one source, remove them, set the harnesses in use, and sync.
 * Every write happens inside `withStateLock`; network and copy work for
 * `add` happens before it.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { HOOKS } from '../harness/hooks.js';
import { relPosix, toPosix } from '../paths.js';
import { resolveCommand as platformCommand } from '../spawn.js';
import { readIfExists } from '../task/store.js';
import {
  AGENT_DIRS,
  PLUGIN_PREFIX,
  agentReach,
  builtinRoleNames,
  checkAgent,
  syncAgents,
} from './agents.js';
import {
  HOOK_FILE,
  checkHook,
  entryLabel,
  hookNotes,
  hookReach,
  onSystemPath,
  resolveCliCommand,
} from './hooks.js';
import { installSkills } from './skills/install.js';
import { PROBLEM_STATUSES, linkSkills } from './skills/link.js';
import {
  addDirSkill,
  addUrlSkills,
  listSkillInfo,
  removeSkill,
} from './skills/manage.js';
import {
  checkUrl,
  fetchSource,
  moveToTrash,
  planTrash,
  removeStaging,
  stageCopy,
} from './sources.js';
import {
  PLUGIN_AGENTS_DIR,
  PLUGIN_HOOKS_DIR,
  checkName,
  errorMessage as message,
  harnessesInUse,
  itemPath,
  parseHarnessList,
  readState,
  withStateLock,
  writeState,
} from './state.js';

export const LOG_HINT = 'logs/<YYYYMMDD>/plugins.jsonl';

/**
 * @typedef {import('./state.js').PluginState} PluginState
 * @typedef {import('./state.js').Source} Source
 * @typedef {import('./state.js').Harness} Harness
 * @typedef {import('./hooks.js').HookFile} HookFile
 * @typedef {{ name: string, status: 'added' | 'not added', source: string, reaches: string[], problems: string[], notes: string[] }} AgentInfo
 * @typedef {AgentInfo & { entries: Array<{ event: string, tools?: string[], run: string[] }>, cli?: string[] }} HookInfo
 * @typedef {{ kind: 'skill' | 'agent' | 'hook', name: string, problem: string }} Failure
 */

/**
 * A source as shown in `list`: `owner/repo (abc1234)` for GitHub, the URL
 * (and commit) for other repositories, the folder for `--dir`.
 *
 * @param {Source} source
 */
export function sourceLabel(source) {
  if (source.dir) return source.dir;
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+?)\.git$/.exec(
    source.url ?? ''
  );
  const repo = github ? github[1] : (source.url ?? '');
  return source.commit ? `${repo} (${source.commit.slice(0, 7)})` : repo;
}

/** @param {string} dir */
const entries = (dir) =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];

/**
 * @param {string} rootDir
 * @param {PluginState} state
 * @param {Set<string>} builtins
 * @returns {AgentInfo[]}
 */
function agentInfo(rootDir, state, builtins) {
  const inUse = harnessesInUse(state);
  const files = entries(path.join(rootDir, PLUGIN_AGENTS_DIR))
    .filter((entry) => entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -3));
  const names = [...new Set([...Object.keys(state.agents), ...files])].sort();
  return names.map((name) => {
    const added = Object.hasOwn(state.agents, name);
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const notes = [];
    if (builtins.has(name)) {
      problems.push(`clashes with the built-in role ${name}; it does not run`);
    }
    try {
      const text = readIfExists(itemPath(rootDir, 'agent', name));
      if (text === null)
        problems.push(`${PLUGIN_AGENTS_DIR}/${name}.md is missing`);
      else problems.push(...checkAgent(text, `${name}.md`, new Set()).problems);
    } catch (error) {
      problems.push(message(error).split('\n')[0]);
    }
    if (!added) {
      problems.push(
        `not added, so it does not run. Fix: kyoten plugin add --dir ${PLUGIN_AGENTS_DIR} --agent ${name}`
      );
    } else if (inUse.includes('dsh')) {
      notes.push(
        `DSH has no agent files; tell a DSH agent to follow ${PLUGIN_AGENTS_DIR}/${name}.md`
      );
    }
    return {
      name,
      status: added ? 'added' : 'not added',
      source: added ? sourceLabel(state.agents[name].source) : '',
      reaches: added && problems.length === 0 ? agentReach(inUse) : [],
      problems,
      notes,
    };
  });
}

/**
 * @param {string} rootDir
 * @param {PluginState} state
 * @param {import('../harness/hooks.js').HookSpec[]} specs
 * @param {(name: string) => boolean} onPath
 * @returns {HookInfo[]}
 */
function hookInfo(rootDir, state, specs, onPath) {
  const inUse = harnessesInUse(state);
  const folders = entries(path.join(rootDir, PLUGIN_HOOKS_DIR))
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name);
  const names = [...new Set([...Object.keys(state.hooks), ...folders])].sort();
  return names.map((name) => {
    const added = Object.hasOwn(state.hooks, name);
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const notes = [];
    /** @type {HookFile | null} */
    let hook = null;
    try {
      const dir = itemPath(rootDir, 'hook', name);
      const text = readIfExists(itemPath(rootDir, 'hook', name, HOOK_FILE));
      if (text === null) {
        problems.push(`${PLUGIN_HOOKS_DIR}/${name}/${HOOK_FILE} is missing`);
      } else {
        const checked = checkHook(text, dir, { onPath });
        hook = checked.hook;
        problems.push(...checked.problems);
        notes.push(...checked.warnings);
      }
    } catch (error) {
      problems.push(message(error).split('\n')[0]);
    }
    if (!added) {
      problems.push(
        `not added, so it does not run. Fix: kyoten plugin add --dir ${PLUGIN_HOOKS_DIR}/${name} --hook ${name}`
      );
    }
    if (hook) notes.push(...hookNotes(hook, inUse, specs));
    return {
      name,
      status: added ? 'added' : 'not added',
      source: added ? sourceLabel(state.hooks[name].source) : '',
      reaches: hook && added ? hookReach(hook, inUse, specs) : [],
      entries: hook?.hooks ?? [],
      ...(hook?.cli ? { cli: hook.cli } : {}),
      problems,
      notes,
    };
  });
}

/**
 * Everything `kyoten plugin list` shows. Throws when the state cannot be read.
 *
 * @param {{ rootDir: string, specs?: import('../harness/hooks.js').HookSpec[], onPath?: (name: string) => boolean }} options
 */
export function listPlugins({
  rootDir,
  specs = HOOKS,
  onPath = (n) => onSystemPath(n),
}) {
  const state = readState(rootDir);
  return {
    harnesses: harnessesInUse(state),
    skills: listSkillInfo(rootDir),
    agents: agentInfo(rootDir, state, builtinRoleNames(rootDir)),
    hooks: hookInfo(rootDir, state, specs, onPath),
    log: LOG_HINT,
  };
}

/**
 * Stage and check one agent or hook from an opened source.
 *
 * @param {{ kind: 'agent' | 'hook', name: string, root: string, staging: string, label: string, builtins: Set<string>, onPath: (name: string) => boolean }} options
 * @returns {{ staged: string, rel: string, hook?: HookFile }}
 */
function stageItem({ kind, name, root, staging, label, builtins, onPath }) {
  const { rel, staged, problems } = stageCopy({
    root,
    kind,
    name,
    staging,
    label,
  });
  /** @type {HookFile | undefined} */
  let hook;
  if (problems.length === 0 && kind === 'agent') {
    problems.push(
      ...checkAgent(fs.readFileSync(staged, 'utf8'), `${name}.md`, builtins)
        .problems
    );
  } else if (problems.length === 0) {
    const text = readIfExists(path.join(staged, HOOK_FILE));
    if (!fs.lstatSync(staged).isDirectory() || text === null) {
      problems.push(`${HOOK_FILE}: missing`);
    } else {
      const checked = checkHook(text, staged, { onPath });
      problems.push(...checked.problems);
      if (checked.hook) hook = checked.hook;
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `${kind} ${name}: ${problems.join('; ')}.\nFix: fix it in ${label}, then add it again`
    );
  }
  return { staged, rel, ...(hook ? { hook } : {}) };
}

/** @param {HookFile} hook @param {string[]} reach */
const hookSummary = (hook, reach) =>
  `${reach.join(', ') || 'no harness'}: ${hook.hooks.map(entryLabel).join('; ')}`;

/**
 * Add the named items from one source (`url` or `dir`).
 *
 * @param {{
 *   rootDir: string,
 *   cwd: string,
 *   url?: string,
 *   dir?: string,
 *   skills?: string[],
 *   agents?: string[],
 *   hooks?: string[],
 *   now?: Date,
 *   env?: NodeJS.ProcessEnv,
 *   run?: import('./sources.js').Run,
 *   addSkills?: typeof import('./skills/add.js').addSkills,
 *   link?: typeof linkSkills,
 *   log?: (line: string) => void,
 *   specs?: import('../harness/hooks.js').HookSpec[],
 *   onPath?: (name: string) => boolean,
 * }} options
 * @returns {Promise<{ added: Array<{ kind: string, name: string, line: string }>, failed: Failure[], codex: boolean }>}
 */
export async function addPlugins({
  rootDir,
  cwd,
  url,
  dir,
  skills = [],
  agents = [],
  hooks = [],
  now = new Date(),
  env = process.env,
  run,
  addSkills,
  link = linkSkills,
  log = console.log,
  specs = HOOKS,
  onPath = (n) => onSystemPath(n),
}) {
  if ((url === undefined) === (dir === undefined)) {
    throw new Error(
      'Name one source: --url or --dir.\nFix: kyoten plugin add --url <repo> --skill <name> (or --dir <folder>)'
    );
  }
  if (skills.length + agents.length + hooks.length === 0) {
    throw new Error(
      'Name the items to add.\nFix: kyoten plugin add … --skill <name> | --agent <name> | --hook <name>'
    );
  }
  if (url !== undefined) checkUrl(url);
  /** @type {Array<{ kind: string, name: string, line: string }>} */
  const added = [];
  /** @type {Failure[]} */
  const failed = [];

  if (url !== undefined && skills.length > 0) {
    const result = await addUrlSkills({
      rootDir,
      source: url,
      names: skills,
      log,
      ...(addSkills ? { add: addSkills } : {}),
    });
    for (const failure of result.failed) {
      failed.push({
        kind: 'skill',
        name: failure.name,
        problem: failure.problem,
      });
    }
    if (result.status !== 0) {
      for (const name of skills.filter(
        (n) => !result.failed.some((f) => f.name === n)
      )) {
        failed.push({
          kind: 'skill',
          name,
          problem: `the skills.sh install failed (see above).\nFix: kyoten plugin sync`,
        });
      }
    }
    for (const name of result.installed) {
      added.push({
        kind: 'skill',
        name,
        line: `Added skill ${name} (skills-lock.local.json) → every harness`,
      });
    }
  }

  const dirSkills = url === undefined ? skills : [];
  if (agents.length + hooks.length + dirSkills.length === 0) {
    return { added, failed, codex: false };
  }
  const fetched = fetchSource({
    rootDir,
    url,
    dir,
    cwd,
    now,
    env,
    ...(run ? { run } : {}),
  });
  let codex = false;
  try {
    const builtins = builtinRoleNames(rootDir);
    /** @type {Array<{ kind: 'agent' | 'hook', name: string, staged: string, rel: string, hook?: HookFile }>} */
    const ready = [];
    for (const [kind, names] of /** @type {const} */ ([
      ['agent', agents],
      ['hook', hooks],
    ])) {
      for (const name of names) {
        try {
          ready.push({
            kind,
            name,
            ...stageItem({
              kind,
              name,
              root: fetched.root,
              staging: fetched.staging,
              label: fetched.label,
              builtins,
              onPath,
            }),
          });
        } catch (error) {
          failed.push({ kind, name, problem: message(error) });
        }
      }
    }
    withStateLock(rootDir, () => {
      const before = readState(rootDir);
      /** @type {PluginState} */
      const state = structuredClone(before);
      /** @type {Array<{ dest: string, staged: string }>} */
      const landed = [];
      const inUse = harnessesInUse(state);
      try {
        for (const item of ready) {
          const group = item.kind === 'agent' ? state.agents : state.hooks;
          const dest = itemPath(rootDir, item.kind, item.name);
          if (Object.hasOwn(group, item.name)) {
            failed.push({
              kind: item.kind,
              name: item.name,
              problem: `${item.kind} ${item.name} is already added.\nFix: kyoten plugin remove --${item.kind} ${item.name}, then add it again`,
            });
            continue;
          }
          const inPlace =
            fs.existsSync(dest) &&
            fs.realpathSync(path.join(fetched.root, item.rel)) ===
              fs.realpathSync(dest);
          if (!inPlace && fs.lstatSync(dest, { throwIfNoEntry: false })) {
            failed.push({
              kind: item.kind,
              name: item.name,
              problem: `${relPosix(rootDir, dest)} already exists but was not added.\nFix: move it aside (pnpm task rm ${relPosix(rootDir, dest)}), or add it from there: kyoten plugin add --dir ${item.kind === 'agent' ? PLUGIN_AGENTS_DIR : `${PLUGIN_HOOKS_DIR}/${item.name}`} --${item.kind} ${item.name}`,
            });
            continue;
          }
          if (!inPlace) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.renameSync(item.staged, dest);
            landed.push({ dest, staged: item.staged });
          }
          group[item.name] = {
            source: {
              ...fetched.source,
              ...(item.rel === '.' ? {} : { path: item.rel }),
            },
          };
          if (item.kind === 'agent') {
            added.push({
              kind: 'agent',
              name: item.name,
              line: `Added agent ${item.name} → ${agentReach(inUse).join(', ') || 'no harness'} (new sessions)`,
            });
          } else {
            const hook = /** @type {HookFile} */ (item.hook);
            const reach = hookReach(hook, inUse, specs);
            if (reach.includes('codex')) codex = true;
            added.push({
              kind: 'hook',
              name: item.name,
              line: `Added hook ${item.name} → ${hookSummary(hook, reach)} (from the next tool call)`,
            });
          }
        }
        if (ready.some((item) => item.kind === 'agent')) {
          const synced = syncAgents({ rootDir, state, now });
          state.generated = synced.generated;
          for (const problem of synced.problems) log(`! ${problem}`);
        }
        writeState(rootDir, state);
      } catch (error) {
        for (const { dest, staged } of landed.reverse()) {
          fs.renameSync(dest, staged);
        }
        writeState(rootDir, before);
        try {
          syncAgents({ rootDir, state: before, now });
        } catch {
          // the original error matters more
        }
        throw error;
      }
      for (const name of dirSkills) {
        try {
          addDirSkill({
            rootDir,
            sourceRoot: fetched.root,
            label: fetched.label,
            name,
            staging: fetched.staging,
            link,
          });
          added.push({
            kind: 'skill',
            name,
            line: `Added skill ${name} (.agents/skills/${name}) → every harness`,
          });
        } catch (error) {
          failed.push({ kind: 'skill', name, problem: message(error) });
        }
      }
    });
  } finally {
    removeStaging(fetched.staging);
  }
  return { added, failed, codex };
}

/**
 * Remove the named items. Each item is planned before anything of it moves;
 * a refused item changes nothing, and the others still go ahead.
 *
 * @param {{ rootDir: string, skills?: string[], agents?: string[], hooks?: string[], now?: Date, link?: typeof linkSkills }} options
 * @returns {{ removed: Array<{ kind: string, name: string, line: string }>, failed: Failure[] }}
 */
export function removePlugins({
  rootDir,
  skills = [],
  agents = [],
  hooks = [],
  now = new Date(),
  link = linkSkills,
}) {
  if (skills.length + agents.length + hooks.length === 0) {
    throw new Error(
      'Name the items to remove.\nFix: kyoten plugin remove --skill <name> | --agent <name> | --hook <name>'
    );
  }
  /** @type {Array<{ kind: string, name: string, line: string }>} */
  const removed = [];
  /** @type {Failure[]} */
  const failed = [];
  withStateLock(rootDir, () => {
    const builtins = builtinRoleNames(rootDir);
    for (const [kind, names] of /** @type {const} */ ([
      ['agent', agents],
      ['hook', hooks],
    ])) {
      for (const name of names) {
        try {
          const state = readState(rootDir);
          const group = kind === 'agent' ? state.agents : state.hooks;
          const source = itemPath(rootDir, kind, name);
          const hasSource = Boolean(
            fs.lstatSync(source, { throwIfNoEntry: false })
          );
          if (!Object.hasOwn(group, name) && !hasSource) {
            throw new Error(
              kind === 'agent' && builtins.has(name)
                ? `agent ${name} is a built-in role and cannot be removed.\nFix: kyoten plugin list --agent`
                : `no ${kind} named ${name}.\nFix: kyoten plugin list`
            );
          }
          const generated =
            kind === 'agent'
              ? Object.values(AGENT_DIRS)
                  .flatMap((agentDir) =>
                    entries(path.join(rootDir, agentDir))
                      .map((entry) => `${agentDir}/${entry.name}`)
                      .filter(
                        (file) =>
                          path.posix
                            .basename(file)
                            .replace(/\.(md|toml)$/, '') ===
                          `${PLUGIN_PREFIX}${name}`
                      )
                  )
                  .sort()
              : [];
          const paths = [
            ...generated.map((file) => path.join(rootDir, file)),
            ...(hasSource ? [source] : []),
          ];
          for (const target of paths) planTrash(rootDir, target);
          const moved =
            paths.length > 0 ? moveToTrash(rootDir, paths, now) : [];
          delete group[name];
          if (kind === 'agent') {
            for (const file of Object.keys(state.generated)) {
              if (state.generated[file].agent === name)
                delete state.generated[file];
            }
          }
          try {
            writeState(rootDir, state);
          } catch (error) {
            for (const { from, to } of moved.reverse()) fs.renameSync(to, from);
            throw error;
          }
          const parts = [
            ...(generated.length > 0 ? [generated.join(', ')] : []),
            ...(hasSource
              ? [
                  `${relPosix(rootDir, source)} → ${toPosix(path.relative(rootDir, /** @type {{ to: string }} */ (moved.at(-1)).to))}`,
                ]
              : []),
          ];
          removed.push({
            kind,
            name,
            line: `Removed ${kind} ${name}${parts.length > 0 ? `: ${parts.join('; ')}` : ''}`,
          });
        } catch (error) {
          failed.push({ kind, name, problem: message(error) });
        }
      }
    }
    for (const name of skills) {
      try {
        const result = removeSkill({ rootDir, name, now, link });
        const parts = [
          ...(result.lockEntry ? ['skills-lock.local.json entry'] : []),
          ...(result.trashed
            ? [`.agents/skills/${name} → ${result.trashed}`]
            : []),
        ];
        removed.push({
          kind: 'skill',
          name,
          line: `Removed skill ${name}: ${parts.join('; ')}`,
        });
      } catch (error) {
        failed.push({ kind: 'skill', name, problem: message(error) });
      }
    }
  });
  return { removed, failed };
}

/**
 * Set the harnesses in use (`all` for every one) and re-sync agent files.
 *
 * @param {{ rootDir: string, list: string, now?: Date }} options
 */
export function setHarnesses({ rootDir, list, now = new Date() }) {
  const harnesses = parseHarnessList(list);
  return withStateLock(rootDir, () => {
    const state = readState(rootDir);
    if (harnesses) state.harnesses = harnesses;
    else delete state.harnesses;
    const synced = syncAgents({ rootDir, state, now });
    state.generated = synced.generated;
    writeState(rootDir, state);
    return { harnesses: harnessesInUse(state), ...synced };
  });
}

/**
 * Re-write agent files for the harnesses in use (the part setup runs).
 * `dryRun` reports what would change without writing.
 *
 * @param {{ rootDir: string, now?: Date, dryRun?: boolean }} options
 */
export function syncAgentFiles({ rootDir, now = new Date(), dryRun = false }) {
  const work = () => {
    const state = readState(rootDir);
    const synced = syncAgents({ rootDir, state, now, dryRun });
    const ledgerChanged =
      JSON.stringify(synced.generated) !== JSON.stringify(state.generated);
    if (!dryRun && (synced.changed || ledgerChanged)) {
      writeState(rootDir, { ...state, generated: synced.generated });
    }
    return synced;
  };
  return dryRun ? work() : withStateLock(rootDir, work);
}

/**
 * `kyoten plugin sync`: install missing skills from both locks, link them,
 * and re-write agent files.
 *
 * @param {{ rootDir: string, now?: Date, install?: typeof installSkills, link?: typeof linkSkills, log?: (line: string) => void }} options
 */
export async function syncPlugins({
  rootDir,
  now = new Date(),
  install = installSkills,
  link = linkSkills,
  log = console.log,
}) {
  const installStatus = await install({ rootDir, log });
  const linkProblems = link({ rootDir }).filter((result) =>
    PROBLEM_STATUSES.has(result.status)
  );
  const agents = syncAgentFiles({ rootDir, now });
  return { installStatus, linkProblems, agents };
}

/**
 * `kyoten plugin run <hook> [args…]`: run an added hook plugin's declared
 * `cli` command from the caller's working directory with inherited stdio.
 *
 * @param {{
 *   rootDir: string,
 *   name: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   spawnSyncFn?: typeof spawnSync,
 * }} options
 * @returns {number}
 */
export function runHookCli({
  rootDir,
  name,
  args = [],
  cwd = rootDir,
  env = process.env,
  platform = process.platform,
  spawnSyncFn = spawnSync,
}) {
  const nameProblem = checkName(name);
  if (nameProblem) {
    throw new Error(`${nameProblem}.\nFix: kyoten plugin list --hook`);
  }
  const state = readState(rootDir);
  if (!Object.hasOwn(state.hooks, name)) {
    throw new Error(
      `hook ${name} is not added.\nFix: kyoten plugin list --hook`
    );
  }
  const hookDir = itemPath(rootDir, 'hook', name);
  const text = readIfExists(itemPath(rootDir, 'hook', name, HOOK_FILE));
  if (text === null) {
    throw new Error(
      `${PLUGIN_HOOKS_DIR}/${name}/${HOOK_FILE} is missing.\nFix: kyoten plugin remove --hook ${name}, then add it again`
    );
  }
  const checked = checkHook(text, hookDir, { onPath: () => true });
  if (!checked.hook) {
    throw new Error(
      `hook ${name}: ${checked.problems.join('; ')}.\nFix: edit ${PLUGIN_HOOKS_DIR}/${name}/${HOOK_FILE}`
    );
  }
  if (!checked.hook.cli) {
    throw new Error(
      `hook ${name} has no cli command in ${HOOK_FILE}.\nFix: add a "cli" array to ${PLUGIN_HOOKS_DIR}/${name}/${HOOK_FILE}`
    );
  }
  const { command, args: baseArgs } = resolveCliCommand(
    checked.hook.cli,
    hookDir
  );
  const resolved = platformCommand(command, [...baseArgs, ...args], {
    env,
    platform,
  });
  const result = spawnSyncFn(resolved.bin, resolved.args, {
    cwd,
    env: { ...env, KYOTEN_PLUGIN_DIR: hookDir, KYOTEN_ROOT: rootDir },
    stdio: 'inherit',
    ...resolved.options,
  });
  if (result.error) {
    throw new Error(
      `failed to run hook ${name}: ${message(result.error)}.\nFix: check "cli" in ${PLUGIN_HOOKS_DIR}/${name}/${HOOK_FILE}`
    );
  }
  return result.status ?? (result.signal ? 1 : 0);
}
