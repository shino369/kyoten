/**
 * `kyoten plugin` skills: a thin layer over the skills modules.
 *
 * - Built-in skills (OWNED_SKILLS and `skills-lock.json` entries) are shown
 *   and never changed.
 * - `add --url … --skill` runs the skills.sh install (`addSkills`), which
 *   records the skill in `skills-lock.local.json`, as `pnpm skills:add` did.
 * - `add --dir … --skill` copies a skill folder into `.agents/skills/<name>/`
 *   (a local skill).
 * - `remove --skill` moves the folder to the trash, drops the local lock
 *   entry, and lets `linkSkills()` prune the Claude link.
 */
import fs from 'fs';
import path from 'path';
import { toPosix } from '../../paths.js';
import { readIfExists } from '../../task/store.js';
import { planRemoval, trashPaths } from '../../task/trash.js';
import { OWNED_SKILLS, SKILLS_DIR } from '../../workspace-config.js';
import {
  copyItem,
  fileProblems,
  findItem,
  listItems,
  missingItemMessage,
  skillName,
} from '../sources.js';
import { checkName, resolveUnder } from '../state.js';
import { addSkills } from './add.js';
import { PROBLEM_STATUSES, linkSkills } from './link.js';
import { DEFAULT_LOCK_FILE, LOCAL_LOCK_FILE, writeSkillsLock } from './lock.js';

const CLAUDE_SKILLS = path.join('.claude', 'skills');

/**
 * @typedef {'built-in' | 'added' | 'local' | 'missing'} SkillStatus
 * @typedef {{ name: string, status: SkillStatus, source: string }} SkillInfo
 */

/**
 * A skills lock, or null when the file does not exist. Read synchronously so
 * the work inside the plugin lock (withStateLock) stays synchronous.
 *
 * @param {string} file
 * @returns {import('./lock.js').SkillsLock | null}
 */
function readLockSync(file) {
  const raw = readIfExists(file);
  if (raw === null) return null;
  const lock = JSON.parse(raw);
  const skills = lock?.skills;
  if (!skills || typeof skills !== 'object' || Array.isArray(skills)) {
    throw new Error(`Invalid skills lock: ${file}`);
  }
  return lock;
}

/** @param {string} rootDir */
function readLocks(rootDir) {
  const tracked = readLockSync(path.join(rootDir, DEFAULT_LOCK_FILE));
  const local = readLockSync(path.join(rootDir, LOCAL_LOCK_FILE));
  return {
    tracked: tracked?.skills ?? {},
    local,
    localSkills: local?.skills ?? {},
  };
}

/** @param {unknown} entry */
const sourceOf = (entry) => {
  const source = /** @type {{ source?: unknown } | undefined} */ (entry)
    ?.source;
  return typeof source === 'string' ? source : '';
};

/** @param {string} rootDir @param {string} name */
const skillDir = (rootDir, name) => path.join(rootDir, SKILLS_DIR, name);

/**
 * Every skill and where it comes from, built-in first, then added, then
 * local (each by name).
 *
 * @param {string} rootDir
 * @returns {SkillInfo[]}
 */
export function listSkillInfo(rootDir) {
  const { tracked, localSkills } = readLocks(rootDir);
  const dir = path.join(rootDir, SKILLS_DIR);
  const folders = fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            fs.existsSync(path.join(dir, entry.name, 'SKILL.md'))
        )
        .map((entry) => entry.name)
    : [];
  /** @type {SkillInfo[]} */
  const builtIn = [];
  /** @type {SkillInfo[]} */
  const added = [];
  /** @type {SkillInfo[]} */
  const local = [];
  for (const name of folders) {
    if (OWNED_SKILLS.includes(name)) {
      builtIn.push({ name, status: 'built-in', source: 'kyoten' });
    } else if (Object.hasOwn(tracked, name)) {
      builtIn.push({
        name,
        status: 'built-in',
        source: sourceOf(tracked[name]),
      });
    } else if (Object.hasOwn(localSkills, name)) {
      added.push({
        name,
        status: 'added',
        source: sourceOf(localSkills[name]),
      });
    } else {
      local.push({
        name,
        status: 'local',
        source: toPosix(path.join(SKILLS_DIR, name)),
      });
    }
  }
  for (const [name, entry] of Object.entries(localSkills)) {
    if (!folders.includes(name) && !Object.hasOwn(tracked, name)) {
      added.push({ name, status: 'missing', source: sourceOf(entry) });
    }
  }
  /** @param {SkillInfo} a @param {SkillInfo} b */
  const byName = (a, b) => a.name.localeCompare(b.name);
  return [
    ...builtIn.sort(byName),
    ...added.sort(byName),
    ...local.sort(byName),
  ];
}

