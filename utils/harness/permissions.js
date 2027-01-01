/**
 * The workspace's guardrails outside Claude Code, from the one list Claude
 * Code enforces natively: `.claude/settings.json` `permissions`.
 *
 * - Codex: `Bash(...)` deny entries become execpolicy `forbidden` rules and
 *   ask entries `prompt` rules (`.codex/rules/workspace.rules`, written by
 *   `pnpm harness sync`). Codex splits `bash -lc` scripts into commands
 *   before it applies them. The guard checks patches and original Windows
 *   shell commands before Codex adds its PowerShell host.
 * - DSH has no command rules: the guard hook (`.claude/hooks/guard.js`)
 *   denies or asks for its shell commands, reads, and edits.
 *
 * A guardrail, not a sandbox: like Claude's own rules, a determined command
 * can get around a prefix match. Pure; no I/O.
 */
import { RTK_FLAGS, RTK_PASSTHROUGH, toolEvent } from './input.js';
import { powerShellCommands } from './powershell.js';

/**
 * @typedef {{ deny: { commands: string[][], read: string[], edit: string[] }, ask: { commands: string[][], edit: string[] } }} Permissions
 * @typedef {{ decision: 'deny' | 'ask', reason: string }} GuardDecision
 */

const RULE_RE = /^(\w+)\((.*)\)$/;
/** Better ways to do what a denied command does. */
const ALTERNATIVES = {
  rm: 'Use pnpm task rm <path> instead: it moves files to tasks/.trash/ (AGENTS.md §1).',
  npm: 'Use pnpm instead (AGENTS.md §1).',
};
const DENIED =
  'Not allowed in this workspace (.claude/settings.json permissions.deny; AGENTS.md §1).';
const POWERSHELL_HOSTS = new Set(['pwsh', 'powershell']);
const ASK =
  'Ask the user first (.claude/settings.json permissions.ask; AGENTS.md §1).';
const RTK_RUN =
  'rtk run hides the command it runs from these rules: ask the user first, or run the command without rtk.';
const SHELLS = new Set(['bash', 'sh', 'zsh']);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * The words a `Bash(...)` rule matches at the start of a command:
 * `Bash(rm:*)` and `Bash(npm *)` are prefixes; anything else, the command.
 *
 * @param {string} body
 */
const commandWords = (body) =>
  body
    .replace(/(?::\*| \*)$/, '')
    .trim()
    .split(/\s+/);

/**
 * @param {unknown} list
 * @returns {{ tool: string, body: string }[]}
 */
function parseRules(list) {
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const match = typeof entry === 'string' ? RULE_RE.exec(entry) : null;
    return match ? [{ tool: match[1], body: match[2] }] : [];
  });
}

/**
 * The rules from `.claude/settings.json` that the other harnesses can
 * enforce: commands (deny and ask), and protected paths for reads and edits.
 * Other kinds (WebFetch domains, MCP tools) stay Claude-only.
 *
 * @param {unknown} settings
 * @returns {Permissions}
 */
export function readPermissions(settings) {
  const permissions = /** @type {any} */ (settings)?.permissions ?? {};
  const deny = parseRules(permissions.deny);
  const ask = parseRules(permissions.ask);
  /** @param {{ tool: string, body: string }[]} rules @param {string[]} tools */
  const bodies = (rules, tools) =>
    rules.filter((rule) => tools.includes(rule.tool)).map((rule) => rule.body);
  return {
    deny: {
      commands: bodies(deny, ['Bash']).map(commandWords),
      read: bodies(deny, ['Read']),
      edit: bodies(deny, ['Edit', 'Write']),
    },
    ask: {
      commands: bodies(ask, ['Bash']).map(commandWords),
      edit: bodies(ask, ['Edit', 'Write']),
    },
  };
}

/** @param {string[]} words */
const justification = (words) =>
  ALTERNATIVES[/** @type {keyof typeof ALTERNATIVES} */ (words.join(' '))] ??
  DENIED;

/**
 * `.codex/rules/workspace.rules`: one execpolicy prefix rule per command
 * rule. When several prefixes match, Codex applies the strictest decision.
 *
 * @param {Permissions} permissions
 * @returns {string}
 */
