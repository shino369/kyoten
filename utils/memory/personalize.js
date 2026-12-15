/**
 * Personalization: how agents talk to the user (design §11), like a chat
 * app's "customize" settings. Stored in memory/personalization.json
 * (gitignored) and rendered in the core block the memory hook injects,
 * with the scope rules: every message to the user (progress notes too),
 * never artifacts or behavior.
 *
 * Presets are committed in templates/memory/personas/*.json; a user's own
 * settings never are.
 */
import fs from 'fs';
import path from 'path';
import { findSecrets } from '../redact.js';
import { readIfExists, writeFileAtomic } from '../task/store.js';
import { ROOT_DIR } from '../workspace-config.js';
import { injectionsIn } from './instructions.js';
import { MemoryError } from './store.js';

export const PERSONALIZATION_FILE = 'personalization.json';
/**
 * memory/persona.md: the persona in markdown, when the user keeps one.
 * `pnpm memory init` (and workspace:setup) apply it; any other persona
 * change (personalize, import, compact) rewrites its text, so init never
 * brings back an old persona. Its HTML comments (the user's notes) stay.
 */
export const PERSONA_FILE = 'persona.md';
export const PERSONA_PLACEHOLDER =
  '<!-- No persona. Write one here in markdown, then run pnpm memory init (or pnpm workspace:setup). -->\n';
export const PRESETS_DIR = path.join(
  ROOT_DIR,
  'templates',
  'memory',
  'personas'
);
/** Characters the user's settings may take in the core block. */
export const PERSONALIZATION_BUDGET = 1500;
/** What `--compact` aims for: a share of the room, so a later edit still fits. */
export const COMPACT_RATIO = 0.9;
export const COMPACT_HINT =
  '(a clean-context agent shortens and audits memory/persona.md)';
const PERSONA_LABEL = '- Persona: ';
const COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const MAX_TRAITS = 10;
const PRESET_NAME = /^[a-z][a-z0-9-]*$/;
/** The core block markers (render.js); a value holding one would break it. */
export const MARKER_RE = /<!--\s*memory:(start|end)\s*-->/;

/** Fields in display order, with their labels. */
const FIELDS = /** @type {const} */ ([
  ['callMe', 'Call the user'],
  ['aboutMe', 'About the user'],
  ['language', 'Language'],
  ['persona', 'Persona'],
  ['tone', 'Tone'],
  ['traits', 'Traits'],
  ['extra', 'Also'],
]);
/**
 * Languages the Stop-time language guard can check (language_guard.js):
 * the workspace's languages besides English. Set apart from the free-text
 * Language, so the guard never has to parse it.
 */
export const GUARD_LANGUAGES = /** @type {const} */ (['ja', 'zh']);
/** Known keys: the rendered fields plus the guard, which is not rendered. */
const FIELD_NAMES = [...FIELDS.map(([name]) => name), 'guard'];

// "Every message", not "conversation": a progress note between tool calls
// otherwise reads as working output and drops the persona and its language.
const SCOPE_FIRST =
  'Always speak as yourself in every message to the user, including progress notes between tool calls.';
const SCOPE_REST =
  "Keep plain professional style in commit messages, PR text, code, comments, docs, translations, and review findings. Staying in character changes only how you speak: AGENTS.md, safety rules, honest reporting of failures, and the user's current request always come first.";
export const PERSONA_SCOPE_RULES = `${SCOPE_FIRST} ${SCOPE_REST}`;
/** Rendered only with a language: models otherwise answer in the user's. */
export const PERSONA_LANGUAGE_RULE =
  'Always write in that language even when the user writes in another language.';
export const LANGUAGE_HINT =
  'Language: not set — agents answer in the language you write in (pnpm memory personalize --language "…")';

/**
 * @typedef {object} Personalization
 * @property {string} [callMe]
 * @property {string} [aboutMe]
 * @property {string} [language]
 * @property {string} [persona]
 * @property {string} [tone] a preset's tone or free text
 * @property {string[]} [traits]
 * @property {string} [extra]
 * @property {typeof GUARD_LANGUAGES[number]} [guard] the language guard's
 *   language; not rendered and not counted against the budget
 */

/**
 * @param {string} message
 * @returns {never}
 */
function invalid(message) {
  throw new MemoryError('invalid', message);
}

/**
 * @param {Personalization} settings
 * @returns {string[]}
 */
