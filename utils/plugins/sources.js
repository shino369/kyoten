/**
 * Where `kyoten plugin add` gets items from: a git URL (or GitHub
 * `owner/repo`), cloned once into `.kyoten/tmp/plugin-add-<pid>-<time>/`, or
 * a local folder, read in place. Each requested item is found by name, then
 * copied into the staging folder, where it is checked before it lands, so
 * the files checked are the files installed.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { parseRole } from '../harness/roles.js';
import { childEnv } from '../kyoten/git-env.js';
import { relPosix, toPosix } from '../paths.js';
import { planRemoval, trashPaths } from '../task/trash.js';
import { STATE_DIR, checkName } from './state.js';

const URL_FIX =
  'Fix: use https://…, ssh://…, git@host:path, or owner/repo (a GitHub repository)';
const OWNER_REPO_RE =
  /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_][A-Za-z0-9._-]*)$/;
const SCP_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9.-]*:(?![-/])[^:]+$/;
const SECRET_NAME_RE = /^(?:\.env.*|credentials\.json|.*\.(?:pem|key))$/i;
const SKIPPED = new Set(['.git', 'node_modules']);
/** @type {Record<string, string>} */
const PLURAL = { skill: 'Skills', agent: 'Agents', hook: 'Hooks' };

/** @typedef {import('./state.js').Kind} Kind */
/** @typedef {import('./state.js').Source} Source */
/**
 * @typedef {(command: string, args: string[], options: object) => { status: number | null, stdout?: string | Buffer | null }} Run
 */

/**
 * Check a `--url` value; returns the URL to clone and the label to show.
 *
 * @param {string} input
 * @returns {{ url: string, label: string }}
 */
export function checkUrl(input) {
  const refuse = () =>
    new Error(
      `"${input}" is not a repository kyoten plugin accepts.\n${URL_FIX}`
    );
  // Whitespace, control characters, and a leading "-" could become git options
  // or transport commands (ext::), so they are refused before any parsing.
  if (!input || /[\s\x00-\x1f\x7f]/.test(input) || input.startsWith('-')) {
    throw refuse();
  }
  const ownerRepo = OWNER_REPO_RE.exec(input);
  if (ownerRepo) {
    const repo = ownerRepo[2].replace(/\.git$/, '');
    return {
      url: `https://github.com/${ownerRepo[1]}/${repo}.git`,
      label: input,
    };
  }
  if (SCP_RE.test(input)) return { url: input, label: input };
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw refuse();
  }
  const ok =
    parsed.hostname !== '' &&
    !parsed.hostname.startsWith('-') &&
    !parsed.password &&
    ((parsed.protocol === 'https:' && !parsed.username) ||
      parsed.protocol === 'ssh:');
  if (!ok) throw refuse();
  return { url: input, label: input };
}

/**
 * Open the source of an `add`: clone a URL into a fresh staging folder, or
 * use a folder in place (with an empty staging folder for the item copies).
 * The caller passes exactly one of `url` and `dir`, and removes `staging`
 * with `removeStaging` in every case.
 *
 * @param {{
 *   rootDir: string,
 *   url?: string,
 *   dir?: string,
 *   cwd: string,
 *   run?: Run,
 *   env?: NodeJS.ProcessEnv,
 *   now?: Date,
 *   pid?: number,
 * }} options
 * @returns {{ root: string, staging: string, source: Source, label: string }}
 */
export function fetchSource({
  rootDir,
  url,
  dir,
  cwd,
  run = spawnSync,
  env = process.env,
  now = new Date(),
  pid = process.pid,
}) {
  const checked = url === undefined ? null : checkUrl(url);
  /** @type {string | null} */
  let folder = null;
  if (dir !== undefined) {
    folder = path.resolve(cwd, dir);
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(
        `${toPosix(folder)} is not a folder.\nFix: check the --dir path (a relative path is from where you ran the command)`
      );
    }
  }
  const staging = path.join(
    rootDir,
    STATE_DIR,
    'tmp',
    `plugin-add-${pid}-${now.getTime()}`
  );
  fs.mkdirSync(staging, { recursive: true });
  if (folder !== null) {
    const shown = toPosix(folder);
    return { root: folder, staging, source: { dir: shown }, label: shown };
  }
  const { url: cloneUrl, label } =
    /** @type {{ url: string, label: string }} */ (checked);
  try {
    const dest = path.join(staging, 'src');
    // Without the variables that point git at another repository or config;
    // the user's own (GIT_SSH_COMMAND, GIT_ASKPASS, …) stay.
    const gitEnv = childEnv(env);
    const clone = run(
      'git',
      [
        'clone',
        '--depth',
        '1',
        '--no-recurse-submodules',
        '--',
        cloneUrl,
        dest,
      ],
      { stdio: 'inherit', env: gitEnv, windowsHide: true }
    );
    if (clone.status !== 0) {
      throw new Error(
        `Could not clone ${label}.\nFix: check the address and your access to it (git clone ${cloneUrl})`
      );
    }
    const head = run('git', ['-C', dest, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      env: gitEnv,
      windowsHide: true,
    });
    const commit = String(head.stdout ?? '').trim();
    if (head.status !== 0 || !commit) {
      throw new Error(
        `Could not read the commit of ${label}.\nFix: try again; if it keeps failing, clone it yourself and use --dir`
      );
    }
    fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true });
    return { root: dest, staging, source: { url: cloneUrl, commit }, label };
  } catch (error) {
    removeStaging(staging);
    throw error;
  }
}