/**
 * Why a skill cannot be added under `name`, or null.
 *
 * @param {string} rootDir
 * @param {string} name
 * @param {{ tracked: Record<string, unknown>, localSkills: Record<string, unknown> }} locks
 * @returns {string | null}
 */
function takenProblem(rootDir, name, { tracked, localSkills }) {
  const nameProblem = checkName(name);
  if (nameProblem) return `${nameProblem}.\nFix: check the skill name`;
  if (OWNED_SKILLS.includes(name) || Object.hasOwn(tracked, name)) {
    return `skill ${name} is built in.\nFix: choose another skill`;
  }
  if (
    Object.hasOwn(localSkills, name) ||
    fs.lstatSync(skillDir(rootDir, name), { throwIfNoEntry: false })
  ) {
    return `skill ${name} is already installed.\nFix: kyoten plugin remove --skill ${name}, then add it again`;
  }
  const claude = path.join(rootDir, CLAUDE_SKILLS, name);
  const stat = fs.lstatSync(claude, { throwIfNoEntry: false });
  if (stat) {
    const pointsHome =
      stat.isSymbolicLink() &&
      path.resolve(path.dirname(claude), fs.readlinkSync(claude)) ===
        skillDir(rootDir, name);
    if (!pointsHome) {
      return `${toPosix(path.join(CLAUDE_SKILLS, name))} already exists and is not a link to ${toPosix(path.join(SKILLS_DIR, name))}.\nFix: move ${toPosix(path.join(CLAUDE_SKILLS, name))} aside (pnpm task rm), then add the skill again`;
    }
  }
  return null;
}

/**
 * Install skills from a repository with skills.sh, after checking each name.
 * Names that fail are reported and skipped; the rest are installed in one
 * run. Returns the names that failed and the install's exit code.
 *
 * @param {{
 *   rootDir: string,
 *   source: string,
 *   names: string[],
 *   add?: typeof addSkills,
 *   log?: (line: string) => void,
 * }} options
 * @returns {Promise<{ failed: Array<{ name: string, problem: string }>, installed: string[], status: number }>}
 */
export async function addUrlSkills({
  rootDir,
  source,
  names,
  add = addSkills,
  log = console.log,
}) {
  const locks = readLocks(rootDir);
  /** @type {Array<{ name: string, problem: string }>} */
  const failed = [];
  const ok = [];
  for (const name of names) {
    const problem = takenProblem(rootDir, name, locks);
    if (problem) failed.push({ name, problem });
    else ok.push(name);
  }
  if (ok.length === 0) return { failed, installed: [], status: 0 };
  const status = await add({ source, skills: ok, rootDir, log });
  return { failed, installed: status === 0 ? ok : [], status };
}

/**
 * Copy a skill from a folder source into `.agents/skills/<name>/` and link
 * it. Checks run on the staged copy; if linking fails the skill goes back.
 * Throws with a Fix line when the skill cannot be added.
 *
 * @param {{
 *   rootDir: string,
 *   sourceRoot: string,
 *   label: string,
 *   name: string,
 *   staging: string,
 *   link?: typeof linkSkills,
 * }} options
 * @returns {string} the installed folder, as a `/` path
 */
