#!/usr/bin/env node
/**
 * `pnpm memory <command>` — the memory CLI shared by every agent and the
 * user (design §10). Notes live in memory/ (gitignored). Every write refuses
 * secrets, then checks the core block the hook injects and warms the
 * search index, so hooks stay on the fast path. Run `pnpm memory help`.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runAgent } from '../loop/adapters.js';
import { CALL_AGENTS } from './agent-call.js';
import {
  applyImport,
  exportArchive,
  formatExport,
  formatImport,
  parseParts,
  planImport,
  readArchive,
} from './archive.js';
import { runIfMain } from '../module-runner.js';
import {
  SESSION_ID_RE,
  sessionFromEnv,
  readIfExists,
  sessionHarness,
  withLock,
  writeFileAtomic,
} from '../task/store.js';
import { trashPaths } from '../task/trash.js';
import { ROOT_DIR } from '../workspace-config.js';
import {
  CONSOLIDATE_AGENTS,
  AGY_MEMORY_FIX,
  DEFAULT_AUTO_EXTRACT,
  DEFAULT_AUTO_CONSOLIDATE,
  readConfig,
  savingOff,
  setSaving,
  writeConfig,
} from './config.js';
import {
  applyCompaction,
  auditPersona,
  compactPersona,
  formatAudit,
  formatCompaction,
  readPersonaSource,
  writeCandidate,
} from './compact.js';
import {
  WEEK_MS,
  consolidate,
  consolidateLocked,
  consolidationAgent,
  consolidationDue,
  consolidationPolicyKey,
  lastConsolidationInfo,
  prepareConsolidation,
  readConsolidated,
  validateConsolidateAgent,
} from './consolidate.js';
import { readSyncMode, recordPendingConsolidation } from '../sync/vault.js';
import {
  ANNOUNCE_CHARS,
  announceSave,
  kindLabel,
  refreshAfterWrite,
  shorten,
  taskContext,
  writerSource,
} from './context.js';
import {
  defaultExtractDeps,
  extractEntry,
  formatRun,
  modelFor,
  runWorker,
} from './extract.js';
import {
  PERSONA_FILE,
  guardLine,
  languageHint,
  listPresets,
  PERSONA_KEYS,
  agentPersonaFile,
  agentPersonalization,
  listAgentPersonas,
  normalizePersonalization,
  personaFromMarkdown,
  personaMarkdown,
  personaWarnings,
  readAgentPersona,
  readPersonalization,
  storedPersona,
  syncPersonaFile,
  readPreset,
  renderPersonalization,
  writePersonalization,
} from './personalize.js';
import {
  agentSide,
  appendInbox,
  clearInbox,
  enqueue,
  readInbox,
  readJournal,
  readOpen,
  readQueue,
  registerOpen,
  workerRunning,
} from './queue.js';
import { looksLikeInstruction } from './instructions.js';
import { RECALL_LIMIT, loadIndex, noteLabels, recall } from './recall.js';
import { takeSnapshot } from './snapshot.js';
import { formatUndo, undoLast } from './undo.js';
import {
  AGENTS_LOCAL_FILE,
  CLAUDE_LOCAL_FILE,
  CORE_BUDGET,
  INSTRUCTIONS_FILE,
  hasLegacyCore,
  initLocal,
  renderStored,
} from './render.js';
import { mainCheckout, repoIdentity } from './repo.js';
import {
  MemoryError,
  SCOPES,
  TYPES,
  addNote,
  assertNoSecrets,
  checkNote,
  deleteNote,
  isStale,
  loadNotes,
  memoryDir,
  normalizeInput,
  noteHistory,
  readLog,
  readUsage,
  restoreNote,
  setPinned,
  updateNote,
} from './store.js';

export const HELP = `Usage: pnpm memory [command] [options]

Status
  status                        (the default) Notes, core block size, personalization,
                                saving on/off, warnings
  init                          Create memory/ and memory/instructions.md (idempotent); moves
                                an older AGENTS.local.md's instructions there and the old
                                AGENTS.local.md and CLAUDE.local.md to tasks/.trash/;
                                applies memory/persona.md when you keep one
  core [--for ${PERSONA_KEYS.join('|')}]
                                Print the block the memory hook injects at session start
                                (instructions, one persona, memory); --for shows the block
                                that agent gets with its own persona

Save and change
  add "<text>" --scope user|machine|repo --type preference|fact|howto|episode
      [--repo <name|path>] [--tags a,b] [--cue "<phrase>"]… [--trigger "<pattern>"]…
      [--trigger-mode inject|block] [--pin] [--force]
                                Save a note and print its id. Secrets are refused; a
                                near-duplicate is merged into the old note. A repo note
                                defaults to the current repository (the task's --repo, else
                                this folder). --force saves while saving is off
  edit <id> ["<text>"] [--tags a,b] [--cue "…"]… [--trigger "…"]…
      [--trigger-mode inject|block] [--type …] [--scope …] [--repo …]
                                Change a note (--tags, --cue, and --trigger replace the old lists)
  rm <id> -m "why"              Delete a note (it stays in the journal)
  pin <id> · unpin <id>         Pinned notes are in every session's core block
  check <id>                    Mark a note confirmed today (no longer stale)
  restore <id>                  Bring an archived note back into active recall

Find
  recall "<query>" [--scope …] [--repo …] [--limit N] [--failure] [--archived]
                                Search like the hooks do (--archived searches archived notes)
  list [--scope …] [--type …] [--repo …] [--pinned] [--stale] [--all]
                                Browse notes (--all includes deleted ones)
  show <id>                     A note with its source and history
  history [--grep "…"] [--limit N]
                                The journal of changes, oldest first (default: the last 20)

Extraction and consolidation
  extract [<session>] [--dry-run] [--force]
                                Extract notes from the queued sessions now (the worker
                                normally does this in the background). <session> extracts
                                a session that is still open; --dry-run prints what would
                                be sent to the model and changes nothing; --force overrides
                                the selected agent's auto-extraction policy once
  inbox [--reset]               Changes extraction held back for you to review (they read
                                like instructions); --reset clears the list
  consolidate [--agent ${CALL_AGENTS.join('|')}] [--dry-run] [--force] [--allow-cross-side]
                                Tidy the notes and rewrite the profile now (normally weekly,
                                in the background; never while saving is off, --force
                                overrides for a manual run). Auto-consolidation defaults on
                                for claude/codex/dsh and off for agy/dscc (pnpm memory set
                                --auto-consolidate <agent>=on|off). When off, --allow-cross-side
                                or --force overrides once (--dry-run always previews without
                                sending). --agent selects the CLI for a manual run (other
                                harnesses cannot pass --agent agy)
  undo [--dry-run]              Revert the last extraction, consolidation, import, or persona
                                compaction (notes saved since are kept)

Move or back up (an explicit step; nothing is synced)
  export [--include memory,personalization,tasks,resources] [--tasks a,b] [--out <file>]
      [--allow-secrets]           Write a .tar.gz with a checksummed manifest (default:
                                memory,personalization to memory-export-<yymmdd>.tar.gz).
                                --tasks requires tasks in --include.
                                Files that look like they hold secrets stop the export
  import <file> [--include …] [--dry-run] [--replace]
                                Validate the archive (paths, links, checksums) before
                                anything is written, then merge: new ids, other machines'
                                notes unchecked, duplicates skipped, your settings, tasks,
                                and resources kept. --replace takes over the store and
                                settings; a snapshot is taken first

Settings
  personalize --show            Show the saved settings and whether they apply (the default)
  personalize --presets         List the available presets
  personalize [--preset <name>] [--call-me …] [--about-me …] [--language …]
      [--persona … | --persona-file <file.md>] [--tone <text|preset>] [--traits a,b]
      [--extra …] [--guard ja|zh|off] [--reset]
                                Set how agents talk to you in conversations. An empty
                                value clears a field. --guard turns on the Stop-time
                                language guard for Japanese or Chinese (Claude Code and
                                Codex): a reply mostly in another script is sent back
                                once for a rewrite. --persona-file reads the
                                persona from markdown (comments and heading marks
                                dropped; the same 1,500-character limit). Keep the
                                persona in memory/persona.md instead and pnpm memory init
                                (or workspace:setup) applies your edits; persona changes
                                here and by import rewrite it
  personalize [--persona … | --persona-file <file.md>] --compact [--dry-run]
      [--agent ${CALL_AGENTS.join('|')}] Shorten the persona to fit, then audit it in a fresh context.
                                --dry-run writes only memory/persona.candidate.md
  personalize [--persona … | --persona-file <file.md>] --audit [--agent ${CALL_AGENTS.join('|')}]
                                Check the persona without changing it. Both commands default
                                to the memory agent (pnpm memory set --extract-agent), else
                                the session's own CLI, else Claude, and use
                                memory/persona.md or the stored persona when no source
                                flag is given. --agent codex requires zero configured
                                MCP servers
  personalize --for ${PERSONA_KEYS.join('|')} [--show | --reset]
      [--persona … | --persona-file <file.md>] [--compact [--dry-run] | --audit]
                                One persona per agent (ds: dsh and dscc; KYOTEN_AGENT,
                                else the hook's harness), kept in
                                memory/persona.<agent>.md, with the same limit, audit,
                                and --agent as the default persona. The
                                other settings stay the default ones; an agent without a
                                file uses the default persona. --reset removes the file
                                (a snapshot and tasks/.trash keep it; pnpm memory undo
                                restores it). Pausing personalization (--off) wins
  personalize --off | --on      Pause or resume applying saved personalization across sessions.
                                A new session loads the full settings after --on
  set [--extract-agent ${CALL_AGENTS.join('|')}|default] [--extract-model <model>|default]
      [--budget <characters>|default]
      [--auto-consolidate <${CONSOLIDATE_AGENTS.join('|')}>=on|off|default]…
      [--auto-extract <${CONSOLIDATE_AGENTS.join('|')}>=on|off|default]…
                                Memory jobs use the session's CLI by default, with Haiku on
                                Claude/dscc. Also sets the core budget and per-agent policies.
                                Auto-consolidation defaults off for agy/dscc and on elsewhere.
                                --auto-extract defaults to off for agy and on elsewhere;
                                either policy accepts default to reset all five settings
  off [--session] · on [--session]
                                Pause automatic saving everywhere, or for this session
                                (incognito); recall still works

Options
  --message <text>, -m <text>   Reason for rm
  --json                       Machine-readable output
  --help, -h                   Show this help (also pnpm memory help)`;

const VALUE_FLAGS = {
  '--scope': 'scope',
  '--repo': 'repo',
  '--type': 'type',
  '--tags': 'tags',
  '--cue': 'cues',
  '--trigger': 'triggers',
  '--trigger-mode': 'triggerMode',
  '--limit': 'limit',
  '--grep': 'grep',
  '--message': 'message',
  '-m': 'message',
  '--preset': 'preset',
  '--call-me': 'callMe',
  '--about-me': 'aboutMe',
  '--language': 'language',
  '--persona': 'persona',
  '--persona-file': 'personaFile',
  '--agent': 'agent',
  '--for': 'for',
  '--tone': 'tone',
  '--traits': 'traits',
  '--extra': 'extra',
  '--guard': 'guard',
  '--extract-model': 'extractModel',
  '--extract-agent': 'extractAgent',
  '--budget': 'budget',
  '--auto-consolidate': 'autoConsolidate',
  '--auto-extract': 'autoExtract',
  '--include': 'include',
  '--tasks': 'tasks',
  '--out': 'out',
};
const REPEATABLE = new Set([
  'cues',
  'triggers',
  'autoConsolidate',
  'autoExtract',
]);
const PERSONALIZATION_TOGGLE_FLAG = /^--(?:on|off)(?:=|$)/;
const BOOLEAN_FLAGS = {
  '--pin': 'pin',
  '--force': 'force',
  '--failure': 'failure',
  '--pinned': 'pinned',
  '--stale': 'stale',
  '--all': 'all',
  '--archived': 'archived',
  '--reset': 'reset',
  '--show': 'show',
  '--presets': 'presets',
  '--on': 'on',
  '--off': 'off',
  '--compact': 'compact',
  '--audit': 'audit',
  '--session': 'session',
  '--dry-run': 'dryRun',
  '--allow-secrets': 'allowSecrets',
  '--allow-cross-side': 'allowCrossSide',
  '--replace': 'replace',
  '--json': 'json',
  '--help': 'help',
  '-h': 'help',
};
/** Personalization fields settable by flag, in display order. */
const FIELD_FLAGS = /** @type {const} */ ([
  'callMe',
  'aboutMe',
  'language',
  'persona',
  'tone',
  'traits',
  'extra',
  'guard',
]);