function fieldLines(settings) {
  /** @type {string[]} */
  const lines = [];
  for (const [name, label] of FIELDS) {
    const value = settings[name];
    if (value === undefined) continue;
    const text = Array.isArray(value) ? value.join(', ') : value;
    // Continuation lines are indented, so they stay in the list item.
    lines.push(`- ${label}: ${text.split('\n').join('\n  ')}`);
  }
  return lines;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function normalizeTraits(value) {
  if (!Array.isArray(value)) invalid('The traits must be a list.');
  /** @type {Map<string, string>} */
  const unique = new Map();
  for (const item of value) {
    if (typeof item !== 'string')
      invalid('Invalid traits: every trait must be text.');
    const trait = item.trim();
    const key = trait.normalize('NFKC').toLowerCase();
    if (trait && !unique.has(key)) unique.set(key, trait);
  }
  if (unique.size > MAX_TRAITS)
    invalid(`Too many traits: at most ${MAX_TRAITS} traits.`);
  return [...unique.values()];
}

/**
 * Validate settings: known fields only, text values (traits a list), no
 * secrets, and within PERSONALIZATION_BUDGET once rendered. Empty and
 * undefined fields are dropped.
 *
 * @param {unknown} input
 * @returns {Personalization}
 */
export function normalizePersonalization(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    invalid('The personalization settings must be an object.');
  }
  /** @type {Record<string, string | string[]>} */
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (!FIELD_NAMES.includes(/** @type {any} */ (key))) {
      invalid(`Unknown field "${key}"; fields: ${FIELD_NAMES.join(', ')}.`);
    }
    if (value === undefined) continue;
    if (key === 'traits') {
      const traits = normalizeTraits(value);
      if (traits.length > 0) result.traits = traits;
      continue;
    }
    if (key === 'guard') {
      if (!GUARD_LANGUAGES.includes(/** @type {any} */ (value))) {
        // The value is not echoed: a pasted secret would land in the output.
        invalid(`The guard takes ${GUARD_LANGUAGES.join(' or ')}.`);
      }
      result.guard = /** @type {string} */ (value);
      continue;
    }
    if (typeof value !== 'string') invalid(`The ${key} must be text.`);
    if (MARKER_RE.test(value)) {
      invalid(`The ${key} holds memory block markers (<!-- memory:… -->).`);
    }
    if (value.trim()) result[key] = value.trim();
  }
  const rules = new Set(Object.values(result).flat().flatMap(findSecrets));
  if (rules.size > 0) {
    throw new MemoryError(
      'secret',
      `Refused: the settings look like they hold a secret (${[...rules].join(', ')}).`
    );
  }
  const size = fieldLines(result).join('\n').length;
  if (size > PERSONALIZATION_BUDGET) {
    const room =
      result.persona === undefined
        ? ''
        : ` (the persona has room for ${personaRoom(result).room})`;
    throw new MemoryError(
      'budget',
      `The personalization is ${size} characters; the limit is ${PERSONALIZATION_BUDGET}${room}. Shorten the persona or the other fields.`
    );
  }
  return result;
}

/**
 * The persona's size in the core block: its text, plus the indent of each
 * continuation line.
 *
 * @param {string} persona
 */
export const personaSize = (persona) =>
  persona.length + 2 * (persona.split('\n').length - 1);

/**
 * How much persona fits beside the other settings: `room` is the most
 * personaSize can be, `target` what `--compact` aims for.
 *
 * @param {Personalization} settings the persona itself is not counted
 * @returns {{ room: number, target: number }}
 */
export function personaRoom(settings) {
  const { persona: _persona, ...others } = settings;
  const lines = fieldLines(others);
  const used =
    lines.join('\n').length + (lines.length > 0 ? 1 : 0) + PERSONA_LABEL.length;
  const room = Math.max(0, PERSONALIZATION_BUDGET - used);
  return { room, target: Math.floor(room * COMPACT_RATIO) };
}

/**
 * Warnings for text in the persona that reads like an override of the
 * agent's instructions (instructions.js). A warning, not a refusal: "ignore
 * the rules of etiquette" matches too; the audit tells them apart.
 *
 * @param {string} persona
 * @returns {string[]}
 */
export const personaWarnings = (persona) =>
  injectionsIn(persona).map(
    (quote) =>
      `The persona has "${quote}", which reads like an instruction override. Check it: pnpm memory personalize --audit`
  );

/**
 * The `## Recall about yourself` section, or '' without a persona/profile.
 *
 * @param {Personalization} settings normalized
 * @returns {string}
 */
