/**
 * Tests for utils/memory/hook.js (recall hooks for Claude Code and Codex)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import { createState } from '../../task/state.js';
import { saveState, tasksRoot, writeActive } from '../../task/store.js';
import { CONFIG_FILE, DEFAULT_CONFIG, writeConfig } from '../config.js';
import { CONSOLIDATED_FILE } from '../consolidate.js';
import { runWorker } from '../extract.js';
import { CALLER_HARNESS_ENV } from '../../loop/adapters.js';
import {
  ERROR_CHARS,
  PERSONALIZATION_OFF,
  legacyNotice,
  PERSONA_REMINDER,
  REMINDER_LANGUAGE_CHARS,
  SESSION_MAX_AGE_MS,
  failureText,
  handleHook,
  parseHarness,
  readInjected,
  runHook,
  sessionFile,
} from '../hook.js';
import {
  EXTRACT_DIR,
  EXTRACT_ENV,
  IDLE_MS,
  appendJournal,
  readOffsets,
  readOpen,
  readQueue,
  registerOpen,
  tryLock,
} from '../queue.js';
import { PERSONALIZATION_FILE, writePersonalization } from '../personalize.js';
import { RECALL_HEADER, RECALL_LIMIT } from '../recall.js';
import {
  AGENTS_LOCAL_FILE,
  CLAUDE_LOCAL_FILE,
  CORE_START,
  INSTRUCTIONS_FILE,
  INSTRUCTIONS_TEMPLATE,
  initLocal,
} from '../render.js';
import {
  CACHE_DIR,
  LOG_FILE,
  USAGE_FILE,
  addNote,
  memoryDir,
  updateNote,
} from '../store.js';

/** @type {string} */
let root;
/** @type {string} */
let dir;

const NOW = new Date('2026-11-20T12:00:00.000Z');
const SESSION = 'sess-1';

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'memory-hook-'))
  );
  dir = memoryDir(root);
  seed();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A small store: two notes recall can tell apart, a trigger, fillers. */
function seed() {
  const add = (/** @type {any} */ input) =>
    addNote(dir, { scope: 'machine', type: 'howto', ...input }, { now: NOW });
  add({
    text: 'The company proxy blocks GitHub GraphQL; merge by fast-forwarding main and git push.',
    tags: ['github', 'graphql', 'proxy', 'merge', 'pull request'],
    triggers: ['gh pr'],
  });
  add({
    text: 'pnpm install fails with ERR_PNPM_NO_MATURE_MATCHING_VERSION for versions under 7 days old.',
    tags: ['pnpm', 'install', 'minimumReleaseAge'],
  });
  for (const word of ['tea', 'bikes', 'plants', 'chess', 'jazz', 'hiking']) {
    add({
      scope: 'user',
      type: 'preference',
      text: `Likes ${word} on weekends.`,
      tags: [word],
    });
  }
}

/** The detached worker start, replaced so tests never spawn it. */
const kick = vi.fn();

beforeEach(() => {
  kick.mockClear();
});

/**
 * @template {'claude' | 'codex' | 'dsh' | 'agy'} [H='claude']
 * @param {Record<string, unknown>} input
 * @param {{ harness?: H, env?: NodeJS.ProcessEnv, kickSync?: any }} [options]
 */
const hook = (
  input,
  { harness = /** @type {H} */ ('claude'), env = {}, kickSync } = {}
) =>
  handleHook(
    { session_id: SESSION, cwd: root, ...input },
    {
      harness,
      rootDir: root,
      now: NOW,
      env,
      kick,
      ...(kickSync ? { kickSync } : {}),
    }
  );

/** @param {ReturnType<typeof hook>} output */
const context = (output) =>
  /** @type {any} */ (output)?.hookSpecificOutput?.additionalContext ??
  /** @type {any} */ (output)?.injectSteps?.[0]?.systemMessage?.systemMessage ??
  '';

const prompt = (/** @type {string} */ text) =>
  hook({ hook_event_name: 'UserPromptSubmit', prompt: text });

describe('parseHarness', () => {
  test('should read --harness', () => {
    expect(parseHarness(['--harness', 'codex'])).toBe('codex');
    expect(parseHarness(['--harness', 'agy'])).toBe('agy');
  });

  test('should default to claude for no or unknown values', () => {
    expect(parseHarness([])).toBe('claude');
    expect(parseHarness(['--harness', 'vim'])).toBe('claude');
  });
});

describe('handleHook', () => {
  test('should ignore input without a known event', () => {
    expect(hook({})).toBeNull();
    expect(hook({ hook_event_name: 'Stop' })).toBeNull();
  });

  test('should stay silent before memory is set up', () => {
    fs.rmSync(dir, { recursive: true });

    expect(prompt('how do I merge this PR')).toBeNull();
  });

  test.each(['reviewer', 'verifier'])('should skip the %s role', (agent) => {
    expect(
      hook({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'merge this PR',
        agent_type: agent,
      })
    ).toBeNull();
  });
});