export function renderCodexRules(permissions) {
  /**
   * @param {(string | string[])[]} words a list entry is alternatives
   * @param {'forbidden' | 'prompt'} decision
   * @param {string} why
   */
  const rule = (words, decision, why) =>
    [
      'prefix_rule(',
      `    pattern = [${words.map((word) => (Array.isArray(word) ? `[${word.map((alt) => JSON.stringify(alt)).join(', ')}]` : JSON.stringify(word))).join(', ')}],`,
      `    decision = "${decision}",`,
      `    justification = ${JSON.stringify(why)},`,
      ')',
    ].join('\n');
  /**
   * Each rule as written and behind rtk (`rtk rm`, `rtk proxy rm`), which
   * agents set up for rtk-ai/rtk put before every command.
   *
   * @param {(string | string[])[]} words
   * @param {'forbidden' | 'prompt'} decision
   * @param {string} why
   */
  const wrapped = (words, decision, why) =>
    [
      words,
      ['rtk', ...words],
      ['rtk', RTK_PASSTHROUGH, ...words],
      ['rtk', RTK_FLAGS, ...words],
      ['rtk', RTK_FLAGS, RTK_PASSTHROUGH, ...words],
    ].map((w) => rule(w, decision, why));
  // `rtk run '<line>'` hides its command in one argument, which prefix
  // rules cannot look into: ask before each one.
  const rtkRun = [
    ['rtk', 'run'],
    ['rtk', RTK_FLAGS, 'run'],
  ].map((w) => rule(w, 'prompt', RTK_RUN));
  const rules = [
    ...permissions.deny.commands.flatMap((words) => {
      const [name] = words;
      if (words.length !== 1 || !POWERSHELL_HOSTS.has(name))
        return wrapped(words, 'forbidden', justification(words));
      // Opaque PowerShell scripts are evaluated as an absolute host path.
      // Keep direct names forbidden without matching that path by basename.
      // The Windows PreToolUse guard sees explicit paths before wrapping.
      const exe = name + '.exe';
      return [
        `host_executable(name="${exe}", paths=[])`,
        ...wrapped(
          [[name, exe]],
          'forbidden',
          'Direct PowerShell launches are restricted. Submit the command itself.'
        ),
      ];
    }),
    ...permissions.ask.commands.flatMap((words) =>
      wrapped(words, 'prompt', ASK)
    ),
    ...rtkRun,
  ];
  return [
    '# Generated by pnpm harness sync from .claude/settings.json permissions; do not edit.',
    '# Codex loads it in a trusted project. Test: codex execpolicy check --rules .codex/rules/workspace.rules -- <command>',
    '',
    rules.join('\n\n'),
    '',
  ].join('\n');
}