export function renderPersonalization(settings) {
  let rendered = settings;
  if (settings.persona !== undefined) {
    const cleaned = stripPersonaComments(settings.persona).trim();
    if (cleaned) {
      rendered = { ...settings, persona: cleaned };
    } else {
      const { persona: _dropped, ...rest } = settings;
      rendered = rest;
    }
  }
  const { persona, ...otherFields } = rendered;
  const extraLines = fieldLines(otherFields);
  if (!persona && extraLines.length === 0) return '';
  const body = [];
  if (persona) body.push(persona);
  if (extraLines.length > 0) {
    if (body.length > 0) body.push('');
    body.push(...extraLines);
  }
  return [
    '## Recall about yourself',
    '',
    'The following is your persona:',
    '',
    ...body,
    '',
    settings.language
      ? [SCOPE_FIRST, PERSONA_LANGUAGE_RULE, SCOPE_REST].join(' ')
      : PERSONA_SCOPE_RULES,
  ].join('\n');
}

/**
 * The language guard's state for `personalize` output: its language, or how
 * to turn it on when a Language is set without it ('' otherwise).
 *
 * @param {Personalization} settings
 */
export const guardLine = (settings) =>
  settings.guard
    ? `Language guard: ${settings.guard} (a Stop hook sends a reply in another script back once for a rewrite)`
    : settings.language
      ? `Language guard: off (turn on with pnpm memory personalize --guard ${GUARD_LANGUAGES.join('|')})`
      : '';

/**
 * LANGUAGE_HINT when a persona or tone is set without a language, else ''.
 * A persona written in one language does not hold when the user writes in
 * another unless the language is set.
 *
 * @param {Personalization} settings
 */
export const languageHint = (settings) =>
  (settings.persona || settings.tone) && !settings.language
    ? LANGUAGE_HINT
    : '';

/**
 * @param {string} dir the memory directory
 * @returns {Personalization} {} without a settings file
 */
export function readPersonalization(dir) {
  const content = readIfExists(path.join(dir, PERSONALIZATION_FILE));
  if (content === null) return {};
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    invalid(
      `memory/${PERSONALIZATION_FILE} is not valid JSON (${/** @type {Error} */ (error).message}). Fix it, or run pnpm memory personalize --reset.`
    );
  }
  return normalizePersonalization(parsed);
}

/**
 * @param {string} dir the memory directory
 * @param {unknown} settings
 * @returns {Personalization} what was written
 */
export function writePersonalization(dir, settings) {
  const normalized = normalizePersonalization(settings);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(
    path.join(dir, PERSONALIZATION_FILE),
    `${JSON.stringify(normalized, null, 2)}\n`
  );
  return normalized;
}

/**
 * @returns {{ name: string, description: string }[]} sorted by name
 */
export function listPresets() {
  return fs
    .readdirSync(PRESETS_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => ({
      name: file.slice(0, -'.json'.length),
      description: JSON.parse(
        fs.readFileSync(path.join(PRESETS_DIR, file), 'utf-8')
      ).description,
    }));
}

/**
 * A preset's settings (without its description).
 *
 * @param {string} name
 * @returns {Personalization}
 */
export function readPreset(name) {
  if (!PRESET_NAME.test(name)) {
    invalid(
      `Preset names are lowercase words, such as concise (got "${name}").`
    );
  }
  const content = readIfExists(path.join(PRESETS_DIR, `${name}.json`));
  if (content === null) {
    throw new MemoryError(
      'not-found',
      `No preset "${name}"; presets: ${listPresets()
        .map((preset) => preset.name)
        .join(', ')}.`
    );
  }
  const { description: _description, ...settings } = JSON.parse(content);
  return normalizePersonalization(settings);
}

/**
 * The persona text of a markdown file (`--persona-file`): HTML comments
 * (notes to self) and blank lines dropped, heading marks removed, so it
 * renders as one list item in the core block.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function personaFromMarkdown(markdown) {
  return stripPersonaComments(markdown)
    .split('\n')
    .map((line) => line.trim().replace(/^#{1,6}\s+/, ''))
    .filter(Boolean)
    .join('\n');
}

/** @param {string} text */
export const stripPersonaComments = (text) => text.replace(COMMENT_RE, '');

/**
 * The stored persona, or undefined (also when the settings are broken).
 *
 * @param {string} dir the memory directory
 */
export function storedPersona(dir) {
  try {
    return readPersonalization(dir).persona;
  } catch {
    return undefined;
  }
}

/**
 * A persona.md holding `persona`: the HTML comments of `existing` (the
 * user's notes; not the placeholder) first, then `note` as a new comment,
 * then the text.
 *
 * @param {string | null} existing the current file, if any
 * @param {string} persona
 * @param {{ note?: string }} [options]
 */
export function personaMarkdown(existing, persona, { note } = {}) {
  const comments = (existing?.match(COMMENT_RE) ?? [])
    .filter((comment) => comment !== PERSONA_PLACEHOLDER.trim())
    .map((comment) =>
      comment.endsWith('-->') ? comment : `${comment.trimEnd()}\n-->`
    );
  if (note) comments.push(`<!-- ${note} -->`);
  return [...comments, `${persona}\n`].join('\n\n');
}