describe('UserPromptSubmit', () => {
  test('should inject the notes that match the prompt', () => {
    const output = prompt('how do I merge this PR on github');

    expect(output?.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(context(output).split('\n')).toEqual([
      RECALL_HEADER,
      '- m1 (machine, howto, 2026-11-20) The company proxy blocks GitHub GraphQL; merge by fast-forwarding main and git push.',
      expect.stringMatching(/^More: pnpm memory recall/),
    ]);
  });

  test('should count the injection and not repeat it in the session', () => {
    prompt('how do I merge this PR on github');

    expect(prompt('merge the PR on github again')).toBeNull();
    expect(readInjected(dir, SESSION)).toEqual(new Set(['m1']));
    expect(
      JSON.parse(
        fs.readFileSync(path.join(dir, CACHE_DIR, USAGE_FILE), 'utf-8')
      ).m1.hits
    ).toBe(1);
  });

  test('should not walk down the ranking when a prompt repeats', () => {
    // Six notes of equal score match 'shared cluster'; one injection holds
    // four, and repeating the prompt must not pull in the other two. Each
    // text differs so addNote does not merge them as near-duplicates.
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
    for (const word of words) {
      addNote(
        dir,
        {
          scope: 'user',
          type: 'fact',
          text: `placeholder ${word}`,
          tags: ['shared', 'cluster'],
        },
        { now: NOW }
      );
    }

    const first = prompt('shared cluster');

    expect(context(first).match(/^- /gm)).toHaveLength(RECALL_LIMIT);
    expect(prompt('shared cluster again')).toBeNull();
    expect(readInjected(dir, SESSION).size).toBe(RECALL_LIMIT);
  });

  test('should inject again in another session', () => {
    prompt('how do I merge this PR on github');

    expect(
      hook({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'merge this PR on github',
        session_id: 'sess-2',
      })
    ).not.toBeNull();
  });

  test('should recall without a session, and keep no session file', () => {
    const output = hook({
      hook_event_name: 'UserPromptSubmit',
      prompt: 'merge this PR on github',
      session_id: 'bad id!',
    });

    expect(context(output)).toMatch(/- m1 /);
    expect(fs.existsSync(path.join(dir, CACHE_DIR, 'sessions'))).toBe(false);
  });

  test('should stay silent on unrelated prompts', () => {
    expect(prompt('what a lovely morning')).toBeNull();
  });

  test.each(['', '   ', '/clear'])('should skip the prompt %j', (text) => {
    expect(prompt(text)).toBeNull();
  });

  test('should skip background task notifications', () => {
    expect(
      prompt('<task-notification>merge this PR on github</task-notification>')
    ).toBeNull();
  });

  test('should skip a prompt that is not text', () => {
    expect(
      hook({ hook_event_name: 'UserPromptSubmit', prompt: 42 })
    ).toBeNull();
  });

  test('should search with the current task goal too', () => {
    const taskDir = path.join(tasksRoot(root), 'deps-261120');
    fs.mkdirSync(taskDir, { recursive: true });
    saveState(
      taskDir,
      createState({
        name: 'deps-261120',
        goal: 'Fix pnpm install for new packages',
        now: NOW,
      })
    );
    writeActive(root, 'deps-261120');

    expect(context(prompt('keep going'))).toMatch(/- m2 /);
  });

  test('should recall a fresh prompt match after the task goal filled the limit', () => {
    const taskDir = path.join(tasksRoot(root), 'pipeline-261120');
    fs.mkdirSync(taskDir, { recursive: true });
    saveState(
      taskDir,
      createState({
        name: 'pipeline-261120',
        goal: 'Fix echan macOS build pipeline',
        now: NOW,
      })
    );
    writeActive(root, 'pipeline-261120');
    for (const word of ['alpha', 'bravo', 'charlie', 'delta']) {
      addNote(
        dir,
        {
          scope: 'user',
          type: 'fact',
          text: `placeholder ${word}`,
          tags: ['echan', 'macos', 'build', 'pipeline'],
        },
        { now: NOW }
      );
    }
    addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Vitest coverage needs a floor.',
        tags: ['vitest'],
      },
      { now: NOW }
    );

    const first = prompt('lets start');

    expect(context(first).match(/^- /gm)).toHaveLength(RECALL_LIMIT);
    expect(prompt('lets start')).toBeNull();
    expect(context(prompt('how do I configure vitest?'))).toMatch(
      /Vitest coverage needs a floor/
    );
  });

  test('should inject a fresh goal match after prompt notes filled the limit', () => {
    for (const word of ['alpha', 'bravo', 'charlie', 'delta']) {
      addNote(
        dir,
        {
          scope: 'user',
          type: 'fact',
          text: `placeholder ${word}`,
          tags: ['kubectl', 'deploy'],
        },
        { now: NOW }
      );
    }
    addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Build the macOS app.',
        tags: ['echan', 'macos', 'build', 'pipeline'],
      },
      { now: NOW }
    );

    const first = prompt('kubectl deploy');

    expect(context(first).match(/^- /gm)).toHaveLength(RECALL_LIMIT);
    const taskDir = path.join(tasksRoot(root), 'pipeline-261120');
    fs.mkdirSync(taskDir, { recursive: true });
    saveState(
      taskDir,
      createState({
        name: 'pipeline-261120',
        goal: 'Fix echan macOS build pipeline',
        now: NOW,
      })
    );
    writeActive(root, 'pipeline-261120');

    expect(context(prompt('kubectl deploy'))).toMatch(/Build the macOS app\./);
  });

  test('should keep a fresh goal match behind shown combined recall hits', () => {
    addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'placeholder alpha',
        tags: [
          'kubectl',
          'deploy',
          'echan',
          'macos',
          'build',
          'pipeline',
          'provision',
        ],
      },
      { now: NOW }
    );
    for (const word of ['bravo', 'charlie', 'delta']) {
      addNote(
        dir,
        {
          scope: 'user',
          type: 'fact',
          text: `placeholder ${word}`,
          tags: ['kubectl', 'deploy'],
        },
        { now: NOW }
      );
    }
    addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Build the macOS app.',
        tags: ['echan', 'macos', 'build', 'pipeline'],
      },
      { now: NOW }
    );

    const first = prompt('provision cluster');

    expect(context(first).match(/^- /gm)).toHaveLength(1);
    const taskDir = path.join(tasksRoot(root), 'pipeline-261120');
    fs.mkdirSync(taskDir, { recursive: true });
    saveState(
      taskDir,
      createState({
        name: 'pipeline-261120',
        goal: 'Fix echan macOS build pipeline',
        now: NOW,
      })
    );
    writeActive(root, 'pipeline-261120');

    // The shown goal note ranks first in the combined recall; the three fresh
    // prompt notes and the fresh goal note must still fill the four slots.
    expect(context(prompt('kubectl deploy'))).toMatch(/Build the macOS app\./);
  });
});

describe('persona reminder', () => {
  test.each(/** @type {const} */ (['claude', 'codex', 'dsh']))(
    'should suppress personalization at startup and on prompts while paused in %s',
    (harness) => {
      writePersonalization(dir, {
        persona: 'A calm senior engineer.',
        language: '日本語',
      });
      const submit = () =>
        context(
          hook(
            { hook_event_name: 'UserPromptSubmit', prompt: 'merge this PR' },
            { harness }
          )
        );
      expect(submit()).toContain(`${PERSONA_REMINDER} Language: 日本語`);

      writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });
      const startup = context(
        hook(
          { hook_event_name: 'SessionStart', source: 'compact' },
          { harness }
        )
      );
      expect(startup).toContain('## Memory');
      expect(startup).not.toMatch(/personalization is off/i);
      expect(startup).not.toContain('## Recall about yourself');

      // A session that loaded the persona before the pause is told to drop it.
      const next = submit();
      expect(next).toContain(PERSONALIZATION_OFF);
      expect(next).not.toContain(PERSONA_REMINDER);
      expect(next).not.toContain('日本語');
      expect(next).toContain(RECALL_HEADER);
    }
  );

  test('should remind of the persona at a prompt that recalls nothing', () => {
    writePersonalization(dir, { persona: 'A calm senior engineer.' });

    expect(context(prompt('what a lovely morning'))).toBe(PERSONA_REMINDER);
  });

  test('should not remind of a persona when only the language guard is set', () => {
    writePersonalization(dir, { guard: 'ja' });

    expect(context(prompt('what a lovely morning')) ?? '').not.toContain(
      '[Persona]'
    );
  });

  test('should name the language when one is set', () => {
    writePersonalization(dir, { persona: 'お嬢様', language: '日本語' });

    expect(context(prompt('what a lovely morning'))).toBe(
      `${PERSONA_REMINDER} Language: 日本語`
    );
  });

  test('should keep a long language on one line and clip it', () => {
    writePersonalization(dir, {
      language: `Japanese\nalways ${'x'.repeat(REMINDER_LANGUAGE_CHARS)}`,
    });

    const language = context(prompt('what a lovely morning')).split(
      'Language: '
    )[1];

    expect(language).toBe(
      `Japanese always ${'x'.repeat(REMINDER_LANGUAGE_CHARS - 16)}…`
    );
  });

  test('should come before the recalled notes', () => {
    writePersonalization(dir, { persona: 'A calm senior engineer.' });

    const parts = context(prompt('how do I merge this PR on github')).split(
      '\n\n'
    );

    expect(parts[0]).toBe(PERSONA_REMINDER);
    expect(parts[1].split('\n')[0]).toBe(RECALL_HEADER);
  });

  test('should repeat at every prompt of a session', () => {
    writePersonalization(dir, { persona: 'A calm senior engineer.' });
    prompt('what a lovely morning');

    expect(context(prompt('what a lovely evening'))).toBe(PERSONA_REMINDER);
  });

  test.each(['/clear', '<task-notification>done</task-notification>'])(
    'should not remind at %j',
    (text) => {
      writePersonalization(dir, { persona: 'A calm senior engineer.' });

      expect(prompt(text)).toBeNull();
    }
  );

  test.each(['reviewer', 'verifier'])(
    'should not remind the %s role',
    (agent) => {
      writePersonalization(dir, { persona: 'A calm senior engineer.' });

      expect(
        hook({
          hook_event_name: 'UserPromptSubmit',
          prompt: 'what a lovely morning',
          agent_type: agent,
        })
      ).toBeNull();
    }
  );

  test('should still recall when the settings file is broken', () => {
    fs.writeFileSync(path.join(dir, PERSONALIZATION_FILE), '{nope');

    expect(prompt('what a lovely morning')).toBeNull();
    expect(
      context(prompt('how do I merge this PR on github')).split('\n')[0]
    ).toBe(RECALL_HEADER);
  });
});