/** Words that start a command but are not it. */
const LEADERS = new Set([
  'then',
  'do',
  'else',
  'elif',
  '!',
  'env',
  'command',
  'exec',
  'nohup',
  'time',
  'xargs',
]);
/** Wrappers whose own options come before the command (`env -i rm`). */
const OPTION_WRAPPERS = new Set(['env', 'nohup', 'time', 'xargs', 'sudo']);
/** Git global options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree']);
const GIT_FLAG_OPTIONS =
  /^(?:--git-dir=|--work-tree=|--namespace=|--no-pager$|--paginate$|-c.+=)/;
/** `$(…)` and backtick substitutions, which run inside double quotes. */
const SUBSTITUTION_RE = /\$\(([^)]*)\)|`([^`]*)`/g;
const SEPARATORS = new Set(['&', '|', ';', '\n', '(', ')', '{', '}', '`']);
/** A heredoc operator and its delimiter (not `<<<`, a here-string). */
const HEREDOC_RE = /^<<(?!<)(-?)[ \t]*(['"]?)([A-Za-z0-9_.-]+)\2/;

/**
 * The words of each command in a shell line, quotes removed. Splits at
 * `& | ; ( ) { }`, newlines, and backticks outside quotes, so a quoted
 * `;` or `&&` stays in its word. Command substitutions inside double
 * quotes come back as extra lines in `nested`. A heredoc's body (`<<EOF`,
 * `<<-EOF`, `<<'EOF'`) is data, not commands: it is skipped up to its
 * delimiter line, or to the end when that line never comes (as in bash).
 *
 * @param {string} line
 * @param {{ windowsPaths?: boolean }} [options]
 * @returns {{ commands: string[][], nested: string[] }}
 */
function tokenize(line, { windowsPaths = false } = {}) {
  /** @type {string[][]} */
  const commands = [];
  /** @type {string[]} */
  const nested = [];
  /** @type {string[]} */
  let words = [];
  /** @type {string | null} */
  let word = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  /** @type {{ delimiter: string, tabs: boolean }[]} */
  let heredocs = [];
  /** Skip the bodies of the heredocs opened on the line that just ended. */
  const skipHeredocs = () => {
    for (const { delimiter, tabs } of heredocs) {
      let end = i;
      for (;;) {
        const next = line.indexOf('\n', end);
        const text = line.slice(end, next === -1 ? line.length : next);
        end = next === -1 ? line.length : next + 1;
        if ((tabs ? text.replace(/^\t+/, '') : text) === delimiter) break;
        if (next === -1) break;
      }
      i = end;
    }
    heredocs = [];
  };
  let i = 0;
  while (i < line.length) {
    const char = line[i];
    const heredoc =
      char === '<' && line[i - 1] !== '<'
        ? HEREDOC_RE.exec(line.slice(i, i + 256))
        : null;
    if (heredoc) {
      endWord();
      heredocs.push({ delimiter: heredoc[3], tabs: heredoc[1] === '-' });
      i += heredoc[0].length;
    } else if (char === '\n' && heredocs.length > 0) {
      endCommand();
      i++;
      skipHeredocs();
    } else if (char === "'") {
      const end = line.indexOf("'", i + 1);
      const stop = end === -1 ? line.length : end;
      word = (word ?? '') + line.slice(i + 1, stop);
      i = stop + 1;
    } else if (char === '"') {
      let text = '';
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === '\\' && /["\\$`\n]/.test(line[i + 1] ?? '')) i++;
        text += line[i++];
      }
      i++;
      word = (word ?? '') + text;
      for (const match of text.matchAll(SUBSTITUTION_RE)) {
        nested.push(match[1] ?? match[2]);
      }
    } else if (char === '\\') {
      const next = line[i + 1];
      if (
        word !== null &&
        (windowsPaths || /^(?:[A-Za-z]:|\.{1,2}|\\)/.test(word)) &&
        next &&
        !/[\s'"\\]/.test(next) &&
        !SEPARATORS.has(next)
      ) {
        word += '\\';
        i++;
      } else {
        if (next !== '\n') word = (word ?? '') + (next ?? '');
        i += 2;
      }
    } else if (SEPARATORS.has(char)) {
      endCommand();
      i++;
    } else if (/\s/.test(char)) {
      endWord();
      i++;
    } else {
      word = (word ?? '') + char;
      i++;
    }
  }
  endCommand();
  return { commands, nested };
}

/**
 * What a command line really runs, from the words of one command: leading
 * assignments and wrappers dropped, the command word by its basename, git's
 * global options skipped, and `sh -c '…'` opened. A `sudo` command is kept
 * as it is too, so a `sudo` rule still matches.
 *
 * @param {string[]} input
 * @param {string} platform
 * @returns {string[][]}
 */
function realCommands(input, platform) {
  /** @type {string[][]} */
  const found = [];
  let words = input;
  for (;;) {
    while (words.length > 0 && ASSIGNMENT_RE.test(words[0])) {
      words = words.slice(1);
    }
    if (words.length === 0) return found;
    const base = words[0].split(/[\\/]/).pop() || words[0];
    const ext = /\.(?:exe|cmd|bat|ps1)$/i;
    const stripped = base.replace(ext, '');
    const command =
      platform === 'win32' || ext.test(base)
        ? stripped.toLowerCase()
        : stripped;
    words = [command, ...words.slice(1)];
    const [first] = words;
    if (first === 'rtk') {
      // rtk [-v…] [proxy|bypass|…] <command>, or rtk run '<shell line>'.
      words = words.slice(1);
      while (words[0]?.startsWith('-')) words = words.slice(1);
      if (words[0] === 'run') {
        // `rtk run` passes its words to `sh -c`, quoted as one or not.
        let line = words.slice(1);
        while (line[0]?.startsWith('-')) line = line.slice(1);
        return [
          ...found,
          ['rtk', 'run'],
          ...simpleCommands(line.join(' '), platform),
        ];
      }
      if (RTK_PASSTHROUGH.includes(words[0])) words = words.slice(1);
      continue;
    }
    if (!LEADERS.has(first) && first !== 'sudo') break;
    if (first === 'sudo') found.push(words);
    words = words.slice(1);
    if (OPTION_WRAPPERS.has(first)) {
      while (words[0]?.startsWith('-')) words = words.slice(1);
    }
  }
  if (words[0] === 'git') {
    let i = 1;
    while (i < words.length) {
      if (GIT_VALUE_OPTIONS.has(words[i])) i += 2;
      else if (GIT_FLAG_OPTIONS.test(words[i])) i++;
      else break;
    }
    words = ['git', ...words.slice(i)];
  }
  if (SHELLS.has(words[0]) && /^-\w*c$/.test(words[1] ?? '')) {
    return [...found, ...simpleCommands(words[2] ?? '', platform)];
  }
  return [...found, words];
}

/**
 * The simple commands in a shell line, each as the words it really runs
 * (see `realCommands`). Not a shell parser: it follows quotes, separators,
 * and common wrappers, which is what a prefix guardrail needs.
 *
 * @param {string} line
 * @param {string} [platform]
 * @returns {string[][]}
 */
function simpleCommands(line, platform = process.platform) {
  const { commands, nested } = tokenize(line);
  const winCommands = line.includes('\\')
    ? tokenize(line, { windowsPaths: true }).commands
    : [];
  return [
    ...commands.flatMap((words) => realCommands(words, platform)),
    ...winCommands.flatMap((words) => realCommands(words, platform)),
    ...nested.flatMap((text) => simpleCommands(text, platform)),
  ];
}
/**
 * The first prefix that any simple command in `command` starts with.
 *
 * @param {string} command
 * @param {string[][]} prefixes
 * @param {{ platform?: string }} [options]
 * @returns {string[] | null}
 */
export function commandMatch(
  command,
  prefixes,
  { platform = process.platform } = {}
) {
  for (const words of simpleCommands(command, platform)) {
    const found = prefixes.find((prefix) =>
      prefix.every((word, i) => words[i] === word)
    );
    if (found) return found;
  }
  return null;
}

const CASE_INSENSITIVE = new Set(['darwin', 'win32']);
const DRIVE_ROOT = /^[A-Za-z]:(?=\/)/;
const WINDOWS_ROOT = /^(?:[A-Za-z]:(?=\/)|\/\/[^/]+\/+[^/]+)/;

/**
 * Use forward slashes and compare ordinary, extended-length (`\\?\`), and
 * device (`\\.\`) Windows paths by their drive or UNC share path.
 * @param {string} value
 * @param {string} platform
 */
function toSlash(value, platform) {
  const slashed = value.replace(/\\/g, '/');
  return platform === 'win32'
    ? slashed
        .replace(/^\/\/[?.]\/UNC\//i, '//')
        .replace(/^\/\/[?.]\/([A-Za-z]:\/)/, '$1')
    : slashed;
}

/**
 * Whether an absolute path matches a Claude permission path pattern:
 * `./` is the project, `~/` home, `//` the filesystem root; `*` is one path
 * segment's characters, `**` any depth.
 *
 * @param {string} file absolute
 * @param {string} pattern
 * @param {{ projectDir: string, home: string, platform?: string }} where
 *   macOS and Windows file systems ignore case by default, so on those
 *   platforms (`platform`, default this one) the comparison does too.
 */
export function pathMatches(
  file,
  pattern,
  { projectDir, home, platform = process.platform }
) {
  const anchor = pattern.startsWith('./')
    ? projectDir
    : pattern.startsWith('~/')
      ? home
      : null;
  const anchored =
    anchor !== null
      ? `${toSlash(anchor, platform).replace(/\/+$/, '')}/${pattern.slice(2)}`
      : pattern.startsWith('//')
        ? pattern.slice(2)
        : pattern;
  const source = anchored
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) =>
      part === '**/'
        ? '(?:.*/)?'
        : part === '**'
          ? '.*'
          : part === '*'
            ? '[^/]*'
            : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('');
  const flags = CASE_INSENSITIVE.has(platform) ? 'i' : '';
  return new RegExp(`^${source}$`, flags).test(toSlash(file, platform));
}

/**
 * Resolve relative, absolute, and home-relative paths with forward slashes.
 * Collapse dot segments and repeated separators below the root, preserving a
 * POSIX root, drive, or Windows UNC server and share.
 *
 * @param {string} cwd
 * @param {string} file
 * @param {string} home a leading `~/` means this
 * @param {string} platform
 */
function absolute(cwd, file, home, platform) {
  const f = toSlash(file, platform);
  const expanded = f.startsWith('~/')
    ? `${toSlash(home, platform)}/${f.slice(2)}`
    : f;
  const cwdSlash = toSlash(cwd, platform);
  const rootPattern = platform === 'win32' ? WINDOWS_ROOT : DRIVE_ROOT;
  const fileRoot = rootPattern.exec(expanded)?.[0];
  const root = fileRoot ?? rootPattern.exec(cwdSlash)?.[0] ?? '';
  const full = fileRoot
    ? expanded
    : expanded.startsWith('/')
      ? `${root}${expanded}`
      : `${cwdSlash}/${expanded}`;
  const body = full.slice(root.length);
  /** @type {string[]} */
  const out = [];
  for (const part of body.split('/')) {
    if (part === '..') {
      if (out.at(-1) !== '') out.pop();
    } else if (part !== '.' && (part !== '' || out.length === 0)) {
      out.push(part);
    }
  }
  const normalized = out.join('/') || '/';
  return `${root.replace(/^(\/\/[^/]+)\/+/, '$1/')}${normalized}`;
}

// AGENTS.md §1 applies to the whole path, even outside the project via a
// symlink. Some settings only cover the root or a specific home directory.
const CODEX_PROTECTED_READS = [
  '**/.env*',
  '**/.env*/**',
  '**/secrets/**',
  '**/.ssh/**',
  '**/.aws/**',
  '**/*.pem',
  '**/*.key',
  '**/credentials.json',
];

const CONTENT_COMMANDS = new Set([
  'get-content',
  'gc',
  'cat',
  'type',
  'select-string',
  'sls',
]);

/** Inspect the submitted text, before Codex adds its host program. Never
 * evaluate arguments or reconstruct a script from the parsed words.
 * @param {string} script
 */
function windowsCommands(script) {
  const commands = powerShellCommands(script, (words, quoted) => {
    const name = words[0].toLowerCase();
    if (name === 'get-item' || name === 'gi')
      return contentPaths(words, quoted);
    if (name === 'join-path') return joinedPaths(words, quoted);
    return [];
  });
  if (!commands) return null;
  return commands.flatMap(({ words: input, quoted }) => {
    if (input[0].toLowerCase() === 'return' && quoted.has(1)) return [];
    const words =
      input[0] === '.' || input[0].toLowerCase() === 'return'
        ? input.slice(1)
        : input;
    return realCommands(words, 'win32').map((args) => ({
      words: args,
      quoted: new Set([...quoted].map((i) => i - (input.length - args.length))),
    }));
  });
}
/**
 * Codex owns approval prompts. PreToolUse cannot ask, and an opaque
 * script may never reach the matching prompt rule. Require the operation
 * on its own in a form the native prefix matcher can inspect.
 * @param {string} script
 * @param {string[]} prefix
 */
function nativePrompt(script, prefix) {
  const words = script.match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s]+/g) ?? [];
  // Match the same optional wrappers as renderCodexRules.
  let offset = 0;
  if (words[0] === 'rtk') {
    offset++;
    if (RTK_FLAGS.includes(words[offset])) offset++;
    if (prefix[0] === 'rtk') prefix = prefix.slice(1);
    else if (RTK_PASSTHROUGH.includes(words[offset])) offset++;
  }
  return (
    prefix.every((word, i) => words[i + offset] === word) &&
    !/[\r\n]/.test(script) &&
    words.every(
      (word) =>
        /^(?:[\w./:\\=~-]+|"[\w ./:\\=~-]*"|'[\w ./:\\=~-]*')$/.test(word) &&
        (!word.startsWith('--') || /^--[a-z-]+(?:=[\w./:\\~-]+)?$/i.test(word))
    )
  );
}

/**
 * Bind named Join-Path parameters before filling positional slots. A
 * comma list belongs to one parameter. Switches have no separate value,
 * and common parameter values never become path components.
 * @param {string[]} words
 * @param {Set<number>} quoted
 */
function joinedPaths(words, quoted) {
  /** @type {Map<string, string[]>} */
  const named = new Map();
  /** @type {string[][]} */
  const positional = [];
  for (let i = 1; i < words.length; i++) {
    const option = quoted.has(i)
      ? null
      : /^-([a-z]+)(?::(.*))?$/i.exec(words[i]);
    const name = option?.[1].toLowerCase();
    if (name && /^(resolve|verbose|vb|debug|db)$/.test(name)) continue;
    const first = option ? option[2] || words[++i] : words[i];
    const values = [first];
    while (words[i + 1] === ',' && !quoted.has(i + 1)) {
      i += 2;
      values.push(words[i]);
    }
    if (name) named.set(name === 'pspath' ? 'path' : name, values);
    else positional.push(values);
  }
  const parents = named.get('path') ?? positional.shift();
  const child = named.get('childpath') ?? positional.shift();
  if (!parents || !child) return [];
  const parts = child.concat(
    named.get('additionalchildpath') ?? positional.flat()
  );
  if (parts.some((part) => !part)) return [];
  const suffix = parts.join('/');
  return parents.map((parent) => (parent ? parent + '/' + suffix : ''));
}

/** Track list values separately from switches and search expressions.
 * @param {string[]} words
 * @param {Set<number> | undefined} quoted
 */
function contentPaths(words, quoted) {
  const paths = [];
  let pattern = words[0] === 'select-string' || words[0] === 'sls';
  let next = '';
  let previous = '';
  for (let i = 1; i < words.length; i++) {
    const arg = words[i];
    const literal = quoted?.has(i);
    if (!literal && arg === ',') {
      next = previous;
      continue;
    }
    if (!next && !literal) {
      const option =
        /^-(pattern|delimiter|exclude|include|encoding|context|totalcount|head|first|tail|last|readcount|culture|filter|erroraction|ea)(:|$)/i.exec(
          arg
        );
      if (option) {
        if (option[2] && option[0].length < arg.length) previous = 'data';
        else next = 'data';
        if (option[1].toLowerCase() === 'pattern') pattern = false;
        continue;
      }
      if (/^-(literalpath|path):?$/i.test(arg)) {
        next = 'path';
        continue;
      }
      if (
        /^-(raw|list|quiet|simplematch|casesensitive|notmatch|allmatches|force)$/i.test(
          arg
        )
      )
        continue;
      if (/^-(literalpath|path):/i.test(arg)) next = 'path';
    }
    if (!next && pattern) {
      next = 'data';
      pattern = false;
    }
    previous = next || 'path';
    if (previous === 'path')
      paths.push(arg.replace(/^-(?:literalpath|path):/i, ''));
    next = '';
  }
  return paths;
}

const LOCATION_COMMANDS = new Set([
  'cd',
  'sl',
  'chdir',
  'set-location',
  'pushd',
  'push-location',
  'popd',
  'pop-location',
]);

/** @param {string} path */
function fileSystemPath(path) {
  const file = path.replace(
    /^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i,
    ''
  );
  // A drive-relative path depends on the current location of another drive.
  return file.includes('::') ||
    /^[A-Za-z]:(?![\\/])/.test(file) ||
    (path && !file)
    ? null
    : file;
}

/**
 * @param {string} script
 * @param {Permissions} permissions
 * @param {string} base
 * @param {string} home
 * @param {(files: string[]) => GuardDecision | null} checkReads
 * @returns {GuardDecision | null}
 */
function checkWindowsCommand(script, permissions, base, home, checkReads) {
  const commands = windowsCommands(script);
  if (!commands)
    return {
      decision: 'deny',
      reason: 'Use a literal command name and simpler PowerShell expressions.',
    };
  const files = [];
  let location = base;
  const prompts = [...permissions.ask.commands, ['rtk', 'run']];
  for (const { words, quoted } of commands) {
    // PowerShell command names are case insensitive. Git flags are not.
    const startsWith = (/** @type {string[]} */ prefix) =>
      prefix.every(
        (word, i) => (i === 0 ? word.toLowerCase() : word) === words[i]
      );
    const denied = permissions.deny.commands.find(startsWith);
    if (denied) return { decision: 'deny', reason: justification(denied) };
    const ask = prompts.find(startsWith);
    if (ask && !nativePrompt(script, ask)) {
      return {
        decision: 'deny',
        reason:
          'Use a simpler standalone command that Codex can inspect for approval.',
      };
    }
    if (LOCATION_COMMANDS.has(words[0])) {
      const args = words
        .slice(1)
        .filter((arg) => !/^-(literalpath|path)$/i.test(arg))
        .map((arg) => arg.replace(/^-(?:literalpath|path):/i, ''));
      // The location may be conditional or fail. Check both possible roots
      // for one static change and reject ambiguous relative reads.
      const dest = args.length === 1 ? fileSystemPath(args[0]) : null;
      location =
        location === base && dest && !/[$*?[\]]/.test(dest)
          ? absolute(base, dest === '~' ? home : dest, home, 'win32')
          : '';
      continue;
    }
    if (!CONTENT_COMMANDS.has(words[0])) continue;
    for (const path of contentPaths(words, quoted)) {
      const value = fileSystemPath(path);
      if (value === null)
        return {
          decision: 'deny',
          reason:
            'Use a filesystem path relative to the working directory or a full path with a drive root.',
        };
      if (!value) continue;
      if (!location && !WINDOWS_ROOT.test(toSlash(value, 'win32')))
        return {
          decision: 'deny',
          reason:
            'Use an absolute path or submit the read separately after changing location.',
        };
      if (
        value
          .split(/[\\/]/)
          .some((part) => part !== '.' && part !== '..' && /[. ]$/.test(part))
      )
        return {
          decision: 'deny',
          reason: 'Ambiguous Windows read path ending in a space or dot.',
        };
      files.push(absolute(base, value, home, 'win32'));
      if (location && location !== base)
        files.push(absolute(location, value, home, 'win32'));
    }
  }
  return files.length ? checkReads(files) : null;
}

/**
 * What the guard hook says about a tool call: deny an edit or a read of a
 * protected path, or check the harness's shell input. Null leaves native
 * permissions and sandbox decisions in charge.
 *
 * @param {Record<string, any>} input PreToolUse payload
 * @param {Permissions} permissions
 * @param {{ harness: import('./input.js').Harness, projectDir: string, home: string, platform?: string, realpath?: (file: string) => string }} options
 *   `realpath` must fail soft (return its argument for a missing file); a
 *   file is checked as given and as resolved, so a symlink cannot hide it.
 * @returns {GuardDecision | null}
 */
export function guardDecision(
  input,
  permissions,
  {
    harness,
    projectDir,
    home,
    platform = process.platform,
    realpath = (file) => file,
  }
) {
  const event = toolEvent(input);
  const wheres = [
    { projectDir, home, platform },
    { projectDir: realpath(projectDir), home: realpath(home), platform },
  ];
  const base = typeof input.cwd === 'string' ? input.cwd : projectDir;
  const cwd = event.dir ? absolute(base, event.dir, home, platform) : base;
  /** @param {string[]} patterns @param {string} tool @param {'deny' | 'ask'} [decision] @param {string[]} [files] */
  const protectedFile = (
    patterns,
    tool,
    decision = 'deny',
    files = event.files
  ) => {
    for (const file of files) {
      const full = absolute(cwd, file, home, platform);
      const targets = [full, realpath(full)];
      const pattern = patterns.find((p) =>
        wheres.some((where) =>
          targets.some((target) => pathMatches(target, p, where))
        )
      );
      if (pattern) {
        if (event.kind === 'shell') {
          return /** @type {const} */ ({
            decision: 'deny',
            reason: `Protected read path (${pattern}).`,
          });
        }
        return /** @type {GuardDecision} */ ({
          decision,
          reason:
            decision === 'ask'
              ? `Ask the user before editing ${file} (.claude/settings.json permissions.ask ${tool}(${pattern})).`
              : `${file} is protected in this workspace (.claude/settings.json permissions.deny ${tool}(${pattern}); AGENTS.md §1).`,
        });
      }
    }
    return null;
  };
  const edit =
    event.kind === 'edit'
      ? (protectedFile(permissions.deny.edit, 'Edit') ??
        protectedFile(permissions.ask.edit, 'Edit', 'ask'))
      : null;
  if (edit?.decision === 'deny') return edit;
  if (event.kind === 'read')
    return protectedFile(permissions.deny.read, 'Read');
  // A shell request containing a patch has two surfaces to check.
  if (
    harness === 'codex' &&
    platform === 'win32' &&
    (event.kind === 'shell' || event.name === 'Bash')
  ) {
    return (
      checkWindowsCommand(event.command, permissions, base, home, (files) =>
        protectedFile(
          [...permissions.deny.read, ...CODEX_PROTECTED_READS],
          'Read',
          'deny',
          files
        )
      ) ?? edit
    );
  }
  if (edit) return edit;
  if (event.kind !== 'shell' || (harness !== 'dsh' && harness !== 'agy'))
    return null;
  const denied = commandMatch(event.command, permissions.deny.commands, {
    platform,
  });
  if (denied) return { decision: 'deny', reason: justification(denied) };
  return commandMatch(event.command, permissions.ask.commands, { platform })
    ? { decision: 'ask', reason: ASK }
    : null;
}