const LIST_CHARS = 100;
const HISTORY_CHARS = 80;
const MAX_RECALL = 20;
const HISTORY_LIMIT = 20;
const MAX_HISTORY = 1000;
const FIRST_NOTE =
  'pnpm memory add "<text>" --scope user|machine|repo --type preference|fact|howto|episode';

/**
 * @typedef {{
 *   positionals: string[],
 *   scope?: string, repo?: string, type?: string, tags?: string, limit?: string,
 *   grep?: string, message?: string, preset?: string, callMe?: string,
 *   aboutMe?: string, language?: string, persona?: string, tone?: string,
 *   traits?: string, extra?: string, guard?: string, extractModel?: string, extractAgent?: string, budget?: string,
 *   include?: string, tasks?: string, out?: string, personaFile?: string, agent?: string, for?: string,
 *   triggers: string[],
 *   cues: string[],
 *   autoConsolidate: string[], autoExtract: string[],
 *   triggerMode?: string,
 *   pin: boolean, force: boolean, failure: boolean, pinned: boolean,
 *   stale: boolean, all: boolean, archived: boolean, reset: boolean, show: boolean,
 *   presets: boolean, on?: boolean, off?: boolean, compact: boolean, audit: boolean,
 *   session: boolean, dryRun: boolean,
 *   allowSecrets: boolean, allowCrossSide: boolean, replace: boolean, json: boolean, help: boolean,
 * }} Options
 *
 * @typedef {{
 *   rootDir: string,
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   now: () => Date,
 *   log: (message: string) => void,
 *   runAgent: typeof runAgent,
 *   machine: string,
 * }} Deps
 *
 * @typedef {import('./store.js').Note} Note
 * @typedef {import('./store.js').Op} Op
 * @typedef {import('./store.js').Source} Source
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const options = {
    positionals: [],
    triggers: [],
    cues: [],
    autoConsolidate: [],
    autoExtract: [],
    pin: false,
    force: false,
    failure: false,
    pinned: false,
    stale: false,
    all: false,
    archived: false,
    reset: false,
    show: false,
    presets: false,
    compact: false,
    audit: false,
    session: false,
    dryRun: false,
    allowSecrets: false,
    allowCrossSide: false,
    replace: false,
    json: false,
    help: false,
  };
  const record = /** @type {Record<string, unknown>} */ (options);
  let optionBeforeToggle = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (Object.hasOwn(VALUE_FLAGS, flag)) {
      const key = VALUE_FLAGS[/** @type {keyof typeof VALUE_FLAGS} */ (flag)];
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) throw new Error(`${flag} needs a value`);
      if (eq === -1 && PERSONALIZATION_TOGGLE_FLAG.test(value)) {
        optionBeforeToggle = flag;
      }
      if (REPEATABLE.has(key))
        /** @type {string[]} */ (record[key]).push(value);
      else record[key] = value;
    } else if (Object.hasOwn(BOOLEAN_FLAGS, flag)) {
      const key =
        BOOLEAN_FLAGS[/** @type {keyof typeof BOOLEAN_FLAGS} */ (flag)];
      if (
        eq !== -1 &&
        (key === 'on' ||
          key === 'off' ||
          key === 'allowCrossSide' ||
          key === 'force')
      ) {
        throw new Error(`${flag} does not take a value`);
      }
      record[key] = true;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown option: ${arg} (see pnpm memory help)`);
    } else {
      options.positionals.push(arg);
    }
  }
  if (optionBeforeToggle && options.positionals[0] === 'personalize') {
    throw new Error(
      `${optionBeforeToggle} needs a value before --on or --off. Use ${optionBeforeToggle}=<value> for literal flag text.`
    );
  }
  return options;
}

/**
 * @param {Partial<Deps>} [overrides]
 * @returns {Deps}
 */
export function defaultDeps(overrides = {}) {
  const env = overrides.env ?? process.env;
  return {
    // Worktrees (pnpm loop, swarm) share the main checkout's store.
    rootDir: mainCheckout(ROOT_DIR),
    // pnpm runs scripts from the workspace root; INIT_CWD is where it ran.
    cwd: env.INIT_CWD ?? process.cwd(),
    env,
    now: () => new Date(),
    log: console.log,
    runAgent,
    machine: os.hostname(),
    ...overrides,
  };
}

/** @param {Deps} deps */
const dirOf = (deps) => memoryDir(deps.rootDir);

/**
 * @param {number} n
 * @param {string} word
 */
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * A comma list (`,`, `、`, or `，`), trimmed, without empty items.
 *
 * @param {string} value
 */
const splitList = (value) =>
  value
    .split(/[,、，]/)
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * @param {string} text
 * @param {string[]} warnings
 */
const withWarnings = (text, warnings) =>
  [text, ...warnings.map((warning) => `Warning: ${warning}`)].join('\n');

/**
 * @typedef {import('./config.js').MemoryConfig} MemoryConfig
 * @param {Deps} deps
 * @param {(config: MemoryConfig) => MemoryConfig} change
 * @param {{ refresh?: boolean }} [options]
 */
function changeConfig(deps, change, { refresh = false } = {}) {
  const dir = dirOf(deps);
  fs.mkdirSync(dir, { recursive: true });
  return withLock(
    dir,
    () => {
      const config = writeConfig(dir, change(readConfig(dir)));
      const warnings = refresh
        ? refreshAfterWrite(deps.rootDir, { lockHeld: true })
        : [];
      return { config, warnings };
    },
    { label: 'Memory' }
  );
}

/**
 * The rendered settings, then the language hint when it applies ('' without
 * settings).
 *
 * @param {import('./personalize.js').Personalization} settings
 */
const withHint = (settings) =>
  [renderPersonalization(settings), languageHint(settings), guardLine(settings)]
    .filter(Boolean)
    .join('\n\n');

/** @param {string[]} problems */
const badLines = (problems) =>
  `the log has ${plural(problems.length, 'bad line')}: ${problems.join('; ')}`;

/**
 * @param {Deps} deps
 * @param {Options} options
 * @param {unknown} json
 * @param {string} text
 */
function output(deps, options, json, text) {
  deps.log(options.json ? JSON.stringify(json, null, 2) : text);
}

/** @param {Options} options */
function checkPersonaOptions(options) {
  if (options.on || options.off) {
    const {
      on,
      off,
      json: _json,
      positionals,
      triggers,
      cues,
      autoConsolidate: _autoConsolidate,
      autoExtract: _autoExtract,
      ...other
    } = options;
    if (on && off) {
      throw new Error('Use one of --on and --off.');
    }
    if (
      positionals.length !== 1 ||
      triggers.length > 0 ||
      cues.length > 0 ||
      Object.values(other).some((value) => value !== false)
    ) {
      throw new Error('Use --on or --off by itself, with optional --json.');
    }
    return;
  }
  if (options.for !== undefined) {
    if (!PERSONA_KEYS.includes(/** @type {any} */ (options.for))) {
      throw new Error(
        `--for takes one of ${PERSONA_KEYS.join(', ')} (got "${options.for}").`
      );
    }
    if (
      options.presets ||
      options.preset !== undefined ||
      FIELD_FLAGS.some((key) => key !== 'persona' && options[key] !== undefined)
    ) {
      throw new Error(
        '--for sets only the persona. Run personalize without --for to change other settings.'
      );
    }
    if (
      options.reset &&
      (options.persona !== undefined ||
        options.personaFile !== undefined ||
        options.show)
    ) {
      throw new Error('Use --for --reset by itself.');
    }
  }
  if (options.compact && options.audit) {
    throw new Error('Use one of --compact and --audit.');
  }
  if (options.dryRun && !options.compact) {
    throw new Error('--dry-run requires --compact on personalize.');
  }
  const job = options.compact || options.audit;
  if (options.agent !== undefined && !job) {
    throw new Error('--agent requires --compact or --audit on personalize.');
  }
  if (
    job &&
    (options.reset ||
      options.presets ||
      options.show ||
      options.preset !== undefined ||
      FIELD_FLAGS.some(
        (key) => key !== 'persona' && options[key] !== undefined
      ))
  ) {
    throw new Error(
      'Use --compact or --audit on the persona only. Run personalize to change or show other settings separately.'
    );
  }
}

/** @param {string | null} agent */
function agentLine(agent) {
  return `Memory agent: ${agent ?? "the session's own CLI"}`;
}

/** @param {import('./config.js').AutoConsolidateConfig} autoConsolidate */
function autoPolicyLine(autoConsolidate, label = 'Auto-consolidation') {
  return `${label}: ${CONSOLIDATE_AGENTS.map(
    (agent) => `${agent} ${autoConsolidate[agent] ? 'on' : 'off'}`
  ).join(', ')}`;
}

/**
 * Parse repeatable `--auto-consolidate` flags (`default` or `<agent>=on|off|default`).
 *
 * @param {string[]} values
 * @param {import('./config.js').AutoConsolidateConfig} current
 * @returns {import('./config.js').AutoConsolidateConfig}
 */
function parseAutoPolicy(values, current, flag = '--auto-consolidate') {
  const defaults =
    flag === '--auto-extract' ? DEFAULT_AUTO_EXTRACT : DEFAULT_AUTO_CONSOLIDATE;
  const next = { ...current };
  for (const raw of values) {
    if (raw === 'default') {
      Object.assign(next, defaults);
      continue;
    }
    const eq = raw.indexOf('=');
    const agent = eq === -1 ? '' : raw.slice(0, eq);
    const mode = eq === -1 ? '' : raw.slice(eq + 1);
    if (
      !CONSOLIDATE_AGENTS.includes(/** @type {any} */ (agent)) ||
      (mode !== 'on' && mode !== 'off' && mode !== 'default')
    ) {
      throw new Error(
        `Invalid ${flag} value ${JSON.stringify(raw)}: use <${CONSOLIDATE_AGENTS.join('|')}>=on|off|default, or default.`
      );
    }
    const key = /** @type {import('./config.js').ConsolidateAgent} */ (agent);
    next[key] = mode === 'default' ? defaults[key] : mode === 'on';
  }
  return next;
}

/**
 * @param {Options} options
 * @param {Deps} deps
 * @param {import('./personalize.js').PersonaKey} [key] a kyoten agent's persona file instead of the default persona
 */
function runPersonaJob(options, deps, key) {
  const dir = dirOf(deps);
  const settings = readPersonalization(dir);
  const file = path.join(dir, key ? agentPersonaFile(key) : PERSONA_FILE);
  const markdown = fs.existsSync(file) ? readPersonaSource(file) : null;
  const persona =
    options.persona ??
    (personaFromMarkdown(markdown ?? '') ||
      (key ? '' : (settings.persona ?? '')));
  const config = readConfig(dir);
  const agent =
    options.agent ??
    config.extractAgent ??
    sessionHarness(deps.env) ??
    'claude';
  const model = modelFor({
    agent,
    configured: config.extractAgent,
    extractModel: config.extractModel,
    ownModel: null,
  });
  const job = {
    persona,
    settings,
    agent,
    model,
    deps: { ...deps, tmpdir: os.tmpdir },
  };
  if (options.audit) {
    const result = auditPersona(job);
    output(deps, options, result, formatAudit(result));
    return result.blocked ? 1 : 0;
  }
  const result = compactPersona(job);
  const now = deps.now();
  let snapshot = null;
  let candidate = null;
  let warnings = /** @type {string[]} */ ([]);
  if (result.blocked || options.dryRun) {
    candidate = writeCandidate(deps.rootDir, { ...result, now, key });
  } else {
    ({ snapshot, warnings } = applyCompaction(deps.rootDir, {
      ...job,
      key,
      markdown,
      persona: result.persona,
      before: result.before,
      now,
    }));
  }
  const report = formatCompaction(result, { snapshot, candidate, key });
  output(
    deps,
    options,
    { ...result, snapshot, candidate, warnings },
    withWarnings(report, warnings)
  );
  return result.blocked ? 1 : 0;
}

/**
 * The command to retry with --compact, when the file name is safe to paste
 * unquoted. A `~` is safe only after the first character (Windows short
 * names like `RUNNER~1`): a shell expands a leading one.
 *
 * @param {Options} options
 */
function compactFix(options) {
  const file = options.personaFile;
  const target = options.for === undefined ? '' : ` --for ${options.for}`;
  if (file && /^[a-zA-Z0-9_./:\\-][a-zA-Z0-9_./:\\~-]*$/.test(file)) {
    return `pnpm memory personalize${target} --persona-file ${file} --compact`;
  }
  return 'add --compact to the same command (with only the persona input)';
}

/**
 * `personalize --for <agent>`: show, set, compact/audit, or reset one agent's
 * persona file (memory/persona.<agent>.md). The other settings stay the
 * default ones, so every check is the default persona's.
 *
 * @param {Options} options
 * @param {Deps} deps
 * @returns {number}
 */
function personalizeAgent(options, deps) {
  const dir = dirOf(deps);
  const key = /** @type {import('./personalize.js').PersonaKey} */ (
    options.for
  );
  const name = agentPersonaFile(key);
  const file = path.join(dir, name);
  if (options.compact || options.audit)
    return runPersonaJob(options, deps, key);
  if (options.reset) {
    if (!fs.existsSync(file)) {
      output(
        deps,
        options,
        { for: key, removed: false },
        `No ${key} persona (memory/${name}); nothing to reset.`
      );
      return 0;
    }
    return withLock(
      dir,
      () => {
        const now = deps.now();
        const snapshot = takeSnapshot(deps.rootDir, {
          reason: `persona-${key}`,
          detail: `reset the ${key} persona`,
          now,
        }).id;
        const { batch } = trashPaths({
          rootDir: deps.rootDir,
          scopes: [deps.rootDir],
          paths: [file],
          cwd: deps.rootDir,
          now,
        });
        output(
          deps,
          options,
          { for: key, removed: true, snapshot, trash: batch },
          `Removed the ${key} persona: the agents of "${key}" use the default persona again.\nKept in the trash (${batch}) and in snapshot ${snapshot}. Undo: pnpm memory undo`
        );
        return 0;
      },
      { label: 'Memory' }
    );
  }
  if (options.persona !== undefined) {
    const persona = options.persona.trim();
    if (!persona) {
      throw new Error(
        `An empty persona. Remove the ${key} persona with: pnpm memory personalize --for ${key} --reset`
      );
    }
    fs.mkdirSync(dir, { recursive: true });
    return withLock(
      dir,
      () => {
        let written;
        try {
          written = normalizePersonalization({
            ...readPersonalization(dir),
            persona,
          });
        } catch (error) {
          if (error instanceof MemoryError && error.code === 'budget') {
            throw new MemoryError(
              'budget',
              `${error.message}\nFix: ${compactFix(options)} (a clean-context agent shortens and audits it)`
            );
          }
          throw error;
        }
        const text = /** @type {string} */ (written.persona);
        writeFileAtomic(file, personaMarkdown(readIfExists(file), text));
        const warnings = personaWarnings(text);
        output(
          deps,
          options,
          { for: key, settings: written, warnings },
          withWarnings(
            `Saved the ${key} persona (memory/${name}). New sessions of its agents load it.\n\n${withHint(written)}`,
            warnings
          )
        );
        return 0;
      },
      { label: 'Memory' }
    );
  }
  const persona = readAgentPersona(dir, key);
  const { personalizationEnabled: enabled } = readConfig(dir);
  if (persona === null) {
    output(
      deps,
      options,
      { for: key, enabled, persona: null },
      `No ${key} persona: its agents use the default persona. Set one: pnpm memory personalize --for ${key} --persona "…"`
    );
    return 0;
  }
  const settings = normalizePersonalization({
    ...readPersonalization(dir),
    persona,
  });
  output(
    deps,
    options,
    { for: key, enabled, settings },
    `The ${key} persona (memory/${name}). Personalization is ${enabled ? 'on' : 'off'}.\n\n${withHint(settings)}`
  );
  return 0;
}

/**
 * @param {Note} note
 * @param {Date} now
 */
const headLabels = (note, now) =>
  [noteLabels(note, now), ...(note.pinned ? ['pinned'] : [])].join(', ');

/**
 * `2026-11-20 14:03` in local time; the input when it is not a time.
 *
 * @param {string} iso
 */
function localTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * One held change in the inbox: time, op, id, what, and why it was held.
 *
 * @param {Record<string, any>} item
 */
function heldLine(item) {
  const id = typeof item.id === 'string' ? ` ${item.id}` : '';
  const what =
    item.note?.text ??
    item.why ??
    item.changes?.text ??
    JSON.stringify(item.changes);
  return `- ${localTime(String(item.at))} ${item.op}${id}: ${what} (${item.reason})`;
}

/**
 * One journal line: time, op, id, and what changed.
 *
 * @param {Op} op
 */
function historyLine(op) {
  const time = typeof op.at === 'string' ? localTime(op.at) : '?';
  const id = (op.op === 'add' ? op.note?.id : op.id) ?? '?';
  const name = op.op === 'pin' && op.pinned !== true ? 'unpin' : op.op;
  const head = `- ${time} ${name} ${id}`;
  if (op.op === 'add' && op.note) {
    const note = /** @type {any} */ (op.note);
    return `${head} (${kindLabel(note)}): ${shorten(String(note.text), HISTORY_CHARS)}`;
  }
  if (op.op === 'update' && op.set)
    return `${head}: ${Object.keys(op.set).join(', ')}`;
  if (op.op === 'delete' && op.why) return `${head}: ${op.why}`;
  return head;
}

/**
 * A --repo value: a path (it has a slash, or starts with . or ~) names the
 * repository there; anything else is the name itself.
 *
 * @param {Deps} deps
 * @param {string} value
 * @returns {{ name: string, hash: string | null }}
 */
function repoArgIdentity(deps, value) {
  if (!/[\\/]/.test(value) && !/^[.~]/.test(value)) {
    return { name: value, hash: null };
  }
  const home = /^~(?=$|[\\/])/.test(value);
  const dir = path.resolve(
    deps.cwd,
    home ? path.join(os.homedir(), value.slice(1)) : value
  );
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--repo ${value}: no such folder (${dir}).`);
  }
  const identity = repoIdentity(dir);
  if (!identity) {
    throw new Error(
      `--repo ${value}: ${dir} is not in a git repository.\nFix: pass the repository's name, or a folder inside it`
    );
  }
  return identity;
}

