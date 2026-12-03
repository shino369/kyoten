/**
 * Plugin agents: `plugins/agents/<name>.md` (a Claude Code agent file) is the
 * source; `syncAgents` writes it for each harness in use with the existing
 * role renderers:
 * - Claude Code: `.claude/agents/plugin--<name>.md`
 * - Codex: `.codex/agents/plugin--<name>.toml`
 * - Antigravity CLI: `.agents/agents/plugin--<name>.md`
 * DSH has no role files. The registered name is the agent's own `name`.
 *
 * `plugin--*` names in the three folders are reserved for these files: an
 * unchanged one (its hash is in the ledger, or it already has the planned
 * content) is replaced or removed; any other is moved to the trash first.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { parseRole, renderAgyRole, renderCodexRole } from '../harness/roles.js';
import { relPosix } from '../paths.js';
import { readIfExists, writeFileAtomic } from '../task/store.js';
import { moveToTrash, planTrash } from './sources.js';
import {
  PLUGIN_AGENTS_DIR,
  checkName,
  errorMessage as message,
  harnessesInUse,
  itemPath,
  resolveUnder,
} from './state.js';

export const PLUGIN_PREFIX = 'plugin--';
/** @type {Record<'claude' | 'codex' | 'agy', string>} */
export const AGENT_DIRS = {
  claude: '.claude/agents',
  codex: '.codex/agents',
  agy: '.agents/agents',
};
export const AGENT_HARNESSES = /** @type {const} */ ([
  'claude',
  'codex',
  'agy',
]);
export const ALLOWED_KEYS = ['name', 'description', 'tools', 'model', 'skills'];
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const KEY_LINE_RE = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/;
const TOOL_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const MODEL_RE = /^[A-Za-z0-9._:[\]-]+$/;
const YAML_SPECIAL_RE = /^[[\]{}>|&*!%@`#?:,'"-]|:\s|\s#|\u0085/;

/** @param {string} value */
const claudeScalar = (value) =>
  YAML_SPECIAL_RE.test(value) ? JSON.stringify(value) : value;

/**
 * @typedef {import('../harness/roles.js').Role} Role
 * @typedef {import('./state.js').PluginState} PluginState
 * @typedef {import('./state.js').GeneratedEntry} GeneratedEntry
 * @typedef {{ file: string, action: 'wrote' | 'removed' | 'trashed', to?: string }} AgentAction
 */

/** @param {string} text */
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Names of kyoten's own roles (`.claude/agents/*.md` other than `plugin--*`).
 *
 * @param {string} rootDir
 * @returns {Set<string>}
 */
export function builtinRoleNames(rootDir) {
  const dir = path.join(rootDir, AGENT_DIRS.claude);
  /** @type {Set<string>} */
  const names = new Set();
  if (!fs.existsSync(dir)) return names;
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.md') || file.startsWith(PLUGIN_PREFIX)) continue;
    const base = file.slice(0, -3);
    names.add(base);
    const role = parseRole(readIfExists(path.join(dir, file)) ?? '', file);
    if (role) names.add(role.name);
  }
  return names;
}

/**
 * The harnesses an agent's files reach, of those in use.
 *
 * @param {string[]} inUse
 */
export const agentReach = (inUse) =>
  AGENT_HARNESSES.filter((harness) => inUse.includes(harness));

/**
 * Check an agent file. Only the frontmatter keys the renderers carry over
 * are accepted: a key they drop (`disallowedTools`, `permissionMode`) or a
 * line they misread (a comment, a YAML list) would give the Codex and agy
 * roles more rights than the Claude one.
 *
 * @param {string} text
 * @param {string} fileName `<name>.md`
 * @param {Set<string>} builtins
 * @returns {{ role: Role | null, problems: string[] }}
 */