export function addDirSkill({
  rootDir,
  sourceRoot,
  label,
  name,
  staging,
  link = linkSkills,
}) {
  const rel = findItem(sourceRoot, 'skill', name);
  if (rel === null) {
    throw new Error(
      `${missingItemMessage(label, 'skill', name, listItems(sourceRoot))}\nFix: check the skill name`
    );
  }
  const staged = path.join(staging, 'skills', name);
  const { links } = copyItem(path.join(sourceRoot, rel), staged);
  const problems = fileProblems(staged, links);
  const declared = skillName(
    fs.existsSync(path.join(staged, 'SKILL.md'))
      ? fs.readFileSync(path.join(staged, 'SKILL.md'), 'utf8')
      : null
  );
  if (declared !== name) {
    problems.push(`SKILL.md: name must be "${name}" (the folder name)`);
  }
  if (problems.length > 0) {
    throw new Error(
      `skill ${name}: ${problems.join('; ')}.\nFix: fix the skill in ${label}, then add it again`
    );
  }
  const taken = takenProblem(rootDir, name, readLocks(rootDir));
  if (taken) throw new Error(taken);
  const dest = resolveUnder(rootDir, [...SKILLS_DIR.split(path.sep), name]);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(staged, dest);
  try {
    const failed = link({ rootDir }).filter(
      (result) => result.name === name && PROBLEM_STATUSES.has(result.status)
    );
    if (failed.length > 0) {
      throw new Error(
        `could not link it (${failed.map((r) => `${toPosix(path.join(r.target, r.name))} ${r.status}`).join(', ')})`
      );
    }
  } catch (error) {
    fs.renameSync(dest, staged);
    link({ rootDir });
    throw new Error(
      `skill ${name}: ${error instanceof Error ? error.message : error}; nothing was added.\nFix: resolve the conflict, then add it again`
    );
  }
  return toPosix(path.join(SKILLS_DIR, name));
}

/**
 * Remove an added or local skill: plan the trash move first (it refuses a
 * folder holding a `.git` or a secret-looking file, including `.env*`), move
 * the folder, drop its local lock entry, then prune links. If the lock
 * cannot be written, the folder is moved back.
 *
 * @param {{ rootDir: string, name: string, now?: Date, link?: typeof linkSkills }} options
 * @returns {{ trashed: string | null, lockEntry: boolean }}
 */
export function removeSkill({
  rootDir,
  name,
  now = new Date(),
  link = linkSkills,
}) {
  const nameProblem = checkName(name);
  if (nameProblem)
    throw new Error(`${nameProblem}.\nFix: kyoten plugin list --skill`);
  const { tracked, local, localSkills } = readLocks(rootDir);
  if (OWNED_SKILLS.includes(name) || Object.hasOwn(tracked, name)) {
    throw new Error(
      `skill ${name} is built in and cannot be removed.\nFix: kyoten plugin list --skill`
    );
  }
  const dir = resolveUnder(rootDir, [...SKILLS_DIR.split(path.sep), name]);
  const exists = Boolean(fs.lstatSync(dir, { throwIfNoEntry: false }));
  const lockEntry = Object.hasOwn(localSkills, name);
  if (!exists && !lockEntry) {
    throw new Error(`no skill named ${name}.\nFix: kyoten plugin list --skill`);
  }
  if (exists) {
    const secrets = fileProblems(dir, []).filter((p) =>
      p.includes('looks like a secret')
    );
    if (secrets.length > 0) {
      throw new Error(
        `skill ${name} holds ${secrets[0].split(':')[0]}, which looks like a secret; nothing was removed (the trash deletes for good after 7 days).\nFix: move that file out of ${toPosix(path.join(SKILLS_DIR, name))}, or delete the folder yourself`
      );
    }
    planRemoval({ rootDir, scopes: [rootDir], target: dir, cwd: rootDir });
  }
  /** @type {string | null} */
  let trashed = null;
  if (exists) {
    const { moved } = trashPaths({
      rootDir,
      scopes: [rootDir],
      paths: [dir],
      cwd: rootDir,
      now,
    });
    trashed = moved[0].to;
  }
  if (lockEntry && local) {
    const skills = { ...local.skills };
    delete skills[name];
    try {
      writeSkillsLock(path.join(rootDir, LOCAL_LOCK_FILE), {
        ...local,
        skills,
      });
    } catch (error) {
      if (trashed) fs.renameSync(trashed, dir);
      throw error;
    }
  }
  link({ rootDir });
  return {
    trashed: trashed && toPosix(path.relative(rootDir, trashed)),
    lockEntry,
  };
}