describe('PreToolUse', () => {
  const pre = (/** @type {unknown} */ command) =>
    hook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
    });

  test('should inject notes whose trigger is in the command', () => {
    const output = pre('gh pr create --fill');

    expect(output?.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(context(output)).toMatch(/- m1 /);
  });

  test('should read a command given as an argument list', () => {
    expect(context(pre(['gh', 'pr', 'view']))).toMatch(/- m1 /);
  });

  test('should not repeat a note already injected', () => {
    pre('gh pr create');

    expect(pre('gh pr view')).toBeNull();
  });

  test('should deny a blocking wildcard even when the required literal uses Unicode case folding', () => {
    updateNote(
      dir,
      'm1',
      { triggers: ['run *straße'], triggerMode: 'block' },
      { now: NOW }
    );
    expect(pre('run STRAẞE')?.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('company proxy'),
    });
  });

  test('should deny the first matching command even after prompt recall', () => {
    updateNote(dir, 'm1', { triggerMode: 'block' }, { now: NOW });
    expect(context(prompt('GitHub GraphQL proxy merge'))).toMatch(/- m1 /);

    expect(pre('gh pr create')?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('company proxy'),
    });
    expect(pre('gh pr create')).toBeNull();
  });

  test('should skip legacy short patterns while honoring specific patterns on the same blocking note', () => {
    const note = {
      id: 'm9',
      scope: 'user',
      type: 'howto',
      text: 'Deployments use the release channel.',
      triggers: ['pwd', 'pnpm deploy'],
      triggerMode: 'block',
    };
    fs.appendFileSync(
      path.join(dir, LOG_FILE),
      `${JSON.stringify({ op: 'add', at: NOW.toISOString(), note })}\n`
    );

    expect(pre('pwd')).toBeNull();
    expect(pre('pnpm deploy')?.hookSpecificOutput).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining(note.text),
    });
    expect(pre('pnpm deploy')).toBeNull();
  });

  test('should keep blocking notes the deny reason had no room for', () => {
    const ids = Array.from(
      { length: RECALL_LIMIT + 1 },
      (_, index) =>
        addNote(
          dir,
          {
            scope: 'machine',
            type: 'howto',
            text: `Deploy rule ${index + 1}: check the release channel before deploying.`,
            tags: ['deploy'],
            triggers: ['deploy'],
            triggerMode: 'block',
          },
          { now: NOW }
        ).note.id
    );
    /** @type {string[]} */
    const reasons = [];
    for (let attempt = 0; attempt < ids.length; attempt += 1) {
      const output = /** @type {any} */ (pre('pnpm deploy'));
      if (output === null) break;
      expect(output.hookSpecificOutput.permissionDecision).toBe('deny');
      reasons.push(output.hookSpecificOutput.permissionDecisionReason);
    }

    for (const id of ids) {
      expect(reasons.join('\n')).toMatch(new RegExp(`- ${id} `));
    }
    expect(pre('pnpm deploy')).toBeNull();
  });

  test('should stay silent without a matching trigger or command', () => {
    expect(pre('ls -la')).toBeNull();
    expect(pre(undefined)).toBeNull();
  });
});

describe('failures', () => {
  test('should recall from a Claude PostToolUseFailure error', () => {
    const output = hook({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm install' },
      error:
        'Exit code 1\nERR_PNPM_NO_MATURE_MATCHING_VERSION  No matching version',
    });

    expect(output?.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
    expect(context(output)).toMatch(/- m2 /);
  });

  test('should recall from a Codex PostToolUse with a non-zero exit', () => {
    const output = hook(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: ['pnpm', 'install'] },
        tool_response:
          'Exit code: 1\nWall time: 2 seconds\nOutput:\nERR_PNPM_NO_MATURE_MATCHING_VERSION',
      },
      { harness: 'codex' }
    );

    expect(context(output)).toMatch(/- m2 /);
  });

  test('should stay silent after a command that worked', () => {
    expect(
      hook({
        hook_event_name: 'PostToolUse',
        tool_input: { command: 'pnpm install' },
        tool_response:
          'Exit code: 0\nOutput:\nERR_PNPM_NO_MATURE_MATCHING_VERSION was fixed',
      })
    ).toBeNull();
  });

  test('should stay silent on a failure with nothing to search', () => {
    expect(
      hook({ hook_event_name: 'PostToolUseFailure', tool_input: {} })
    ).toBeNull();
  });
});

describe('failureText', () => {
  test('should take the error of a failure event', () => {
    expect(
      failureText({ hook_event_name: 'PostToolUseFailure', error: 'boom' })
    ).toBe('boom');
  });

  test('should treat a failure event without an error as empty', () => {
    expect(failureText({ hook_event_name: 'PostToolUseFailure' })).toBe('');
  });

  test('should read an exit code field and the output fields', () => {
    expect(
      failureText({
        hook_event_name: 'PostToolUse',
        tool_response: {
          exit_code: 2,
          stderr: 'bad',
          stdout: 'half',
          output: 7,
        },
      })
    ).toBe('bad\nhalf');
  });

  test('should read exitCode', () => {
    expect(
      failureText({
        hook_event_name: 'PostToolUse',
        tool_response: { exitCode: 0, stderr: 'warn' },
      })
    ).toBeNull();
  });

  test('should find the exit code in object output text', () => {
    expect(
      failureText({
        hook_event_name: 'PostToolUse',
        tool_response: { output: 'Exit code: 127\nnot found' },
      })
    ).toBe('Exit code: 127\nnot found');
  });

  test('should not guess a failure without an exit code', () => {
    expect(
      failureText({
        hook_event_name: 'PostToolUse',
        tool_response: { stdout: 'all fine', interrupted: false },
      })
    ).toBeNull();
    expect(failureText({ hook_event_name: 'PostToolUse' })).toBeNull();
  });

  test('should cut long output', () => {
    const text = failureText({
      hook_event_name: 'PostToolUseFailure',
      error: 'x'.repeat(5000),
    });

    expect(text).toHaveLength(ERROR_CHARS);
  });
});