export function checkAgent(text, fileName, builtins) {
  const base = path.basename(fileName, '.md');
  /** @type {string[]} */
  const problems = [];
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { role: null, problems: ['frontmatter: missing'] };
  /** @type {Map<string, string>} */
  const fields = new Map();
  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const keyLine = KEY_LINE_RE.exec(line);
    if (!keyLine) {
      problems.push(`frontmatter: "${line}" is not a key: value line`);
      continue;
    }
    const [, key, raw] = keyLine;
    const value = raw.trim();
    if (!ALLOWED_KEYS.includes(key)) {
      problems.push(
        `${key}: not allowed (allowed keys: ${ALLOWED_KEYS.join(', ')})`
      );
    } else if (fields.has(key)) {
      problems.push(`${key}: appears twice`);
    } else if (value === '') {
      problems.push(`${key}: needs a value on the same line`);
    }
    fields.set(key, value);
  }
  const nameProblem = checkName(base);
  if (nameProblem) {
    problems.push(`name: ${nameProblem}`);
  } else if (!fields.has('name')) {
    problems.push(`name: missing (it must be "${base}", the file name)`);
  } else if (fields.get('name') !== base) {
    problems.push(`name: must be "${base}" (the file name)`);
  } else if (builtins.has(base)) {
    problems.push(`name: "${base}" is a built-in role`);
  }
  if (!fields.get('description')) problems.push('description: missing');
  /** @param {string | undefined} value */
  const list = (value) => (value ? value.split(/\s*,\s*/) : []);
  for (const tool of list(fields.get('tools'))) {
    if (!TOOL_RE.test(tool)) {
      problems.push(`tools: "${tool}" is not a plain tool name`);
    }
  }
  const model = fields.get('model');
  if (model && !MODEL_RE.test(model)) {
    problems.push(`model: "${model}" is not a model name`);
  }
  for (const skill of list(fields.get('skills'))) {
    const problem = checkName(skill);
    if (problem) problems.push(`skills: ${problem}`);
  }
  if (problems.length > 0) return { role: null, problems };
  return { role: parseRole(text, fileName), problems };
}

/**
 * The files an agent gets for the harnesses in use, as `/` paths.
 *
 * @param {Role} role
 * @param {string[]} harnesses
 * @returns {Array<{ harness: 'claude' | 'codex' | 'agy', file: string, content: string }>}
 */
export function agentFiles(role, harnesses) {
  const source = `${PLUGIN_AGENTS_DIR}/${role.name}.md`;
  /** @param {string} rendered */
  const retitle = (rendered) =>
    rendered.replace(
      'Generated by pnpm harness sync',
      'Generated by kyoten plugin sync'
    );
  const base = `${PLUGIN_PREFIX}${role.name}`;
  return agentReach(harnesses).map((harness) => {
    if (harness === 'claude') {
      const header = [
        '---',
        `name: ${role.name}`,
        `description: ${claudeScalar(role.description)}`,
        ...(role.tools ? [`tools: ${role.tools.join(', ')}`] : []),
        ...(role.model ? [`model: ${role.model}`] : []),
        ...(role.skills ? [`skills: ${role.skills.join(', ')}`] : []),
        '---',
      ].join('\n');
      return {
        harness,
        file: `${AGENT_DIRS.claude}/${base}.md`,
        content: `${header}\n<!-- Generated by kyoten plugin sync from ${source}; edit that file. -->\n\n${role.body}`,
      };
    }
    if (harness === 'codex') {
      return {
        harness,
        file: `${AGENT_DIRS.codex}/${base}.toml`,
        content: retitle(renderCodexRole(role, source)),
      };
    }
    return {
      harness,
      file: `${AGENT_DIRS.agy}/${base}.md`,
      content: retitle(renderAgyRole(role, source)),
    };
  });
}

/**
 * Bring the `plugin--*` agent files in line with the state: write the files
 * of every added agent for the harnesses in use, and take out every other
 * `plugin--*` entry. Returns the new ledger (the caller stores it), what was
 * done, and problems (an invalid or missing source, a built-in name clash,
 * a file the trash refuses). `dryRun` reports without writing.
 *
 * @param {{ rootDir: string, state: PluginState, now?: Date, dryRun?: boolean }} options
 * @returns {{ generated: Record<string, GeneratedEntry>, actions: AgentAction[], problems: string[], changed: boolean }}
 */