/**
 * @param {Deps} deps
 * @param {string} value
 * @returns {string}
 */
function repoArg(deps, value) {
  return repoArgIdentity(deps, value).name;
}

/**
 * The repo (and optional remote hash) of a note being written with `scope`:
 * --repo when given (the store refuses it for other scopes), the current
 * repository for a repo note, else `{ repo: null, repoHash: null }`.
 *
 * @param {Deps} deps
 * @param {Options} options
 * @param {string} scope
 * @returns {{ repo: string | null, repoHash: string | null }}
 */
function noteRepoIdentity(deps, options, scope) {
  if (options.repo !== undefined) {
    const id = repoArgIdentity(deps, options.repo);
    return { repo: id.name, repoHash: id.hash };
  }
  if (scope !== 'repo') return { repo: null, repoHash: null };
  const ctx = taskContext({
    rootDir: deps.rootDir,
    session: sessionFromEnv(deps.env),
    cwd: deps.cwd,
  });
  if (!ctx.repo) {
    throw new Error(
      'Not in a git repository, so the repo is unknown.\nFix: add --repo <name> (or a path to the repository)'
    );
  }
  return { repo: ctx.repo, repoHash: ctx.repoHash };
}

/**
 * @param {string | undefined} value
 * @param {readonly string[]} allowed
 * @param {string} label
 * @returns {string | undefined}
 */