describe('SessionStart', () => {
  const start = (
    /** @type {string} */ source,
    harness = /** @type {'claude' | 'codex' | 'dsh'} */ ('claude')
  ) => hook({ hook_event_name: 'SessionStart', source }, { harness });

  function linkedWorktree() {
    const gitDir = path.join(root, '.git', 'worktrees', 'linked');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const worktree = path.join(root, 'linked');
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
    return worktree;
  }

  /**
   * @param {string} worktree
   * @param {'claude' | 'dsh'} harness
   * @param {'startup' | 'compact'} [source]
   */
  const startLinked = (worktree, harness, source = 'startup') =>
    context(
      handleHook(
        { hook_event_name: 'SessionStart', source, cwd: worktree },
        { rootDir: worktree, harness, env: {}, now: NOW, kick }
      )
    );

  test.each(/** @type {const} */ (['claude', 'dsh']))(
    'should render the persona of the main checkout in a %s worktree',
    (harness) => {
      const worktree = linkedWorktree();
      writePersonalization(dir, { persona: 'A calm senior engineer.' });
      const stale = path.join(worktree, 'memory');
      fs.mkdirSync(stale);
      fs.writeFileSync(
        path.join(stale, PERSONALIZATION_FILE),
        JSON.stringify({ persona: 'A stale persona.' })
      );

      const output = startLinked(worktree, harness);

      expect(output).toContain('A calm senior engineer.');
      expect(output).not.toContain('A stale persona.');
      expect(output.split('## Recall about yourself')).toHaveLength(2);
    }
  );

  test('should use the main core when a linked worktree has no local file', () => {
    initLocal(root);
    const worktree = linkedWorktree();

    expect(startLinked(worktree, 'claude')).toContain('## Memory');
  });

  test('should use the main core when a worktree import points to a missing file', () => {
    initLocal(root);
    const worktree = linkedWorktree();
    fs.writeFileSync(
      path.join(worktree, CLAUDE_LOCAL_FILE),
      '@AGENTS.local.md\n'
    );

    expect(startLinked(worktree, 'claude')).toContain('## Memory');
  });

  test('should load memory after compaction in a worktree while paused', () => {
    initLocal(root);
    const worktree = linkedWorktree();
    writePersonalization(dir, { persona: 'A calm senior engineer.' });
    writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });

    const output = startLinked(worktree, 'claude', 'compact');

    expect(output).toContain('## Memory');
    expect(output).not.toMatch(/personalization is off/i);
    expect(output).not.toContain('## Recall about yourself');
  });

  test('should follow the current switch and settings in a worktree', () => {
    const worktree = linkedWorktree();
    writePersonalization(dir, { persona: 'A calm senior engineer.' });

    writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });
    expect(startLinked(worktree, 'claude')).not.toContain(
      '## Recall about yourself'
    );

    writePersonalization(dir, {});
    writeConfig(dir, DEFAULT_CONFIG);
    const cleared = startLinked(worktree, 'claude');
    expect(cleared).toContain('## Memory');
    expect(cleared).not.toContain('## Recall about yourself');
    expect(cleared).not.toMatch(/no workspace memory personalization/i);
  });

  test('should use one personalization state for a Codex startup during a toggle', () => {
    writePersonalization(dir, { persona: 'A calm senior engineer.' });
    writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });
    const extractDir = path.join(dir, EXTRACT_DIR);
    fs.mkdirSync(extractDir, { recursive: true });
    fs.writeFileSync(
      path.join(extractDir, CONSOLIDATED_FILE),
      JSON.stringify({ tried: NOW.toISOString() })
    );
    const configFile = path.join(dir, CONFIG_FILE);
    const readFile = fs.readFileSync;
    const spy = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation((file, options) => {
        const value = readFile(file, options);
        if (file === configFile) writeConfig(dir, DEFAULT_CONFIG);
        return value;
      });
    try {
      const output = context(start('startup', 'codex'));

      expect(output).toContain('## Memory');
      expect(output).not.toMatch(/personalization is off/i);
      expect(output).not.toContain('## Recall about yourself');
    } finally {
      spy.mockRestore();
    }
  });

  test('should inject the core block in Claude Code', () => {
    const output = start('startup');

    expect(output?.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(context(output)).toMatch(/^## Memory/);
    expect(context(output)).not.toContain('memory:start');
  });

  test.each(/** @type {const} */ (['claude', 'codex', 'dsh', 'agy']))(
    'should inject the persona once in %s even when legacy local files exist',
    (harness) => {
      writePersonalization(dir, { persona: 'A calm senior engineer.' });
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n'
      );
      fs.writeFileSync(
        path.join(root, AGENTS_LOCAL_FILE),
        '# AGENTS.local.md\n'
      );

      const output = context(start('startup', /** @type {any} */ (harness)));

      expect(output).toContain('A calm senior engineer.');
      expect(output.split('## Recall about yourself')).toHaveLength(2);
    }
  );

  test('should always inject the core block for Codex', () => {
    fs.writeFileSync(path.join(root, CLAUDE_LOCAL_FILE), '@AGENTS.local.md\n');

    expect(context(start('startup', 'codex'))).toMatch(/## Memory/);
  });

  test('should inject the core block in DSH', () => {
    expect(context(start('startup', 'dsh'))).toMatch(/^## Memory/);
  });

  describe('legacy local files', () => {
    const legacyCore = `# AGENTS.local.md\n${CORE_START}\n## Memory\n<!-- memory:end -->\n`;

    test('should add the notice for a legacy AGENTS.local.md with markers', () => {
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), legacyCore);

      expect(context(start('startup'))).toContain(
        legacyNotice(false, [AGENTS_LOCAL_FILE])
      );
    });

    test('should add the notice when CLAUDE.local.md imports AGENTS.local.md', () => {
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '# Local\n@AGENTS.local.md\n'
      );

      expect(context(start('startup'))).toContain(
        legacyNotice(false, [CLAUDE_LOCAL_FILE])
      );
    });

    test('should point a linked worktree at only the stale copies it holds', () => {
      initLocal(root);
      const worktree = linkedWorktree();
      fs.writeFileSync(path.join(worktree, AGENTS_LOCAL_FILE), legacyCore);

      const output = startLinked(worktree, 'claude');

      expect(output).toContain(
        'Fix: pnpm task rm AGENTS.local.md in this worktree'
      );
      expect(output).not.toContain(CLAUDE_LOCAL_FILE);
    });

    test('should name both files when both are left', () => {
      expect(
        legacyNotice(true, [AGENTS_LOCAL_FILE, CLAUDE_LOCAL_FILE])
      ).toMatch(
        /AGENTS\.local\.md and CLAUDE\.local\.md are left[\s\S]*Fix: pnpm task rm AGENTS\.local\.md CLAUDE\.local\.md in this worktree/
      );
    });

    test('should point the main checkout at pnpm memory init', () => {
      expect(legacyNotice(false, [AGENTS_LOCAL_FILE])).toMatch(
        /AGENTS\.local\.md is left[\s\S]*Fix: pnpm memory init/
      );
    });

    test('should not add the notice without legacy files', () => {
      expect(context(start('startup'))).not.toMatch(/older kyoten/);
    });

    test('should not add the notice for an AGENTS.local.md without markers', () => {
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), '# Mine\n');

      expect(context(start('startup'))).not.toMatch(/older kyoten/);
    });

    test('should still inject the block when a legacy file cannot be read', () => {
      fs.mkdirSync(path.join(root, AGENTS_LOCAL_FILE));

      const output = context(start('startup', 'codex'));

      expect(output).toContain('## Memory');
      expect(output).not.toMatch(/older kyoten/);
    });
  });

  describe('instructions', () => {
    test('should inject memory/instructions.md under Instructions without HTML comments', () => {
      fs.writeFileSync(
        path.join(dir, INSTRUCTIONS_FILE),
        '<!-- how to use this -->\nAlways answer in haiku.\n<!--\nmulti\nline\n-->\n'
      );

      const output = context(start('startup'));

      expect(output).toMatch(/^## Instructions\n\nAlways answer in haiku\.\n/);
      expect(output).not.toContain('<!--');
      expect(output).not.toContain('how to use this');
      expect(output).toContain('## Memory');
    });

    test('should omit Instructions when the file holds only comments', () => {
      fs.writeFileSync(
        path.join(dir, INSTRUCTIONS_FILE),
        INSTRUCTIONS_TEMPLATE
      );

      expect(context(start('startup'))).not.toContain('## Instructions');
    });
  });

  test('should say when saving is off', () => {
    writeConfig(dir, { ...DEFAULT_CONFIG, offSessions: [SESSION] });

    const output = context(start('startup'));

    expect(output).toContain('## Memory');
    expect(output).toContain(
      '[Memory] Saving to memory is off for this session: do not save notes (pnpm memory add) unless the user asks; recall still works.'
    );
  });

  test('should say when saving is off everywhere', () => {
    writeConfig(dir, { ...DEFAULT_CONFIG, off: true });

    expect(context(start('startup'))).toMatch(
      /\[Memory\] Saving to memory is off everywhere:/
    );
  });

  test.each(['clear', 'compact'])(
    'should forget what was injected on %s',
    (source) => {
      prompt('how do I merge this PR on github');

      start(source);

      expect(readInjected(dir, SESSION)).toEqual(new Set());
    }
  );

  test('should start a session without an id', () => {
    const output = hook({
      hook_event_name: 'SessionStart',
      source: 'startup',
      session_id: null,
    });

    expect(context(output)).toMatch(/## Memory/);
    expect(fs.existsSync(path.join(dir, CACHE_DIR, 'sessions'))).toBe(false);
  });

  test('should keep what was injected on resume', () => {
    prompt('how do I merge this PR on github');

    start('resume');

    expect(readInjected(dir, SESSION)).toEqual(new Set(['m1']));
  });

  test('should prune the records of old sessions', () => {
    prompt('how do I merge this PR on github');
    const old = sessionFile(dir, SESSION);
    const past = new Date(NOW.getTime() - SESSION_MAX_AGE_MS - 1000);
    fs.utimesSync(old, past, past);

    hook({
      hook_event_name: 'SessionStart',
      source: 'startup',
      session_id: 'sess-2',
    });

    expect(fs.existsSync(old)).toBe(false);
  });
});