export function syncAgents({
  rootDir,
  state,
  now = new Date(),
  dryRun = false,
}) {
  const builtins = builtinRoleNames(rootDir);
  const inUse = harnessesInUse(state);
  /** @type {string[]} */
  const problems = [];
  /** @type {Set<string>} */
  const usable = new Set();
  for (const harness of AGENT_HARNESSES) {
    try {
      resolveUnder(rootDir, AGENT_DIRS[harness].split('/'));
      usable.add(harness);
    } catch (error) {
      problems.push(message(error));
    }
  }

  /** @type {Map<string, { agent: string, content: string }>} */
  const desired = new Map();
  for (const name of Object.keys(state.agents)) {
    if (builtins.has(name)) {
      problems.push(
        `agent ${name}: "${name}" is now a built-in role; its files were taken out.\nFix: kyoten plugin remove --agent ${name}, then add it under another name`
      );
      continue;
    }
    const rel = `${PLUGIN_AGENTS_DIR}/${name}.md`;
    /** @type {string | null} */
    let text;
    try {
      text = readIfExists(itemPath(rootDir, 'agent', name));
    } catch (error) {
      problems.push(`agent ${name}: ${message(error)}`);
      continue;
    }
    if (text === null) {
      problems.push(
        `agent ${name}: ${rel} is missing.\nFix: kyoten plugin remove --agent ${name}, or add it again`
      );
      continue;
    }
    const checked = checkAgent(text, `${name}.md`, builtins);
    if (!checked.role) {
      problems.push(
        `agent ${name}: ${checked.problems.join('; ')}.\nFix: edit ${rel}, then kyoten plugin sync`
      );
      continue;
    }
    for (const file of agentFiles(checked.role, inUse)) {
      if (usable.has(file.harness)) {
        desired.set(file.file, { agent: name, content: file.content });
      }
    }
  }

  /** @param {string} file */
  const ours = (file, /** @type {string} */ content) =>
    state.generated[file]?.sha256 === sha256(content) ||
    desired.get(file)?.content === content;

  /** @type {Array<{ file: string, op: 'write' | 'remove' | 'trash' }>} */
  const ops = [];
  /** @type {Set<string>} */
  const blocked = new Set();
  /** @param {string} file */
  const queueTrash = (file) => {
    try {
      planTrash(rootDir, path.join(rootDir, file));
      ops.push({ file, op: 'trash' });
    } catch (error) {
      blocked.add(file);
      problems.push(
        `${file}: could not move it to the trash (${message(error).split('\n')[0]}).\nFix: move it out of ${path.posix.dirname(file)} yourself, then kyoten plugin sync`
      );
    }
  };
  /** @param {string} file @returns {'none' | 'link' | 'ours' | 'same' | 'other'} */
  const classify = (file) => {
    const abs = path.join(rootDir, file);
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) return 'none';
    if (stat.isSymbolicLink()) return 'link';
    if (!stat.isFile()) return 'other';
    const content = fs.readFileSync(abs, 'utf8');
    if (desired.get(file)?.content === content) return 'same';
    return ours(file, content) ? 'ours' : 'other';
  };

  /** @type {Record<string, GeneratedEntry>} */
  const generated = {};
  for (const [file, want] of desired) {
    const kind = classify(file);
    if (kind !== 'same') {
      if (kind === 'link') ops.push({ file, op: 'remove' });
      if (kind === 'other') queueTrash(file);
      if (blocked.has(file)) continue;
      ops.push({ file, op: 'write' });
    }
    generated[file] = { agent: want.agent, sha256: sha256(want.content) };
  }
  for (const harness of AGENT_HARNESSES) {
    if (!usable.has(harness)) continue;
    const dir = path.join(rootDir, AGENT_DIRS[harness]);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir).sort()) {
      const file = `${AGENT_DIRS[harness]}/${entry}`;
      if (!entry.startsWith(PLUGIN_PREFIX) || desired.has(file)) continue;
      const kind = classify(file);
      if (kind === 'link' || kind === 'ours') ops.push({ file, op: 'remove' });
      else queueTrash(file);
    }
  }

  /** @type {Map<string, string>} */
  const trashedTo = new Map();
  const toTrash = ops.filter((o) => o.op === 'trash').map((o) => o.file);
  if (!dryRun && toTrash.length > 0) {
    const moved = moveToTrash(
      rootDir,
      toTrash.map((file) => path.join(rootDir, file)),
      now
    );
    for (const [index, file] of toTrash.entries()) {
      trashedTo.set(file, relPosix(rootDir, moved[index].to));
    }
  }
  /** @type {AgentAction[]} */
  const actions = [];
  for (const { file, op } of ops) {
    const abs = path.join(rootDir, file);
    if (op === 'trash') {
      const to = trashedTo.get(file);
      actions.push({ file, action: 'trashed', ...(to ? { to } : {}) });
      continue;
    }
    if (!dryRun) {
      if (op === 'remove') {
        fs.rmSync(abs, { force: true });
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        writeFileAtomic(
          abs,
          /** @type {{ content: string }} */ (desired.get(file)).content
        );
      }
    }
    actions.push({ file, action: op === 'remove' ? 'removed' : 'wrote' });
  }
  return { generated, actions, problems, changed: actions.length > 0 };
}