function oneOf(value, allowed, label) {
  if (value !== undefined && !allowed.includes(value)) {
    throw new Error(
      `Unknown ${label} "${value}"; use one of: ${allowed.join(', ')}.`
    );
  }
  return value;
}

/**
 * @param {string | undefined} value
 * @param {number} fallback
 * @param {number} max
 */
function parseLimit(value, fallback, max) {
  if (value === undefined) return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : 0;
  if (n < 1 || n > max) {
    throw new Error(`--limit must be a whole number from 1 to ${max}.`);
  }
  return n;
}

/**
 * @param {Options} options
 * @param {string} command
 * @param {string} [hint]
 */
function needId(options, command, hint = '') {
  const id = options.positionals[1];
  if (!id)
    throw new Error(`Give a note id: pnpm memory ${command} <id>${hint}`);
  return id;
}

/** @param {Deps} deps */
function needSession(deps) {
  const session = sessionFromEnv(deps.env);
  if (!session) {
    throw new Error(
      'No session id: set TASK_SESSION, or run this inside Claude Code.'
    );
  }
  return session;
}

/**
 * Print a changed note with the refresh warnings.
 *
 * @param {Deps} deps
 * @param {Options} options
 * @param {Note} note
 * @param {string} text
 */
function reportChange(deps, options, note, text) {
  const warnings = refreshAfterWrite(deps.rootDir);
  output(deps, options, { note, warnings }, withWarnings(text, warnings));
  return 0;
}