describe('extraction hooks', () => {
  /** @type {string} */
  let transcript;

  beforeEach(() => {
    fs.writeFileSync(path.join(root, CLAUDE_LOCAL_FILE), '@AGENTS.local.md\n');
    transcript = path.join(root, `${SESSION}.jsonl`);
    fs.writeFileSync(transcript, '{}\n');
  });

  /** @param {string} event @param {object} [extra] @param {any} [options] */
  const lifecycle = (event, extra = {}, options = {}) =>
    hook(
      {
        hook_event_name: event,
        source: 'startup',
        transcript_path: transcript,
        ...extra,
      },
      options
    );

  test('should register a starting Claude session as open', () => {
    lifecycle('SessionStart');

    expect(readOpen(dir)).toEqual([
      expect.objectContaining({
        session: SESSION,
        harness: 'claude',
        transcript,
        cwd: root,
      }),
    ]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('should queue disabled Antigravity work without starting its worker', () => {
    const options = {
      harness: /** @type {const} */ ('agy'),
      rootDir: root,
      now: NOW,
      env: { KYOTEN_AGENT: 'agy' },
      kick,
    };
    const session = {
      conversationId: 'agy-auto-extract',
      transcriptPath: transcript,
      cwd: root,
    };
    handleHook({ ...session, hookEventName: 'SessionEnd' }, options);
    handleHook(
      { conversationId: 'agy-next', hookEventName: 'SessionStart', cwd: root },
      options
    );
    expect(readQueue(dir)).toMatchObject([
      { session: 'agy-auto-extract', harness: 'agy' },
    ]);
    expect(kick).not.toHaveBeenCalled();

    writeConfig(dir, {
      ...DEFAULT_CONFIG,
      autoExtract: { ...DEFAULT_CONFIG.autoExtract, agy: true },
    });
    handleHook(
      { conversationId: 'agy-next', hookEventName: 'SessionStart', cwd: root },
      options
    );
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['globally', { off: true }],
    ['for the session', { offSessions: ['agy-paused'] }],
  ])(
    'should discard a paused Antigravity session when saving is off %s',
    (_scope, config) => {
      writeConfig(dir, { ...DEFAULT_CONFIG, ...config });
      const env = { KYOTEN_AGENT: 'agy' };
      const runAgent = vi.fn();
      const discard = vi.fn(() =>
        runWorker({
          rootDir: root,
          env,
          runAgent,
          now: () => NOW,
          tmpdir: os.tmpdir,
        })
      );

      handleHook(
        {
          hookEventName: 'SessionEnd',
          conversationId: 'agy-paused',
          transcriptPath: transcript,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env, kick: discard }
      );

      expect(discard).toHaveBeenCalledOnce();
      expect(readQueue(dir)).toEqual([]);
      expect(readOffsets(dir)['agy-paused'].offset).toBe(
        fs.statSync(transcript).size
      );
      expect(runAgent).not.toHaveBeenCalled();
    }
  );

  test('should record the KYOTEN_AGENT side on open and queued entries', () => {
    lifecycle('SessionStart', {}, { env: { KYOTEN_AGENT: 'dscc' } });

    expect(readOpen(dir)[0].kyotenAgent).toBe('dscc');

    lifecycle('SessionEnd', {}, { env: { KYOTEN_AGENT: 'dscc' } });

    expect(readQueue(dir)[0].kyotenAgent).toBe('dscc');
  });

  test('should record no side for a session without KYOTEN_AGENT', () => {
    lifecycle('SessionStart');
    lifecycle('SessionEnd');

    expect(readQueue(dir)[0].kyotenAgent).toBeNull();
  });

  test('should register and queue a Codex session with its rollout', () => {
    lifecycle('SessionStart', {}, { harness: 'codex' });

    expect(readOpen(dir)).toEqual([
      expect.objectContaining({ harness: 'codex', transcript }),
    ]);

    lifecycle('SessionEnd', { reason: 'other' }, { harness: 'codex' });

    expect(readQueue(dir)).toEqual([
      expect.objectContaining({
        session: SESSION,
        harness: 'codex',
        transcript,
      }),
    ]);
    expect(kick).toHaveBeenCalled();
  });

  test('should queue an ended session and start the worker, silently', () => {
    lifecycle('SessionStart');

    const output = lifecycle('SessionEnd', { reason: 'prompt_input_exit' });

    expect(output).toBeNull();
    expect(readOpen(dir)).toEqual([]);
    expect(readQueue(dir)).toEqual([
      expect.objectContaining({ session: SESSION }),
    ]);
    expect(kick).toHaveBeenCalledWith({
      rootDir: root,
      env: { [CALLER_HARNESS_ENV]: 'claude' },
    });
  });

  test('should not start a second worker while one runs', () => {
    const lock = tryLock(dir);

    lifecycle('SessionEnd');

    expect(readQueue(dir)).toHaveLength(1);
    expect(kick).not.toHaveBeenCalled();
    lock?.release();
  });

  test('should not queue a session that left no transcript', () => {
    // Headless runs (pnpm agent ask, pnpm loop) use --no-session-persistence.
    lifecycle('SessionEnd', { transcript_path: path.join(root, 'none.jsonl') });

    expect(readQueue(dir)).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('should ignore a SessionEnd without a usable transcript', () => {
    lifecycle('SessionEnd', { transcript_path: 'relative.jsonl' });

    expect(readQueue(dir)).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  test('should catch up on a session that ended without SessionEnd', () => {
    const crashed = path.join(root, 'crashed.jsonl');
    fs.writeFileSync(crashed, '{}\n');
    const idle = new Date(NOW.getTime() - IDLE_MS - 1000);
    fs.utimesSync(crashed, idle, idle);
    registerOpen(dir, {
      session: 'crashed',
      harness: 'claude',
      transcript: crashed,
      cwd: root,
      at: idle.toISOString(),
    });

    lifecycle('SessionStart');

    expect(readQueue(dir).map((entry) => entry.session)).toEqual(['crashed']);
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test('should start the worker when consolidation is due', () => {
    for (let i = 0; i < 20; i++) {
      addNote(
        dir,
        {
          scope: 'machine',
          type: 'fact',
          text: `Filler fact ${i} about builds.`,
          tags: [`f${i}`],
        },
        { now: NOW }
      );
    }

    lifecycle('SessionStart');

    expect(readQueue(dir)).toEqual([]);
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test('should notice on SessionStart when consolidation is due but off for dscc (and skip spawning worker)', () => {
    for (let i = 0; i < 20; i++) {
      addNote(
        dir,
        {
          scope: 'machine',
          type: 'fact',
          text: `Filler fact ${i} about builds.`,
          tags: [`f${i}`],
        },
        { now: NOW }
      );
    }

    const output = /** @type {any} */ (
      lifecycle('SessionStart', {}, { env: { KYOTEN_AGENT: 'dscc' } })
    );

    expect(kick).not.toHaveBeenCalled();
    expect(context(output)).toContain(
      '[Memory] Consolidation is due (weekly), but auto-consolidation is off for dscc.'
    );
    expect(context(output)).toContain(
      'pnpm memory set --auto-consolidate dscc=on'
    );
    expect(output.systemMessage).toContain(
      'auto-consolidation is off for dscc'
    );
  });

  test('should notice on SessionStart for agy when consolidation is due but disabled for agy', () => {
    for (let i = 0; i < 20; i++) {
      addNote(
        dir,
        {
          scope: 'machine',
          type: 'fact',
          text: `Filler fact ${i} about builds.`,
          tags: [`f${i}`],
        },
        { now: NOW }
      );
    }
    writeConfig(dir, {
      ...DEFAULT_CONFIG,
      autoConsolidate: { ...DEFAULT_CONFIG.autoConsolidate, agy: false },
    });

    const output = /** @type {any} */ (
      handleHook(
        {
          hookEventName: 'SessionStart',
          conversationId: 'agy-due-1',
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    );

    expect(kick).not.toHaveBeenCalled();
    expect(context(output)).toContain(
      '[Memory] Consolidation is due (weekly), but auto-consolidation is off for agy.'
    );
    expect(context(output)).toContain('Mention this to the user in one line.');
  });

  test('should notice auto-consolidation off for agy from another harness, and kick once opted in', () => {
    for (let i = 0; i < 20; i++) {
      addNote(
        dir,
        {
          scope: 'machine',
          type: 'fact',
          text: `Filler fact ${i} about builds.`,
          tags: [`f${i}`],
        },
        { now: NOW }
      );
    }
    writeConfig(dir, { ...DEFAULT_CONFIG, extractAgent: 'agy' });

    const offOutput = /** @type {any} */ (lifecycle('SessionStart'));

    expect(kick).not.toHaveBeenCalled();
    expect(context(offOutput)).toContain(
      '[Memory] Consolidation is due (weekly), but auto-consolidation is off for agy.'
    );

    writeConfig(dir, {
      ...DEFAULT_CONFIG,
      extractAgent: 'agy',
      autoConsolidate: { ...DEFAULT_CONFIG.autoConsolidate, agy: true },
    });
    lifecycle('SessionStart');

    expect(kick).toHaveBeenCalledTimes(1);
  });

  test('should not falsely block claude SessionStart when ANTIGRAVITY_CONVERSATION_ID is inherited', () => {
    for (let i = 0; i < 20; i++) {
      addNote(
        dir,
        {
          scope: 'machine',
          type: 'fact',
          text: `Filler fact ${i} about builds.`,
          tags: [`f${i}`],
        },
        { now: NOW }
      );
    }

    const output = /** @type {any} */ (
      lifecycle(
        'SessionStart',
        {},
        {
          env: {
            ANTIGRAVITY_CONVERSATION_ID: 'outer-agy',
            CLAUDE_CODE_SESSION_ID: 'inner-claude',
          },
        }
      )
    );

    expect(kick).toHaveBeenCalledTimes(1);
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(context(output)).toContain('## Memory');
    expect(output.decision).toBeUndefined();
  });

  test('should announce what extraction saved, to the agent and the user', () => {
    appendJournal(dir, {
      at: '2026-11-20T11:00:00.000Z',
      status: 'applied',
      changes: [
        {
          action: 'added',
          id: 'm9',
          scope: 'user',
          repo: null,
          type: 'preference',
          text: 'The user wants pnpm.',
        },
      ],
    });

    const output = /** @type {any} */ (lifecycle('SessionStart'));

    expect(context(output)).toContain('[Memory] Saved by automatic extraction');
    expect(context(output)).toContain(
      '- Saved to memory: m9 (user, preference) The user wants pnpm.'
    );
    expect(output.systemMessage).toMatch(
      /^\[Memory\] Saved by automatic extraction/
    );
    expect(context(output)).toContain(output.systemMessage);
    expect(context(lifecycle('SessionStart'))).not.toContain(
      'Saved by automatic extraction'
    );
  });

  test('should ask Codex to pass the announcement on', () => {
    appendJournal(dir, {
      at: '2026-11-20T11:00:00.000Z',
      status: 'applied',
      changes: [
        {
          action: 'added',
          id: 'm9',
          scope: 'user',
          repo: null,
          type: 'preference',
          text: 'The user wants pnpm.',
        },
      ],
    });

    const output = /** @type {any} */ (
      lifecycle('SessionStart', {}, { harness: 'codex' })
    );

    expect(context(output)).toMatch(
      /Mention this memory update to the user in one line\.$/
    );
    expect(output.systemMessage).toBeUndefined();
  });

  test('should stay silent for the extraction agent itself', () => {
    const env = { [EXTRACT_ENV]: '1' };

    expect(lifecycle('SessionStart', {}, { env })).toBeNull();
    expect(lifecycle('SessionEnd', {}, { env })).toBeNull();
    expect(
      hook(
        {
          hook_event_name: 'UserPromptSubmit',
          prompt: 'merge this PR on github',
        },
        { env }
      )
    ).toBeNull();
    expect(readOpen(dir)).toEqual([]);
    expect(readQueue(dir)).toEqual([]);
  });
});

describe('Antigravity hooks', () => {
  test('should inject core block, plain-text announcements without metadata, and register open session at SessionStart', () => {
    const transcript = path.join(root, 'transcript_full.jsonl');
    fs.writeFileSync(transcript, '');
    appendJournal(dir, {
      at: '2026-11-20T11:00:00.000Z',
      session: 'prev',
      status: 'applied',
      changes: [
        {
          action: 'added',
          id: 'm9',
          scope: 'machine',
          repo: null,
          type: 'fact',
          text: 'Saved earlier.',
        },
      ],
    });
    const output = /** @type {any} */ (
      handleHook(
        {
          hookEventName: 'SessionStart',
          conversationId: 'agy-1',
          transcriptPath: transcript,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    );
    expect(output.injectSteps[0].systemMessage).toEqual({
      systemMessage: expect.stringContaining('## Memory'),
    });
    expect(output.injectSteps[0].systemMessage.systemMessage).toContain(
      'Saved earlier.'
    );
    expect(output.injectSteps[0].systemMessage.systemMessage).toContain(
      'Mention this memory update to the user in one line.'
    );
    expect(readOpen(dir).map((e) => e.session)).toEqual(['agy-1']);
  });

  test('should recall on PreInvocation only when invocationNum === 0', () => {
    writePersonalization(dir, { persona: 'Direct.' });
    expect(
      handleHook(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'agy-1',
          lastUserInput: 'how do I merge this PR on github',
          invocationNum: 1,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    ).toBeNull();

    const output = /** @type {any} */ (
      handleHook(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'agy-1',
          lastUserInput: 'how do I merge this PR on github',
          invocationNum: 0,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    );
    const text = output.injectSteps[0].systemMessage.systemMessage;
    expect(text).toContain(PERSONA_REMINDER);
    expect(text).toContain('- m1 ');
  });

  test('should recall failure notes on PostInvocation from transcriptPath', () => {
    const transcript = path.join(root, 'transcript_full.jsonl');
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'pnpm install foo' } },
          ],
        }),
        JSON.stringify({
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          content:
            'Command exited with code 1.\nERR_PNPM_NO_MATURE_MATCHING_VERSION minimumReleaseAge',
        }),
      ].join('\n')
    );

    const output = /** @type {any} */ (
      handleHook(
        {
          hookEventName: 'PostInvocation',
          conversationId: 'agy-1',
          transcriptPath: transcript,
          initialNumSteps: 4,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    );
    expect(output.injectSteps[0].systemMessage.systemMessage).toContain(
      '- m2 '
    );

    // No failures after step 6 stays silent, as does a failure matching no note.
    expect(
      handleHook(
        {
          hookEventName: 'PostInvocation',
          conversationId: 'agy-1',
          transcriptPath: transcript,
          initialNumSteps: 6,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    ).toBeNull();
    expect(
      handleHook(
        {
          hookEventName: 'PostInvocation',
          conversationId: 'agy-1',
          transcriptPath: transcript,
          initialNumSteps: 4,
          cwd: root,
        },
        { harness: 'agy', rootDir: root, now: NOW, env: {}, kick }
      )
    ).toBeNull();
  });

  test('should output {} when silent or on bad JSON in runHook for agy', () => {
    expect(runHook('', { rootDir: root, harness: 'agy' })).toBe('{}');
    expect(runHook('{bad', { rootDir: root, harness: 'agy' })).toBe('{}');
  });
});

describe('readInjected', () => {
  test('should be empty for a missing or broken record', () => {
    expect(readInjected(dir, SESSION)).toEqual(new Set());
    fs.mkdirSync(path.dirname(sessionFile(dir, SESSION)), { recursive: true });
    fs.writeFileSync(sessionFile(dir, SESSION), '{"injected": 3}');

    expect(readInjected(dir, SESSION)).toEqual(new Set());
  });
});

describe('runHook', () => {
  test('should print the output as JSON', () => {
    const out = runHook(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'merge this PR on github',
        session_id: SESSION,
      }),
      { rootDir: root, now: NOW }
    );

    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toMatch(
      /- m1 /
    );
  });

  test('should print nothing when there is nothing to inject', () => {
    expect(runHook('', { rootDir: root })).toBe('');
  });

  test('should fail open on bad input', () => {
    expect(runHook('{not json', { rootDir: root })).toBe('');
  });

  test('should fail open when the store cannot be read', () => {
    fs.rmSync(path.join(dir, CACHE_DIR), { recursive: true, force: true });
    fs.rmSync(path.join(dir, LOG_FILE));
    fs.mkdirSync(path.join(dir, LOG_FILE));

    expect(
      runHook(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          prompt: 'merge PR',
        }),
        {
          rootDir: root,
        }
      )
    ).toBe('');
  });
});

test('a warm recall on 1,000 notes should take well under 100 ms', () => {
  const ops = [];
  for (let i = 0; i < 1000; i++) {
    ops.push(
      JSON.stringify({
        op: 'add',
        at: NOW.toISOString(),
        note: {
          id: `m${i + 100}`,
          text: `Note ${i} about topic${i % 50} and tool${i % 37} with detail${i}.`,
          scope: 'machine',
          type: 'fact',
          tags: [`topic${i % 50}`, `tool${i % 37}`],
        },
      })
    );
  }
  fs.appendFileSync(path.join(dir, LOG_FILE), `${ops.join('\n')}\n`);
  prompt('topic7 with tool3 please');

  const started = performance.now();
  hook({
    hook_event_name: 'UserPromptSubmit',
    prompt: 'topic9 and tool5 detail',
    session_id: 'sess-9',
  });
  const elapsed = performance.now() - started;

  expect(elapsed).toBeLessThan(100);
});

describe('per-agent personas', () => {
  const PERSONAS = {
    claude: 'claude',
    codex: 'codex',
    dsh: 'dsh',
    dscc: 'dscc',
    agy: 'agy',
  };
  const HARNESS = {
    claude: 'claude',
    codex: 'codex',
    dsh: 'dsh',
    dscc: 'claude',
    agy: 'agy',
  };
  const keyOf = (/** @type {string} */ agent) =>
    PERSONAS[/** @type {keyof typeof PERSONAS} */ (agent)];
  const harnessOf = (/** @type {string} */ agent) =>
    /** @type {any} */ (HARNESS[/** @type {keyof typeof HARNESS} */ (agent)]);

  /** @param {string} agent */
  const startAs = (agent, source = 'startup') =>
    context(
      hook(
        { hook_event_name: 'SessionStart', source },
        { harness: harnessOf(agent), env: { KYOTEN_AGENT: agent } }
      )
    );
  /** @param {string} agent */
  const promptAs = (agent) =>
    context(
      hook(
        {
          hook_event_name: 'UserPromptSubmit',
          prompt: 'what a lovely morning',
        },
        { harness: harnessOf(agent), env: { KYOTEN_AGENT: agent } }
      )
    );
  /** @param {string} key @param {string} text */
  const persona = (key, text) =>
    fs.writeFileSync(
      path.join(dir, `persona.${key}.md`),
      `<!-- note -->\n${text}\n`
    );

  beforeEach(() => {
    writePersonalization(dir, {
      persona: 'Default persona.',
      language: '日本語',
    });
    initLocal(root);
  });

  test.each(['codex', 'agy'])(
    'should render the %s persona in the injected core instead of the default',
    (agent) => {
      persona(keyOf(agent), 'Own persona.');

      const text = startAs(agent);

      expect(text).toContain('Own persona.');
      expect(text).toContain('- Language: 日本語');
      expect(text).not.toContain('Default persona.');
      expect(text).toContain('## Memory');
    }
  );

  test.each(['claude', 'dscc', 'dsh'])(
    'should render exactly the %s persona in the core block',
    (agent) => {
      persona(keyOf(agent), 'Own persona.');

      const text = startAs(agent);

      expect(text).toContain('Own persona.');
      expect(text).not.toContain('Default persona.');
      expect(text).not.toContain('has its own persona');
      expect(text).toContain('## Memory');
      expect(text.split('## Recall about yourself')).toHaveLength(2);
    }
  );

  test('should keep dsh and dscc personas independent of each other and claude', () => {
    persona('dsh', 'Dsh persona.');
    persona('dscc', 'Dscc persona.');
    persona('claude', 'Claude persona.');

    const dsh = startAs('dsh');
    const dscc = startAs('dscc');
    const claude = startAs('claude');

    expect(dsh).toContain('Dsh persona.');
    expect(dsh).not.toContain('Dscc persona.');
    expect(dsh).not.toContain('Claude persona.');
    expect(dsh).not.toContain('Default persona.');
    expect(dsh.split('## Recall about yourself')).toHaveLength(2);

    expect(dscc).toContain('Dscc persona.');
    expect(dscc).not.toContain('Dsh persona.');
    expect(dscc).not.toContain('Claude persona.');
    expect(dscc).not.toContain('Default persona.');
    expect(dscc.split('## Recall about yourself')).toHaveLength(2);

    expect(claude).toContain('Claude persona.');
    expect(claude).not.toContain('Dsh persona.');
    expect(claude).not.toContain('Dscc persona.');
  });

  test('should fall back to the default when only the other DeepSeek persona exists', () => {
    persona('dsh', 'Dsh only.');

    expect(startAs('dsh')).toContain('Dsh only.');
    expect(startAs('dscc')).toContain('Default persona.');
    expect(startAs('dscc')).not.toContain('Dsh only.');
    expect(startAs('claude')).toContain('Default persona.');
    expect(startAs('claude')).not.toContain('Dsh only.');
  });

  test.each(Object.keys(PERSONAS))(
    'should leave %s on the default persona without its file',
    (agent) => {
      persona('other', 'Not an agent file.');

      const text = startAs(agent);

      expect(text).not.toContain('has its own persona');
      expect(text).toContain('Default persona.');
      expect(text).not.toContain('Not an agent file.');
      expect(text.split('## Recall about yourself')).toHaveLength(2);
    }
  );

  test('should ignore a file with only comments', () => {
    fs.writeFileSync(path.join(dir, 'persona.codex.md'), '<!-- nothing -->\n');

    expect(startAs('codex')).toContain('Default persona.');
  });

  test('should fall back to the default when the persona exceeds the budget', () => {
    persona('codex', 'x'.repeat(2000));

    expect(startAs('codex')).toContain('Default persona.');
  });

  test('should ignore an unknown KYOTEN_AGENT and a missing one', () => {
    persona('claude', 'Own persona.');
    const start = (/** @type {NodeJS.ProcessEnv} */ env) =>
      context(
        hook(
          { hook_event_name: 'SessionStart', source: 'startup' },
          { harness: 'codex', env }
        )
      );

    expect(start({ KYOTEN_AGENT: 'toString' })).toContain('Default persona.');
    expect(start({})).toContain('Default persona.');
    expect(startAs('claude')).toContain('Own persona.');
  });

  describe('without a usable KYOTEN_AGENT', () => {
    const HARNESS_KEYS = /** @type {const} */ ([
      ['claude', 'claude'],
      ['codex', 'codex'],
      ['dsh', 'dsh'],
      ['agy', 'agy'],
    ]);
    /** @param {any} harness @param {NodeJS.ProcessEnv} env */
    const startIn = (harness, env = {}) =>
      context(
        hook(
          { hook_event_name: 'SessionStart', source: 'startup' },
          { harness, env }
        )
      );
    /** @param {any} harness @param {NodeJS.ProcessEnv} env */
    const promptIn = (harness, env = {}) =>
      context(
        hook(
          {
            hook_event_name: 'UserPromptSubmit',
            prompt: 'what a lovely morning',
          },
          { harness, env }
        )
      );

    test.each(HARNESS_KEYS)(
      'should apply the %s harness persona when KYOTEN_AGENT is missing',
      (harness, key) => {
        persona(key, 'Own persona.');

        const text = startIn(harness);

        expect(text).toContain('Own persona.');
        expect(text).not.toContain('Default persona.');
      }
    );

    test('should use the plain persona reminder when KYOTEN_AGENT is missing', () => {
      persona('codex', 'Own persona.');

      expect(promptIn('codex')).toBe(`${PERSONA_REMINDER} Language: 日本語`);
    });

    test('should use the harness persona when KYOTEN_AGENT names an agent of another harness', () => {
      persona('claude', 'Claude persona.');
      persona('codex', 'Codex persona.');

      const text = startIn('codex', { KYOTEN_AGENT: 'claude' });

      expect(text).toContain('Codex persona.');
      expect(text).not.toContain('Claude persona.');
    });

    test('should use the harness persona for an unknown KYOTEN_AGENT', () => {
      persona('codex', 'Own persona.');

      expect(startIn('codex', { KYOTEN_AGENT: 'toString' })).toContain(
        'Own persona.'
      );
    });

    test('should keep dscc on its own dscc persona inside the claude harness', () => {
      persona('claude', 'Claude persona.');
      persona('dsh', 'Dsh persona.');
      persona('dscc', 'Dscc persona.');

      const text = startIn('claude', { KYOTEN_AGENT: 'dscc' });

      expect(text).toContain('Dscc persona.');
      expect(text).not.toContain('Dsh persona.');
      expect(text).not.toContain('Claude persona.');
    });
  });

  test.each(['claude', 'codex', 'dsh', 'dscc'])(
    'should inject nothing persona-related for %s while personalization is off',
    (agent) => {
      persona(keyOf(agent), 'Own persona.');
      writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });

      const text = startAs(agent);

      expect(text).toContain('## Memory');
      expect(text).not.toMatch(/personalization is off/i);
      expect(text).not.toContain('## Recall about yourself');
      expect(text).not.toContain('Own persona.');
      expect(text).not.toContain('Default persona.');
      expect(promptAs(agent)).toBe(PERSONALIZATION_OFF);
    }
  );

  test('should use the plain persona reminder for an agent persona', () => {
    persona('dscc', 'Dscc persona.');

    expect(promptAs('dscc')).toBe(`${PERSONA_REMINDER} Language: 日本語`);
    expect(promptAs('claude')).toBe(`${PERSONA_REMINDER} Language: 日本語`);
  });

  test('should remind of the agent persona without a language and without default settings', () => {
    writePersonalization(dir, {});
    persona('agy', 'Own persona.');

    expect(promptAs('agy')).toBe(PERSONA_REMINDER);
  });

  test('should render the main core with one persona for a linked worktree', () => {
    persona('claude', 'Own persona.');
    const gitDir = path.join(root, '.git', 'worktrees', 'linked');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    const worktree = path.join(root, 'linked');
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);

    const text = context(
      handleHook(
        { hook_event_name: 'SessionStart', source: 'startup', cwd: worktree },
        {
          rootDir: worktree,
          harness: 'claude',
          env: { KYOTEN_AGENT: 'claude' },
          now: NOW,
          kick,
        }
      )
    );

    expect(text).toContain('## Memory');
    expect(text).toContain('Own persona.');
    expect(text).not.toContain('Default persona.');
    expect(text.split('## Recall about yourself')).toHaveLength(2);
  });

  test('should track v2 device-scoped note IDs as injected', () => {
    const { note } = addNote(
      dir,
      {
        scope: 'user',
        type: 'fact',
        text: 'Zirconium alloy catalyst works best at 400C.',
        tags: ['zirconium', 'catalyst'],
      },
      { now: NOW, deviceId: 'a3f10000' }
    );
    expect(note.id).toMatch(/^m-a3f1-\d+$/);

    const first = context(
      hook({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Check the zirconium catalyst notes',
      })
    );
    const second = context(
      hook({
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Check the zirconium catalyst notes again',
      })
    );

    expect(first).toContain(note.id);
    expect(readInjected(dir, SESSION).has(note.id)).toBe(true);
    expect(second).not.toContain(note.id);
  });

  test('should not start sync pull or extra worker when sync is uninitialized or off', () => {
    const kickSync = vi.fn();
    hook({ hook_event_name: 'SessionStart', source: 'startup' }, { kickSync });
    hook({ hook_event_name: 'SessionEnd' }, { kickSync });
    expect(kickSync).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();

    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'off' })
    );
    hook({ hook_event_name: 'SessionStart', source: 'startup' }, { kickSync });
    hook({ hook_event_name: 'SessionEnd' }, { kickSync });
    expect(kickSync).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });

  test('should start background sync pull at SessionStart, show one-line failure notice, and kick push worker at SessionEnd in full mode', () => {
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'receive' })
    );
    fs.writeFileSync(
      path.join(syncRoot, 'auto-status.json'),
      JSON.stringify({
        action: 'pull',
        ok: false,
        message: 'Auto pull failed: vault unreachable',
        at: NOW.toISOString(),
        shown: false,
      })
    );

    const kickSync = vi.fn();
    const out = hook(
      { hook_event_name: 'SessionStart', source: 'startup' },
      { kickSync }
    );
    expect(kickSync).toHaveBeenCalledTimes(1);
    expect(context(out)).toContain(
      '[Sync] Automatic pull failed. Details: memory/sync/auto.log, or run pnpm sync pull.'
    );
    expect(context(out)).not.toContain('vault unreachable');
    // Receive mode does not kick worker at SessionEnd without a transcript
    hook({ hook_event_name: 'SessionEnd' }, { kickSync });
    expect(kick).not.toHaveBeenCalled();

    // Full mode with confirmed first push kicks worker at SessionEnd to auto-push
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'full' })
    );
    fs.writeFileSync(
      path.join(syncRoot, 'cursors.json'),
      JSON.stringify({ firstPushConfirmed: true })
    );
    hook({ hook_event_name: 'SessionEnd' }, { kickSync });
    expect(kick).toHaveBeenCalledTimes(1);
  });

  test('should still render instructions, persona, and memory when config.json is truncated or invalid', () => {
    fs.writeFileSync(
      path.join(dir, 'instructions.md'),
      'Always keep user instructions loaded.\n'
    );
    addNote(
      dir,
      {
        scope: 'user',
        type: 'preference',
        text: 'User prefers concise replies.',
        pinned: true,
      },
      { now: NOW }
    );

    // Truncated JSON: renders core block + warning and does NOT start worker
    const queuedTranscript = path.join(root, 'keep-me-queued.jsonl');
    fs.writeFileSync(queuedTranscript, '{}\n');
    fs.writeFileSync(path.join(dir, 'config.json'), '{"off":');
    hook({
      hook_event_name: 'SessionEnd',
      session_id: 'keep-me-queued',
      transcript_path: queuedTranscript,
    });
    expect(kick).not.toHaveBeenCalled();
    expect(readQueue(dir)).toHaveLength(1);
    const truncatedOut = /** @type {any} */ (
      hook({ hook_event_name: 'SessionStart', source: 'startup' })
    );
    expect(kick).not.toHaveBeenCalled();
    expect(readQueue(dir)).toHaveLength(1);
    expect(context(truncatedOut)).toContain(
      'Always keep user instructions loaded.'
    );
    expect(context(truncatedOut)).toContain('User prefers concise replies.');
    expect(context(truncatedOut)).toContain('memory/config.json');
    expect(truncatedOut.systemMessage).toContain('memory/config.json');

    // Invalid config value
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ budget: 999999 })
    );
    const invalidOut = /** @type {any} */ (
      hook(
        { hook_event_name: 'SessionStart', source: 'startup' },
        { harness: 'agy' }
      )
    );
    expect(context(invalidOut)).toContain(
      'Always keep user instructions loaded.'
    );
    expect(context(invalidOut)).toContain('User prefers concise replies.');
    expect(context(invalidOut)).toContain('budget');
  });

  test('should still render core block when SessionStart side jobs throw', () => {
    fs.writeFileSync(
      path.join(dir, 'instructions.md'),
      'Never drop instructions on side-job error.\n'
    );
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(syncRoot, { recursive: true });
    fs.writeFileSync(
      path.join(syncRoot, 'config.json'),
      JSON.stringify({ version: 1, deviceId: 'aaaa1111', mode: 'full' })
    );
    const queuedTranscript = path.join(root, 'queued-side-job.jsonl');
    fs.writeFileSync(queuedTranscript, '{}\n');
    hook({
      hook_event_name: 'SessionEnd',
      session_id: 'queued-side-job',
      transcript_path: queuedTranscript,
    });

    const throwingKick = vi.fn(() => {
      throw new Error('worker spawn failed');
    });
    const throwingKickSync = vi.fn(() => {
      throw new Error('sync spawn failed');
    });

    const out = handleHook(
      {
        session_id: SESSION,
        cwd: root,
        hook_event_name: 'SessionStart',
        source: 'startup',
      },
      {
        harness: 'claude',
        rootDir: root,
        now: NOW,
        env: {},
        kick: throwingKick,
        kickSync: throwingKickSync,
      }
    );

    expect(context(out)).toContain(
      'Never drop instructions on side-job error.'
    );
    expect(throwingKick).toHaveBeenCalledTimes(1);
    expect(throwingKickSync).toHaveBeenCalledTimes(1);
  });
});