/** @param {string} staging */
export function removeStaging(staging) {
  fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5 });
}

/** @param {string} file */
const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** @param {string} file */
function readText(file) {
  const stat = lstat(file);
  return stat?.isFile() ? fs.readFileSync(file, 'utf8') : null;
}

/**
 * The `name` in a SKILL.md frontmatter, or null.
 *
 * @param {string | null} text
 */
export function skillName(text) {
  const frontmatter = text?.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const line = frontmatter?.[1].match(/^name:\s*(.+)$/m);
  return line ? line[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

/**
 * The `name` in a hook.json, or null.
 *
 * @param {string | null} text
 */
function hookName(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return typeof value?.name === 'string' ? value.name : null;
  } catch {
    return null;
  }
}

/**
 * Where item `name` of `kind` is in a source, as a `/` path from its root
 * (`.` for the root itself), or null. A link is returned too, so the copy
 * can refuse it with a clear message.
 *
 * @param {string} root
 * @param {Kind} kind
 * @param {string} name
 * @returns {string | null}
 */
export function findItem(root, kind, name) {
  const problem = checkName(name);
  if (problem) throw new Error(`${problem}.\nFix: check the item name`);
  /** @param {string} rel @param {string} marker */
  const hasMarker = (rel, marker) => {
    const stat = lstat(path.join(root, rel));
    return Boolean(
      stat?.isSymbolicLink() ||
      (stat?.isDirectory() && lstat(path.join(root, rel, marker)))
    );
  };
  if (kind === 'skill') {
    if (skillName(readText(path.join(root, 'SKILL.md'))) === name) return '.';
    for (const rel of [`skills/${name}`, name]) {
      if (hasMarker(rel, 'SKILL.md')) return rel;
    }
    return null;
  }
  if (kind === 'agent') {
    for (const rel of [`agents/${name}.md`, `${name}.md`]) {
      const stat = lstat(path.join(root, rel));
      if (stat && (stat.isFile() || stat.isSymbolicLink())) return rel;
    }
    return null;
  }
  if (hasMarker(`hooks/${name}`, 'hook.json')) return `hooks/${name}`;
  return hookName(readText(path.join(root, 'hook.json'))) === name ? '.' : null;
}

/**
 * Valid names of the folders under `dir` that hold `marker`.
 *
 * @param {string} dir
 * @param {string} marker
 */
function foldersWith(dir, marker) {
  if (!lstat(dir)?.isDirectory()) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !checkName(entry.name) &&
        lstat(path.join(dir, entry.name, marker))?.isFile()
    )
    .map((entry) => entry.name);
}

/**
 * Valid names of the agent files (`<name>.md` with a role frontmatter whose
 * name is the file name) in `dir`.
 *
 * @param {string} dir
 */
function agentFiles(dir) {
  if (!lstat(dir)?.isDirectory()) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -3))
    .filter((name) => {
      if (checkName(name)) return false;
      const role = parseRole(
        fs.readFileSync(path.join(dir, `${name}.md`), 'utf8'),
        `${name}.md`
      );
      return role?.name === name;
    });
}

/** @param {(string | null)[]} names */
const sortedNames = (names) =>
  [
    ...new Set(
      /** @type {string[]} */ (names.filter((n) => n !== null && !checkName(n)))
    ),
  ].sort();

/**
 * Every item a source has, by kind (for the "not found" message).
 *
 * @param {string} root
 * @returns {Record<Kind, string[]>}
 */
export function listItems(root) {
  return {
    skill: sortedNames([
      skillName(readText(path.join(root, 'SKILL.md'))),
      ...foldersWith(path.join(root, 'skills'), 'SKILL.md'),
      ...foldersWith(root, 'SKILL.md'),
    ]),
    agent: sortedNames([
      ...agentFiles(path.join(root, 'agents')),
      ...agentFiles(root),
    ]),
    hook: sortedNames([
      ...foldersWith(path.join(root, 'hooks'), 'hook.json'),
      hookName(readText(path.join(root, 'hook.json'))),
    ]),
  };
}

/**
 * `<label> has no hook "guard". Hooks in it: …. Agents in it: ….`
 *
 * @param {string} label
 * @param {Kind} kind
 * @param {string} name
 * @param {Record<Kind, string[]>} items
 */
export function missingItemMessage(label, kind, name, items) {
  const parts = [`${label} has no ${kind} "${name}".`];
  parts.push(`${PLURAL[kind]} in it: ${items[kind].join(', ') || 'none'}.`);
  for (const other of /** @type {Kind[]} */ (['skill', 'agent', 'hook'])) {
    if (other !== kind && items[other].length > 0) {
      parts.push(`${PLURAL[other]} in it: ${items[other].join(', ')}.`);
    }
  }
  return parts.join(' ');
}