/** @type {Record<string, (options: Options, deps: Deps) => number>} */
export const COMMANDS = {
  help(_options, deps) {
    deps.log(HELP);
    return 0;
  },

  extract(options, deps) {
    const dir = dirOf(deps);
    if (!fs.existsSync(dir)) {
      throw new Error('Memory is not set up. Fix: pnpm memory init');
    }
    const extractDeps = defaultExtractDeps({
      rootDir: deps.rootDir,
      env: deps.env,
      now: deps.now,
      runAgent: deps.runAgent,
      dryRun: options.dryRun,
    });
    const session = options.positionals[1];
    extractDeps.force = options.force;
    extractDeps.forceSession = session;
    let entries = readQueue(dir);
    if (session !== undefined) {
      if (!SESSION_ID_RE.test(session)) {
        throw new Error(`Invalid session id "${session}".`);
      }
      const open = readOpen(dir).find((item) => item.session === session);
      const known =
        open ?? entries.find((item) => item.session === session) ?? null;
      if (!known) {
        throw new Error(
          `No transcript is known for session ${session}: only Claude Code sessions that started after pnpm memory init are recorded (pnpm memory status).`
        );
      }
      entries = [known];
      if (!options.dryRun) {
        enqueue(dir, { ...known, at: deps.now().toISOString() });
        // Still running: keep it open, so its end (or a crash) is caught.
        if (open) registerOpen(dir, open);
      }
    }
    const runs = options.dryRun
      ? entries.map((item) => extractEntry(item, extractDeps))
      : runWorker(extractDeps);
    if (runs === null) {
      output(
        deps,
        options,
        { running: true, runs: [] },
        'An extraction is already running; it will take the queue.'
      );
      return 0;
    }
    output(
      deps,
      options,
      { runs },
      runs.length === 0
        ? 'Nothing to extract: the queue is empty.'
        : runs.flatMap((run) => formatRun(run)).join('\n')
    );
    return runs.some((run) => run.status === 'failed') ? 1 : 0;
  },

  export(options, deps) {
    const parts = parseParts(options.include);
    const tasks = options.tasks === undefined ? [] : splitList(options.tasks);
    if (tasks.length > 0 && !parts.includes('tasks')) {
      throw new Error(
        '--tasks needs the tasks part. Fix: --include memory,personalization,tasks'
      );
    }
    const now = deps.now();
    const day = `${String(now.getFullYear()).slice(2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const out = path.resolve(
      deps.cwd,
      options.out ?? `memory-export-${day}.tar.gz`
    );
    const result = exportArchive(deps.rootDir, {
      parts,
      tasks,
      out,
      allowSecrets: options.allowSecrets,
      now,
      machine: deps.machine,
    });
    output(deps, options, result, formatExport(result, deps.cwd).join('\n'));
    return 0;
  },

  import(options, deps) {
    const file = options.positionals[1];
    if (!file) {
      throw new Error(
        'Name the archive: pnpm memory import <file> [--dry-run]'
      );
    }
    const archive = readArchive(path.resolve(deps.cwd, file));
    const include =
      options.include === undefined ? null : parseParts(options.include);
    const plan = planImport(deps.rootDir, archive, {
      include,
      replace: options.replace,
    });
    const result = options.dryRun
      ? null
      : applyImport(deps.rootDir, archive, plan, {
          now: deps.now(),
          detail: path.basename(file),
          replace: options.replace,
        });
    const { files: _files, ...manifest } = archive.manifest;
    output(
      deps,
      options,
      {
        manifest,
        plan: {
          ...plan,
          notes: plan.notes && { ...plan.notes, add: plan.notes.add.length },
          instructionsText: undefined,
        },
        result,
      },
      formatImport({ file, manifest: archive.manifest, plan, result }).join(
        '\n'
      )
    );
    return 0;
  },

  consolidate(options, deps) {
    if (options.positionals.length > 1) {
      throw new Error('consolidate does not take positional arguments.');
    }
    if (options.agent !== undefined) {
      validateConsolidateAgent(options.agent);
    }
    if (!fs.existsSync(dirOf(deps))) {
      throw new Error('Memory is not set up. Fix: pnpm memory init');
    }
    const off = savingOff(readConfig(dirOf(deps)), sessionFromEnv(deps.env));
    if (off && !options.force && !options.dryRun) {
      throw new Error(
        `Saving to memory is off ${off === 'global' ? 'everywhere' : 'for this session'}, so the notes were not sent to a model.\nFix: pnpm memory on — or add --force if the user asked to consolidate now`
      );
    }
    const syncMode = readSyncMode(deps.rootDir);
    const last = lastConsolidationInfo(deps.rootDir);
    const now = deps.now();
    /** @type {string[]} */
    const warnings = [];
    if (syncMode === 'receive') {
      warnings.push(
        'Warning: This machine is in receive-only sync mode; consolidation changes will stay on this machine.'
      );
    }
    if (last.at && now.getTime() - Date.parse(last.at) < WEEK_MS) {
      const days = Math.max(
        0,
        Math.floor((now.getTime() - Date.parse(last.at)) / 86_400_000)
      );
      const where = last.machine ? ` on ${last.machine}` : '';
      warnings.push(
        `Warning: Last consolidation ran ${localTime(last.at)}${where} (${days} day(s) ago); running anyway.`
      );
    }
    const extractDeps = defaultExtractDeps({
      rootDir: deps.rootDir,
      env: deps.env,
      now: deps.now,
      runAgent: deps.runAgent,
      dryRun: options.dryRun,
      force: options.force,
      allowCrossSide: options.allowCrossSide,
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
    });
    const run = options.dryRun
      ? consolidate(extractDeps)
      : consolidateLocked(extractDeps);
    if (run === null) {
      output(
        deps,
        options,
        { running: true },
        'An extraction or consolidation is already running; try again in a moment.'
      );
      return 0;
    }
    if (
      !options.dryRun &&
      syncMode === 'full' &&
      (run.status === 'consolidated' || run.status === 'nothing') &&
      typeof run.at === 'string'
    ) {
      recordPendingConsolidation(deps.rootDir, run.at);
    }
    output(
      deps,
      options,
      warnings.length > 0 ? { run, warnings } : { run },
      [...warnings, ...formatRun(run, options)].join('\n')
    );
    return run.status === 'failed' || run.policy === 'ambiguous-harness'
      ? 1
      : 0;
  },

  undo(options, deps) {
    const result = undoLast(deps.rootDir, {
      now: deps.now(),
      dryRun: options.dryRun,
    });
    output(
      deps,
      options,
      { undone: result && { ...result, log: undefined } },
      formatUndo(result).join('\n')
    );
    return 0;
  },

  inbox(options, deps) {
    const dir = dirOf(deps);
    const items = readInbox(dir);
    if (options.reset) {
      clearInbox(dir);
      output(
        deps,
        options,
        { cleared: items.length },
        `Cleared ${plural(items.length, 'held change')} from the inbox.`
      );
      return 0;
    }
    output(
      deps,
      options,
      { items },
      items.length === 0
        ? 'The inbox is empty: extraction held nothing back.'
        : [
            `${plural(items.length, 'change')} held for review (save one yourself with pnpm memory add, edit, or rm; clear the list with pnpm memory inbox --reset):`,
            ...items.map(heldLine),
          ].join('\n')
    );
    return 0;
  },

  status(options, deps) {
    const dir = dirOf(deps);
    const now = deps.now();
    const { notes, problems } = loadNotes(dir);
    const active = notes.filter((note) => note.status === 'active');
    const counts = {
      active: active.length,
      scopes: Object.fromEntries(
        SCOPES.map((scope) => [
          scope,
          active.filter((note) => note.scope === scope).length,
        ])
      ),
      pinned: active.filter((note) => note.pinned).length,
      stale: active.filter((note) => isStale(note, now)).length,
      deleted: notes.filter((note) => note.status === 'deleted').length,
      archived: notes.filter((note) => note.status === 'archived').length,
    };
    const core = renderStored(deps.rootDir);
    const warnings = [
      ...(problems.length > 0 ? [badLines(problems)] : []),
      ...core.warnings,
    ];
    const missing = [
      ['memory/', dir],
      [`memory/${INSTRUCTIONS_FILE}`, path.join(dir, INSTRUCTIONS_FILE)],
    ]
      .filter(([, file]) => !fs.existsSync(file))
      .map(([label]) => label);
    const off = savingOff(core.config, sessionFromEnv(deps.env));
    const saving =
      off === 'global'
        ? 'off everywhere'
        : off === 'session'
          ? 'off for this session'
          : 'on';
    const fields = Object.keys(core.personalization);
    const agentPersonas = listAgentPersonas(dir);
    const { extractModel, extractAgent, personalizationEnabled } = core.config;
    const personalizationState = personalizationEnabled ? 'on' : 'off';
    const hint = personalizationEnabled
      ? languageHint(core.personalization)
      : '';
    const last = readJournal(dir).at(-1);
    const extraction = {
      queued: readQueue(dir).length,
      running: workerRunning(dir),
      lastRun: last ? { at: last.at, status: last.status } : null,
      inbox: readInbox(dir).length,
    };
    const consolidated = readConsolidated(dir);
    const consolidateCli = consolidationAgent(core.config, deps.env);
    const policyKey =
      consolidateCli === null
        ? null
        : consolidationPolicyKey(consolidateCli, deps.env);
    const autoEnabled =
      policyKey === null ? null : core.config.autoConsolidate[policyKey];
    const callSide =
      consolidateCli === null ? null : agentSide(consolidateCli, deps.env);
    const consolidation = {
      last: consolidated?.at ?? null,
      due: consolidationDue(deps.rootDir, { now }),
      agent: policyKey,
      autoEnabled,
      foreign:
        autoEnabled === false && callSide && callSide !== 'normal'
          ? prepareConsolidation(deps.rootDir, callSide, now).foreign
          : [],
    };
    const lastRun = extraction.running
      ? 'running now'
      : extraction.lastRun
        ? `last run ${localTime(String(extraction.lastRun.at))} (${extraction.lastRun.status})`
        : 'no run yet';
    const summary =
      notes.length === 0
        ? `Memory: no notes yet. Save one: ${FIRST_NOTE}`
        : `Memory: ${plural(counts.active, 'note')} (${SCOPES.map((scope) => `${scope} ${counts.scopes[scope]}`).join(', ')}); ${counts.pinned} pinned; ${counts.stale} stale; ${counts.deleted} deleted${counts.archived ? `; ${counts.archived} archived` : ''}`;
    output(
      deps,
      options,
      {
        notes: counts,
        core: { chars: core.block.length, budget: core.budget },
        personalization: fields,
        personalizationEnabled,
        agentPersonas,
        saving,
        extractModel,
        extractAgent,
        autoConsolidate: core.config.autoConsolidate,
        autoExtract: core.config.autoExtract,
        extraction,
        consolidation,
        missing,
        warnings,
      },
      withWarnings(
        [
          summary,
          ...(missing.length > 0
            ? [`Not set up: ${missing.join(', ')}. Fix: pnpm memory init`]
            : []),
          ...(hasLegacyCore(deps.rootDir)
            ? [
                `Legacy: ${AGENTS_LOCAL_FILE} or ${CLAUDE_LOCAL_FILE} loads memory a second time. Fix: pnpm memory init`,
              ]
            : []),
          `Core block: memory ${core.memoryChars}/${core.budget} characters; ${core.block.length} with instructions and persona (injected at session start; pnpm memory core)`,
          `Personalization: ${personalizationState} (${fields.length > 0 ? fields.join(', ') : 'no settings, see pnpm memory personalize --presets'})`,
          `Agent personas: ${agentPersonas.length > 0 ? agentPersonas.join(', ') : 'none'} (kyoten; pnpm memory personalize --for <agent>)`,
          ...[hint].filter(Boolean),
          `Saving: ${saving}${off ? ' (pnpm memory on)' : ''}`,
          agentLine(extractAgent),
          `Extraction model: ${extractModel ?? 'Haiku on Claude/dscc; session model on other supported harnesses'}`,
          autoPolicyLine(core.config.autoExtract, 'Auto-extraction'),
          autoPolicyLine(core.config.autoConsolidate),
          ...((extractAgent === 'agy' ||
            (extractAgent === null && policyKey === 'agy')) &&
          (!core.config.autoExtract.agy || !core.config.autoConsolidate.agy)
            ? [
                `Fix: ${AGY_MEMORY_FIX}${!core.config.autoConsolidate.agy ? '; enable consolidation with --auto-consolidate agy=on' : ''}`,
              ]
            : []),
          ...(policyKey &&
          policyKey !== 'agy' &&
          !core.config.autoExtract[policyKey]
            ? [`Fix: pnpm memory set --auto-extract ${policyKey}=on`]
            : []),
          `Extraction: ${plural(extraction.queued, 'session')} queued; ${lastRun}`,
          `Consolidation: ${consolidation.last ? `last ${localTime(consolidation.last)}` : 'not yet'}${consolidation.due ? `; due (${consolidation.due})` : ''}${consolidation.agent === null ? '; multiple agent harnesses (choose --agent for manual runs)' : ''}${consolidation.autoEnabled === false ? `; auto-consolidation off for ${consolidation.agent} (pnpm memory set --auto-consolidate ${consolidation.agent}=on or --allow-cross-side)` : ''}${consolidation.foreign.length > 0 ? `; notes from ${consolidation.foreign.join(', ')} need --allow-cross-side` : ''}`,
          ...(extraction.inbox > 0
            ? [
                `Inbox: ${plural(extraction.inbox, 'change')} held for review (pnpm memory inbox)`,
              ]
            : []),
        ].join('\n'),
        warnings
      )
    );
    return 0;
  },

  core(options, deps) {
    if (options.positionals.length > 1) {
      throw new Error('core does not take positional arguments.');
    }
    if (
      options.for !== undefined &&
      !PERSONA_KEYS.includes(/** @type {any} */ (options.for))
    ) {
      throw new Error(
        `--for takes one of ${PERSONA_KEYS.join(', ')} (got "${options.for}").`
      );
    }
    const dir = dirOf(deps);
    if (!fs.existsSync(dir)) {
      throw new Error('Memory is not set up. Fix: pnpm memory init');
    }
    const config = readConfig(dir);
    const own =
      options.for !== undefined && config.personalizationEnabled
        ? agentPersonalization(dir, /** @type {any} */ (options.for))
        : null;
    const core = renderStored(deps.rootDir, config, own);
    output(
      deps,
      options,
      {
        block: core.block,
        memoryChars: core.memoryChars,
        budget: core.budget,
        persona: !config.personalizationEnabled
          ? 'off'
          : own
            ? options.for
            : 'default',
        warnings: core.warnings,
      },
      withWarnings(core.block, core.warnings)
    );
    return 0;
  },

  init(options, deps) {
    const result = initLocal(deps.rootDir);
    const lines = [
      ...(result.created.length > 0
        ? [`Created: ${result.created.join(', ')}`]
        : []),
      ...(result.updated.length > 0
        ? [`Updated: ${result.updated.join(', ')}`]
        : []),
    ];
    output(
      deps,
      options,
      result,
      withWarnings(
        lines.length > 0
          ? lines.join('\n')
          : 'Memory is set up; nothing to change.',
        result.warnings
      )
    );
    return 0;
  },

  add(options, deps) {
    const text = options.positionals.slice(1).join(' ').trim();
    if (!text) throw new Error(`Give the note text: ${FIRST_NOTE}`);
    if (!options.scope) {
      throw new Error('--scope is required: user, machine, or repo.');
    }
    if (!options.type) {
      throw new Error(
        '--type is required: preference, fact, howto, or episode.'
      );
    }
    const dir = dirOf(deps);
    const off = savingOff(readConfig(dir), sessionFromEnv(deps.env));
    if (off && !options.force) {
      throw new Error(
        `Saving to memory is off ${off === 'global' ? 'everywhere' : 'for this session'}, so nothing was saved.\nFix: pnpm memory on — or add --force if the user asked to save this`
      );
    }
    const { repo, repoHash } = noteRepoIdentity(deps, options, options.scope);
    const source = writerSource({ env: deps.env, rootDir: deps.rootDir });
    const noteInput = {
      text,
      scope: options.scope,
      repo,
      ...(repoHash ? { repoHash } : {}),
      type: options.type,
      tags: splitList(options.tags ?? ''),
      cues: options.cues.length > 0 ? options.cues : undefined,
      triggers: options.triggers,
      triggerMode:
        /** @type {import('./store.js').NoteInput['triggerMode']} */ (
          options.triggerMode
        ),
      source,
      pinned: options.pin,
    };
    if (source.via === 'agent' && looksLikeInstruction(text)) {
      const fields = normalizeInput(noteInput);
      assertNoSecrets(fields);
      const held = {
        at: deps.now().toISOString(),
        op: 'ADD',
        note: {
          text: fields.text,
          scope: fields.scope,
          repo: fields.repo,
          type: fields.type,
          tags: fields.tags,
          triggers: fields.triggers,
          ...(fields.cues ? { cues: fields.cues } : {}),
        },
        reason: 'agent write reads like an instruction; review before saving',
      };
      appendInbox(dir, [held]);
      output(
        deps,
        options,
        { action: 'quarantined', held },
        `Held in inbox for review (pnpm memory inbox): ${shorten(fields.text, ANNOUNCE_CHARS)}`
      );
      return 0;
    }
    const { action, note } = addNote(dir, noteInput, { now: deps.now() });
    const warnings = refreshAfterWrite(deps.rootDir);
    output(
      deps,
      options,
      { action, note, warnings },
      withWarnings(announceSave({ action, note }), warnings)
    );
    return 0;
  },

  recall(options, deps) {
    const query = options.positionals.slice(1).join(' ').trim();
    if (!query) throw new Error('Give a query: pnpm memory recall "<query>"');
    const scope = oneOf(options.scope, SCOPES, 'scope');
    const limit = parseLimit(options.limit, RECALL_LIMIT, MAX_RECALL);
    const dir = dirOf(deps);
    const now = deps.now();
    const { notes, index } = options.archived
      ? { ...loadNotes(dir), index: undefined }
      : loadIndex(dir);
    const recallRepo =
      options.repo !== undefined
        ? repoArgIdentity(deps, options.repo)
        : (() => {
            const ctx = taskContext({
              rootDir: deps.rootDir,
              session: sessionFromEnv(deps.env),
              cwd: deps.cwd,
            });
            return { name: ctx.repo, hash: ctx.repoHash };
          })();
    const results = recall(
      scope ? notes.filter((note) => note.scope === scope) : notes,
      query,
      {
        index,
        archived: options.archived,
        repo: recallRepo.name,
        repoHash: recallRepo.hash,
        failure: options.failure,
        usage: readUsage(dir),
        now,
        limit,
      }
    );
    output(
      deps,
      options,
      results.map(({ note, score, matched }) => ({
        id: note.id,
        score: Math.round(score * 1000) / 1000,
        matched,
        note,
      })),
      results.length === 0
        ? `No notes match "${query}".`
        : results
            .map(
              ({ note }) =>
                `- ${note.id} (${noteLabels(note, now)}) ${note.text}`
            )
            .join('\n')
    );
    return 0;
  },

  list(options, deps) {
    const scope = oneOf(options.scope, SCOPES, 'scope');
    const type = oneOf(options.type, TYPES, 'type');
    const repo =
      options.repo !== undefined ? repoArg(deps, options.repo) : undefined;
    const now = deps.now();
    const { notes } = loadNotes(dirOf(deps));
    const shown = notes.filter(
      (note) =>
        (options.all || note.status === 'active') &&
        (!scope || note.scope === scope) &&
        (!type || note.type === type) &&
        (!repo || note.repo === repo) &&
        (!options.pinned || note.pinned) &&
        (!options.stale || isStale(note, now))
    );
    let text;
    if (notes.length === 0) text = `No notes yet. Save one: ${FIRST_NOTE}`;
    else if (shown.length === 0) text = 'No notes match these filters.';
    else {
      text = shown
        .map((note) => {
          const deleted =
            note.status === 'deleted'
              ? `, deleted ${note.deleted}: ${note.why}`
              : '';
          return `- ${note.id} (${headLabels(note, now)}${deleted}) ${shorten(note.text, LIST_CHARS)}`;
        })
        .join('\n');
    }
    output(deps, options, shown, text);
    return 0;
  },

  show(options, deps) {
    const id = needId(options, 'show');
    const dir = dirOf(deps);
    const note = loadNotes(dir).notes.find((item) => item.id === id);
    if (!note) {
      throw new MemoryError(
        'not-found',
        `No note ${id}. Run pnpm memory list to see the ids.`
      );
    }
    const history = noteHistory(dir, id);
    const { source } = note;
    const lines = [
      `${id} (${headLabels(note, deps.now())})`,
      note.text,
      ...(note.tags.length > 0 ? [`Tags: ${note.tags.join(', ')}`] : []),
      ...(note.cues?.length ? [`Cues: ${note.cues.join(', ')}`] : []),
      ...(note.triggers.length > 0
        ? [
            `Triggers: ${note.triggers.join(', ')}${note.triggerMode === 'block' ? ' (block)' : ''}`,
          ]
        : []),
      `Source: ${[
        source.via,
        source.harness,
        source.session && `session ${source.session}`,
        source.task && `task ${source.task}`,
      ]
        .filter(Boolean)
        .join(', ')}`,
      `Created ${note.created}, updated ${note.updated}, checked ${note.checked ?? 'never'}`,
      ...(note.status === 'deleted'
        ? [`Deleted ${note.deleted}: ${note.why}`]
        : []),
      'History:',
      ...history.map(historyLine),
    ];
    output(deps, options, { note, history }, lines.join('\n'));
    return 0;
  },

  history(options, deps) {
    const limit = parseLimit(options.limit, HISTORY_LIMIT, MAX_HISTORY);
    const { ops, problems } = readLog(dirOf(deps));
    const needle = options.grep?.toLowerCase();
    const matched = needle
      ? ops.filter((op) => JSON.stringify(op).toLowerCase().includes(needle))
      : ops;
    const shown = matched.slice(-limit);
    const earlier = matched.length - shown.length;
    let text;
    if (matched.length === 0) {
      text = needle
        ? `No changes match "${options.grep}".`
        : 'No memory changes yet.';
    } else {
      text = [
        ...(earlier > 0
          ? [
              `… ${plural(earlier, 'earlier change')} (pnpm memory history --limit <n>)`,
            ]
          : []),
        ...shown.map(historyLine),
      ].join('\n');
    }
    output(
      deps,
      options,
      { ops: shown, problems },
      withWarnings(text, problems.length > 0 ? [badLines(problems)] : [])
    );
    return 0;
  },

  edit(options, deps) {
    const id = needId(options, 'edit');
    const text = options.positionals.slice(2).join(' ').trim();
    /** @type {Record<string, unknown>} */
    const changes = {};
    if (text) changes.text = text;
    if (options.tags !== undefined) changes.tags = splitList(options.tags);
    if (options.cues.length > 0) changes.cues = options.cues;
    if (options.triggers.length > 0) changes.triggers = options.triggers;
    if (options.triggerMode !== undefined)
      changes.triggerMode = options.triggerMode;
    if (options.type !== undefined) changes.type = options.type;
    if (options.scope !== undefined) {
      changes.scope = options.scope;
      const { repo, repoHash } = noteRepoIdentity(deps, options, options.scope);
      changes.repo = repo;
      if (repoHash) changes.repoHash = repoHash;
      else if (options.scope !== 'repo') changes.repoHash = null;
    } else if (options.repo !== undefined) {
      const idObj = repoArgIdentity(deps, options.repo);
      changes.repo = idObj.name;
      if (idObj.hash) changes.repoHash = idObj.hash;
    }
    if (Object.keys(changes).length === 0) {
      throw new Error(
        'Nothing to change: give new text, or --tags, --cue, --trigger, --trigger-mode, --type, --scope, --repo.'
      );
    }
    const note = updateNote(dirOf(deps), id, changes, {
      now: deps.now(),
      source: writerSource({ env: deps.env, rootDir: deps.rootDir }),
    });
    return reportChange(
      deps,
      options,
      note,
      `Edited ${id} (${kindLabel(note)}): ${shorten(note.text, ANNOUNCE_CHARS)}`
    );
  },

  restore(options, deps) {
    const id = needId(options, 'restore');
    const note = restoreNote(dirOf(deps), id, deps.now());
    return reportChange(
      deps,
      options,
      note,
      `Active ${id}: ${shorten(note.text, ANNOUNCE_CHARS)}`
    );
  },

  rm(options, deps) {
    const id = needId(options, 'rm');
    const note = deleteNote(dirOf(deps), id, options.message ?? '', {
      now: deps.now(),
      source: writerSource({ env: deps.env, rootDir: deps.rootDir }),
    });
    return reportChange(
      deps,
      options,
      note,
      `Deleted ${id}: ${note.why} (kept in the journal: pnpm memory show ${id})`
    );
  },

  pin(options, deps) {
    const id = needId(options, 'pin');
    const note = setPinned(dirOf(deps), id, true, {
      now: deps.now(),
      source: writerSource({ env: deps.env, rootDir: deps.rootDir }),
    });
    return reportChange(
      deps,
      options,
      note,
      `Pinned ${id}: every session loads it (pnpm memory core).`
    );
  },

  unpin(options, deps) {
    const id = needId(options, 'unpin');
    const note = setPinned(dirOf(deps), id, false, {
      now: deps.now(),
      source: writerSource({ env: deps.env, rootDir: deps.rootDir }),
    });
    return reportChange(deps, options, note, `Unpinned ${id}.`);
  },

  check(options, deps) {
    const id = needId(
      options,
      'check',
      ' (stale notes: pnpm memory list --stale)'
    );
    const note = checkNote(dirOf(deps), id, { now: deps.now() });
    return reportChange(deps, options, note, `Checked ${id}: confirmed today.`);
  },

  personalize(options, deps) {
    const dir = dirOf(deps);
    checkPersonaOptions(options);
    if (options.on || options.off) {
      const enabled = options.on === true;
      const { warnings } = changeConfig(
        deps,
        (config) => ({ ...config, personalizationEnabled: enabled }),
        { refresh: true }
      );
      output(
        deps,
        options,
        { enabled, warnings },
        withWarnings(
          enabled
            ? 'Personalization is on. Start a new session to load the saved settings.'
            : 'Personalization is off.',
          warnings
        )
      );
      return 0;
    }
    if (options.presets) {
      const presets = listPresets();
      output(
        deps,
        options,
        { presets },
        presets
          .map((preset) => `- ${preset.name}: ${preset.description}`)
          .join('\n')
      );
      return 0;
    }
    if (options.personaFile !== undefined) {
      if (options.persona !== undefined) {
        throw new Error('Use --persona or --persona-file, not both.');
      }
      let markdown;
      try {
        const file = path.resolve(deps.cwd, options.personaFile);
        markdown =
          options.compact || options.audit
            ? readPersonaSource(file)
            : fs.readFileSync(file, 'utf-8');
      } catch (error) {
        throw new Error(
          `Cannot read ${options.personaFile}: ${/** @type {Error} */ (error).message}`
        );
      }
      options.persona = personaFromMarkdown(markdown);
      if (!options.persona) {
        throw new Error(
          `${options.personaFile} has no persona text (only comments or blank lines).`
        );
      }
    }
    if (options.for !== undefined) return personalizeAgent(options, deps);
    if (options.compact || options.audit) return runPersonaJob(options, deps);
    const fields = FIELD_FLAGS.filter((key) => options[key] !== undefined);
    if (!options.reset && options.preset === undefined && fields.length === 0) {
      const settings = readPersonalization(dir);
      const { personalizationEnabled: enabled } = readConfig(dir);
      const details =
        withHint(settings) ||
        'No personalization set. Start from a preset: pnpm memory personalize --preset <name> (list: --presets), or set fields such as --call-me "<name>".';
      output(
        deps,
        options,
        { enabled, settings },
        `Personalization is ${enabled ? 'on' : 'off'}.\n\n${details}`
      );
      return 0;
    }
    fs.mkdirSync(dir, { recursive: true });
    return withLock(
      dir,
      () => {
        /** @type {Record<string, unknown>} */
        const settings =
          options.preset !== undefined
            ? readPreset(options.preset)
            : options.reset
              ? {}
              : readPersonalization(dir);
        const presetNames = listPresets().map((preset) => preset.name);
        for (const key of fields) {
          const value = /** @type {string} */ (options[key]);
          if (key === 'traits') settings.traits = splitList(value);
          else if (key === 'guard') {
            if (value === 'off') delete settings.guard;
            else settings.guard = value;
          } else if (key === 'tone') {
            // A preset's name picks that preset's tone.
            settings.tone = presetNames.includes(value)
              ? readPreset(value).tone
              : value;
          } else settings[key] = value;
        }
        const before = storedPersona(dir);
        let written;
        try {
          written = writePersonalization(dir, settings);
        } catch (error) {
          if (
            error instanceof MemoryError &&
            error.code === 'budget' &&
            options.persona
          ) {
            throw new MemoryError(
              'budget',
              `${error.message}\nFix: ${compactFix(options)} (a clean-context agent shortens and audits it)`
            );
          }
          throw error;
        }
        if (written.persona !== before) syncPersonaFile(dir, written.persona);
        const warnings = [
          ...(written.persona && written.persona !== before
            ? personaWarnings(written.persona)
            : []),
          ...refreshAfterWrite(deps.rootDir, { lockHeld: true }),
        ];
        output(
          deps,
          options,
          { settings: written, warnings },
          withWarnings(
            withHint(written) || 'Personalization cleared.',
            warnings
          )
        );
        return 0;
      },
      { label: 'Memory' }
    );
  },

  set(options, deps) {
    const updates = /** @type {Partial<MemoryConfig>} */ ({});
    if (options.extractModel !== undefined) {
      updates.extractModel =
        options.extractModel === 'default' ? null : options.extractModel;
    }
    if (options.extractAgent !== undefined) {
      updates.extractAgent =
        options.extractAgent === 'default'
          ? null
          : /** @type {any} */ (options.extractAgent);
    }
    if (options.budget !== undefined) {
      const { budget } = options;
      if (budget !== 'default' && !/^\d+$/.test(budget)) {
        throw new Error('--budget takes a number of characters, or default.');
      }
      updates.budget = budget === 'default' ? null : Number(budget);
    }
    const autoConsolidateValues = options.autoConsolidate;
    const hasUpdates =
      Object.keys(updates).length > 0 ||
      autoConsolidateValues.length > 0 ||
      options.autoExtract.length > 0;
    const { config, warnings } = hasUpdates
      ? changeConfig(
          deps,
          (current) => ({
            ...current,
            ...updates,
            ...(options.autoExtract.length > 0
              ? {
                  autoExtract: parseAutoPolicy(
                    options.autoExtract,
                    current.autoExtract,
                    '--auto-extract'
                  ),
                }
              : {}),
            ...(autoConsolidateValues.length > 0
              ? {
                  autoConsolidate: parseAutoPolicy(
                    autoConsolidateValues,
                    current.autoConsolidate
                  ),
                }
              : {}),
            // Switching agents without naming a new model clears the old
            // agent's model so a model name is not sent to another CLI.
            ...(updates.extractAgent !== undefined &&
            updates.extractModel === undefined &&
            updates.extractAgent !== current.extractAgent
              ? { extractModel: null }
              : {}),
          }),
          { refresh: true }
        )
      : { config: readConfig(dirOf(deps)), warnings: [] };
    output(
      deps,
      options,
      { config, warnings },
      withWarnings(
        [
          agentLine(config.extractAgent),
          `Extraction model: ${config.extractModel ?? 'Haiku on Claude/dscc; session model on other supported harnesses'}`,
          `Core budget: ${config.budget ?? CORE_BUDGET} characters${config.budget === null ? ' (default)' : ''}`,
          autoPolicyLine(config.autoConsolidate),
          autoPolicyLine(config.autoExtract, 'Auto-extraction'),
        ].join('\n'),
        warnings
      )
    );
    return 0;
  },

  off(options, deps) {
    const session = options.session ? needSession(deps) : null;
    changeConfig(deps, (config) => setSaving(config, false, session));
    output(
      deps,
      options,
      { saving: session ? 'off for this session' : 'off everywhere' },
      `Saving to memory is off ${session ? `for this session (${session})` : 'everywhere'}. Recall still works. Turn it back on: pnpm memory on`
    );
    return 0;
  },

  on(options, deps) {
    const session = options.session
      ? needSession(deps)
      : sessionFromEnv(deps.env);
    const { config } = changeConfig(deps, (current) =>
      setSaving(current, true, session, { sessionOnly: options.session })
    );
    const stillOff = savingOff(config, session) === 'global';
    output(
      deps,
      options,
      { saving: stillOff ? 'off everywhere' : 'on' },
      stillOff
        ? 'Saving is on for this session, but still off everywhere: pnpm memory on'
        : 'Saving to memory is on.'
    );
    return 0;
  },
};

/**
 * @param {{ argv?: string[], deps?: Partial<Deps> }} [options]
 * @returns {number}
 */
export function main({ argv = process.argv.slice(2), deps = {} } = {}) {
  const resolved = defaultDeps(deps);
  const options = parseArgs(argv);
  const command = options.positionals[0] ?? 'status';
  if (options.help || command === 'help') {
    return COMMANDS.help(options, resolved);
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new Error(`Unknown command "${command}". Run: pnpm memory help`);
  }
  if (command !== 'personalize' && (options.on || options.off)) {
    throw new Error('--on and --off are only supported on personalize.');
  }
  if (command !== 'set' && options.autoExtract.length > 0) {
    throw new Error('--auto-extract is only supported on set.');
  }
  if (command !== 'set' && options.autoConsolidate.length > 0) {
    throw new Error('--auto-consolidate is only supported on set.');
  }
  if (command !== 'personalize' && (options.compact || options.audit)) {
    throw new Error('--compact and --audit are only supported on personalize.');
  }
  if (
    command !== 'personalize' &&
    command !== 'core' &&
    options.for !== undefined
  ) {
    throw new Error('--for is only supported on personalize and core.');
  }
  if (
    command !== 'personalize' &&
    command !== 'consolidate' &&
    options.agent !== undefined
  ) {
    throw new Error(
      '--agent is only supported on personalize and consolidate.'
    );
  }
  return COMMANDS[command](options, resolved);
}

/* c8 ignore next 8 - CLI entry point */
runIfMain(import.meta.url, () => {
  try {
    process.exit(main());
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
});