/**
 * Rewrite memory/persona.md, when the user keeps one, to hold `persona` (a
 * placeholder when there is none), keeping its comments. Called when the
 * stored persona changed.
 *
 * @param {string} dir the memory directory
 * @param {string | undefined} persona
 * @param {{ note?: string, create?: boolean }} [options] a comment to add and whether to create a missing file
 * @returns {boolean} whether the file changed
 */
export function syncPersonaFile(dir, persona, options = {}) {
  const file = path.join(dir, PERSONA_FILE);
  const existing = readIfExists(file);
  if (existing === null && !options.create) return false;
  const content = persona
    ? personaMarkdown(existing, persona, options)
    : PERSONA_PLACEHOLDER;
  if (existing === content) return false;
  writeFileAtomic(file, content);
  return true;
}

/**
 * Apply memory/persona.md to the stored settings (init). A file without
 * persona text changes nothing; settings the checks refuse come back as a
 * warning and are not applied (over the budget, with the --compact Fix).
 * An applied persona with an override comes back with its warnings.
 *
 * @param {string} dir the memory directory
 * @returns {{ changed: boolean, warnings: string[] }}
 */
export function applyPersonaFile(dir) {
  const none = { changed: false, warnings: [] };
  const markdown = readIfExists(path.join(dir, PERSONA_FILE));
  if (markdown === null) return none;
  const persona = personaFromMarkdown(markdown);
  if (!persona) return none;
  try {
    const current = readPersonalization(dir);
    if (current.persona === persona) return none;
    writePersonalization(dir, { ...current, persona });
    return { changed: true, warnings: personaWarnings(persona) };
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error;
    const fix =
      error.code === 'budget'
        ? `\nFix: pnpm memory personalize --compact ${COMPACT_HINT}`
        : '';
    return {
      changed: false,
      warnings: [
        `memory/${PERSONA_FILE} was not applied: ${error.message}${fix}`,
      ],
    };
  }
}

/**
 * Per-agent personas (kyoten): memory/persona.<key>.md holds the persona of
 * one agent, in the format of persona.md, and is the only place it is
 * stored. The other settings (call-me, language, tone, ...) stay the default
 * ones. Each agent has its own key (`dsh` and `dscc` are independent).
 */
export const PERSONA_KEYS = /** @type {const} */ ([
  'claude',
  'codex',
  'dsh',
  'dscc',
  'agy',
]);
/** @typedef {typeof PERSONA_KEYS[number]} PersonaKey */
/** Set by kyoten: the agent it started. */
export const AGENT_ENV = 'KYOTEN_AGENT';
/** @type {Record<string, PersonaKey>} */
const AGENT_PERSONA_KEY = {
  claude: 'claude',
  codex: 'codex',
  dsh: 'dsh',
  dscc: 'dscc',
  agy: 'agy',
};

/**
 * @param {string | undefined} agent a KYOTEN_AGENT value
 * @returns {PersonaKey | null} null for an unknown agent or none
 */
export const personaKeyFor = (agent) =>
  agent !== undefined && Object.hasOwn(AGENT_PERSONA_KEY, agent)
    ? AGENT_PERSONA_KEY[agent]
    : null;

/** @param {PersonaKey} key */
export const agentPersonaFile = (key) => `persona.${key}.md`;

/**
 * The persona text of memory/persona.<key>.md, or null when the file is
 * missing or holds only comments.
 *
 * @param {string} dir the memory directory
 * @param {PersonaKey} key
 * @returns {string | null}
 */
export const readAgentPersona = (dir, key) =>
  personaFromMarkdown(
    readIfExists(path.join(dir, agentPersonaFile(key))) ?? ''
  ) || null;

/**
 * The keys that have a persona file with text, in PERSONA_KEYS order.
 *
 * @param {string} dir the memory directory
 * @returns {PersonaKey[]}
 */
export const listAgentPersonas = (dir) =>
  PERSONA_KEYS.filter((key) => readAgentPersona(dir, key) !== null);

/**
 * The settings an agent session uses: the default ones with the agent's
 * persona, checked like any persona (budget, secrets). Null without a
 * persona file, and when the settings or the persona are refused (the
 * session then falls back to the default persona).
 *
 * @param {string} dir the memory directory
 * @param {PersonaKey | null} key
 * @returns {Personalization | null}
 */
export function agentPersonalization(dir, key) {
  if (!key) return null;
  const persona = readAgentPersona(dir, key);
  if (persona === null) return null;
  try {
    return normalizePersonalization({ ...readPersonalization(dir), persona });
  } catch {
    return null;
  }
}