/**
 * Copy a file or folder, leaving out `.git`, `node_modules`, and links.
 * Returns the links it left out (`/` paths from `from`; `.` for `from`
 * itself), which `fileProblems` reports.
 *
 * @param {string} from
 * @param {string} to
 * @returns {{ links: string[] }}
 */
export function copyItem(from, to) {
  /** @type {string[]} */
  const links = [];
  /** @param {string} src @param {string} dest @param {string} rel */
  const walk = (src, dest, rel) => {
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink()) {
      links.push(rel || '.');
    } else if (stat.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      for (const entry of fs.readdirSync(src)) {
        if (SKIPPED.has(entry)) continue;
        walk(
          path.join(src, entry),
          path.join(dest, entry),
          rel ? `${rel}/${entry}` : entry
        );
      }
    } else if (stat.isFile()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    } else {
      links.push(rel || '.');
    }
  };
  walk(from, to, '');
  return { links };
}

/**
 * Files and folders under `target` (or `target` itself, when it is a file)
 * whose names look like secrets, as `/` paths from `target`.
 *
 * @param {string} target
 * @returns {string[]}
 */
export function secretFiles(target) {
  /** @param {string} name */
  const secret = (name) =>
    name.toLowerCase() === 'secrets' || SECRET_NAME_RE.test(name);
  const stat = lstat(target);
  if (stat && !stat.isDirectory()) {
    return secret(path.basename(target)) ? [path.basename(target)] : [];
  }
  /** @type {string[]} */
  const found = [];
  /** @param {string} dir @param {string} rel */
  const visit = (dir, rel) => {
    if (!lstat(dir)?.isDirectory()) return;
    for (const entry of fs.readdirSync(dir).sort()) {
      const child = rel ? `${rel}/${entry}` : entry;
      if (secret(entry)) found.push(child);
      else visit(path.join(dir, entry), child);
    }
  };
  visit(target, '');
  return found;
}

/**
 * Problems with a staged item's files: links (or other non-regular files)
 * left out by `copyItem`, and names that look like secrets. Each problem is
 * `<path>: <problem>`.
 *
 * @param {string} staged
 * @param {string[]} links
 * @returns {string[]}
 */
export function fileProblems(staged, links) {
  return [
    ...links.map((rel) => `${rel}: is a link (only regular files are allowed)`),
    ...secretFiles(staged).map(
      (rel) => `${rel}: looks like a secret (move it out of the item)`
    ),
  ];
}

/**
 * Find item `name` of `kind` in an opened source and copy it into `staging`
 * (`skills/<name>`, `agents/<name>.md`, or `hooks/<name>`), so the files
 * checked are the files installed. Throws with a Fix line when the source
 * has no such item.
 *
 * @param {{ root: string, kind: Kind, name: string, staging: string, label: string }} options
 * @returns {{ rel: string, staged: string, problems: string[] }}
 */
export function stageCopy({ root, kind, name, staging, label }) {
  const rel = findItem(root, kind, name);
  if (rel === null) {
    throw new Error(
      `${missingItemMessage(label, kind, name, listItems(root))}\nFix: check the ${kind} name`
    );
  }
  // The item itself may be a link (copyItem reports it), but no folder on
  // the way to it: that could read files from outside the source.
  if (rel !== '.') {
    const parent = fs.realpathSync(path.dirname(path.join(root, rel)));
    const top = fs.realpathSync(root);
    if (parent !== top && !parent.startsWith(top + path.sep)) {
      throw new Error(
        `${label}: ${rel} is reached through a link to outside the source.\nFix: use a source with real folders`
      );
    }
  }
  const staged = path.join(
    staging,
    `${kind}s`,
    kind === 'agent' ? `${name}.md` : name
  );
  const { links } = copyItem(path.join(root, rel), staged);
  return { rel, staged, problems: fileProblems(staged, links) };
}

/**
 * Check that `target` may go to the trash; throws (nothing moved) when it
 * holds a secret-looking file (the trash deletes for good after 7 days) or
 * the trash refuses it.
 *
 * @param {string} rootDir
 * @param {string} target absolute
 */
export function planTrash(rootDir, target) {
  const [secret] = secretFiles(target);
  if (secret) {
    throw new Error(
      `${relPosix(rootDir, target)} holds ${secret}, which looks like a secret; nothing was removed (the trash deletes for good after 7 days).\nFix: move that file out, or delete ${relPosix(rootDir, target)} yourself`
    );
  }
  planRemoval({ rootDir, scopes: [rootDir], target, cwd: rootDir });
}

/**
 * Move paths (checked with `planTrash`) to `tasks/.trash/`.
 *
 * @param {string} rootDir
 * @param {string[]} paths absolute
 * @param {Date} now
 * @returns {Array<{ from: string, to: string }>} in the order of `paths`
 */
export function moveToTrash(rootDir, paths, now) {
  return trashPaths({ rootDir, scopes: [rootDir], paths, cwd: rootDir, now })
    .moved;
}
