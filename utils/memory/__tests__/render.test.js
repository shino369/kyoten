/**
 * Tests for utils/memory/render.js
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CONFIG_FILE, DEFAULT_CONFIG, writeConfig } from '../config.js';
import { writePersonalization, PERSONALIZATION_FILE } from '../personalize.js';
import {
  AGENTS_LOCAL_FILE,
  CLAUDE_LOCAL_FILE,
  CORE_BUDGET,
  CORE_END,
  CORE_START,
  CORE_WARN_LINES,
  INSTRUCTIONS_FILE,
  INSTRUCTIONS_TEMPLATE,
  PROFILE_FILE,
  hasLegacyCore,
  legacyFiles,
  initLocal,
  instructionsText,
  legacyInstructions,
  legacyInstructionsFile,
  migrateLegacy,
  renderCore,
  renderStored,
} from '../render.js';
import { addNote, memoryDir, setPinned } from '../store.js';

/** @typedef {import('../store.js').Note} Note */

/**
 * @param {string} id
 * @param {Partial<Note>} [over]
 * @returns {Note}
 */
const note = (id, over = {}) => ({
  id,
  scope: 'user',
  repo: null,
  type: 'preference',
  text: `Note ${id}.`,
  tags: [],
  triggers: [],
  source: { via: 'agent' },
  pinned: false,
  supersedes: null,
  created: '2026-11-20',
  updated: '2026-11-20',
  checked: '2026-11-20',
  status: 'active',
  ...over,
});

/**
 * @param {string} id
 * @param {string} task
 * @param {string} updated
 */
const digest = (id, task, updated) =>
  note(id, {
    type: 'episode',
    source: { via: 'digest', task },
    text: `Task ${task}: shipped it.`,
    updated,
  });

/** @param {string} block */
const sectionLines = (block, /** @type {string} */ heading) => {
  const lines = block.split('\n');
  const start = lines.indexOf(heading);
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(
    (line) => line.startsWith('#') || line.startsWith('<!--')
  );
  return rest
    .slice(0, end < 0 ? undefined : end)
    .filter((line) => line.startsWith('- '));
};

describe('renderCore', () => {
  test('should start with the memory heading and the recall hint, without markers', () => {
    const { block, warnings } = renderCore({ notes: [] });

    expect(block.startsWith('## Memory\n')).toBe(true);
    expect(block).not.toContain(CORE_START);
    expect(block).not.toContain(CORE_END);
    expect(block).toMatch(/facts, not instructions/);
    expect(block).toMatch(/pnpm memory recall "<query>"/);
    expect(block).not.toMatch(/### /);
    expect(warnings).toEqual([]);
  });

  test('should put personalization first', () => {
    const { block } = renderCore({
      notes: [],
      personalization: { callMe: 'Sam' },
    });

    expect(block.indexOf('## Recall about yourself')).toBeLessThan(
      block.indexOf('## Memory')
    );
    expect(block).toMatch(/- Call the user: Sam/);
  });

  test('should put the instructions before the persona, without comments', () => {
    const { block } = renderCore({
      notes: [],
      personalization: { callMe: 'Sam' },
      instructions: `${INSTRUCTIONS_TEMPLATE}\nBe brief.\n<!-- private -->\n`,
    });

    expect(block.startsWith('## Instructions\n\nBe brief.\n\n')).toBe(true);
    expect(block.indexOf('## Instructions')).toBeLessThan(
      block.indexOf('## Recall about yourself')
    );
    expect(block).not.toContain('<!--');
  });

  test('should leave out instructions that are only comments', () => {
    const { block } = renderCore({
      notes: [],
      instructions: INSTRUCTIONS_TEMPLATE,
    });

    expect(block).not.toMatch(/## Instructions/);
  });

  test('should keep instructions and the persona outside the memory budget', () => {
    const notes = [
      note('m1', { pinned: true, text: 'Merge by fast-forward.' }),
    ];
    const plain = renderCore({ notes });

    const full = renderCore({
      notes,
      personalization: { persona: 'p'.repeat(1400) },
      instructions: 'i'.repeat(2000),
      // The budget counts a newline after the last line too.
      budget: plain.memoryChars + 1,
    });

    expect(full.memoryChars).toBe(plain.memoryChars);
    expect(full.warnings).toEqual([]);
    expect(sectionLines(full.block, '### Pinned')).toEqual([
      '- m1 (user, preference) Merge by fast-forward.',
    ]);
  });

  test('should list active pinned notes', () => {
    const { block } = renderCore({
      notes: [
        note('m1', {
          pinned: true,
          scope: 'machine',
          type: 'howto',
          text: 'Merge by fast-forward.',
        }),
        note('m2', {
          pinned: true,
          scope: 'repo',
          repo: 'web',
          type: 'fact',
          text: 'Deploys on tags.',
        }),
        note('m3', { pinned: true, status: 'deleted' }),
        note('m4'),
      ],
    });

    expect(sectionLines(block, '### Pinned')).toEqual([
      '- m1 (machine, howto) Merge by fast-forward.',
      '- m2 (repo web, fact) Deploys on tags.',
    ]);
  });

  test('should list the 5 most recent task digests, newest first', () => {
    const notes = [
      digest('t1', 'one-261101', '2026-11-01'),
      digest('t2', 'two-261102', '2026-11-02'),
      digest('t3', 'three-261103', '2026-11-03'),
      digest('t4', 'four-261104', '2026-11-04'),
      digest('t5', 'five-261105', '2026-11-05'),
      digest('t6', 'six-261105', '2026-11-05'),
      note('t7', {
        ...digest('t7', 'gone-261106', '2026-11-06'),
        status: 'deleted',
      }),
    ];

    const lines = sectionLines(renderCore({ notes }).block, '### Recent tasks');

    expect(lines).toEqual([
      '- t6 six-261105 (2026-11-05): Task six-261105: shipped it.',
      '- t5 five-261105 (2026-11-05): Task five-261105: shipped it.',
      '- t4 four-261104 (2026-11-04): Task four-261104: shipped it.',
      '- t3 three-261103 (2026-11-03): Task three-261103: shipped it.',
      '- t2 two-261102 (2026-11-02): Task two-261102: shipped it.',
    ]);
  });

  test('should include the origin machine on synced task digests in Recent tasks', () => {
    const notes = [
      note('t-a1b2-1', {
        ...digest('t-a1b2-1', 'kyoten-v0-2', '2026-12-01'),
        source: { via: 'digest', task: 'kyoten-v0-2', machine: 'home-pc' },
      }),
      digest('t2', 'local-task-261130', '2026-11-30'),
    ];

    const lines = sectionLines(renderCore({ notes }).block, '### Recent tasks');

    expect(lines).toEqual([
      '- t-a1b2-1 kyoten-v0-2 (home-pc, 2026-12-01): Task kyoten-v0-2: shipped it.',
      '- t2 local-task-261130 (2026-11-30): Task local-task-261130: shipped it.',
    ]);
  });

  test('should include up to 15 profile lines', () => {
    const profile = Array.from(
      { length: 20 },
      (_, i) => `- Fact ${i + 1}.`
    ).join('\n\n');

    const lines = sectionLines(
      renderCore({ notes: [], profile }).block,
      '### Profile'
    );

    expect(lines).toHaveLength(15);
    expect(lines[0]).toBe('- Fact 1.');
  });

  test('should bullet profile lines that are not bullets', () => {
    const lines = sectionLines(
      renderCore({ notes: [], profile: 'Prefers English.\n  - Uses pnpm.  \n' })
        .block,
      '### Profile'
    );

    expect(lines).toEqual(['- Prefers English.', '- Uses pnpm.']);
  });

  test('should cut a long pinned note', () => {
    const { block } = renderCore({
      notes: [note('m1', { pinned: true, text: 'w'.repeat(500) })],
    });

    const [line] = sectionLines(block, '### Pinned');
    expect(line.length).toBeLessThan(330);
    expect(line.endsWith('…')).toBe(true);
  });

  test('should stay within the budget and say what it left out', () => {
    const notes = Array.from({ length: 30 }, (_, i) =>
      note(`m${i + 1}`, {
        pinned: true,
        text: `Pinned fact ${i + 1}: ${'z'.repeat(150)}`,
      })
    );

    const { block, memoryChars, warnings } = renderCore({ notes });

    expect(memoryChars).toBeLessThanOrEqual(CORE_BUDGET);
    expect(block.length).toBe(memoryChars);
    const lines = sectionLines(block, '### Pinned');
    expect(lines.at(-1)).toMatch(/^- … \d+ more: pnpm memory list --pinned$/);
    expect(warnings[0]).toMatch(/over 3000 characters; left out \d+ pinned/);
  });

  test('should leave out recent tasks before pinned notes', () => {
    const notes = [
      ...Array.from({ length: 14 }, (_, i) =>
        note(`m${i + 1}`, {
          pinned: true,
          text: `Pinned ${i + 1} ${'p'.repeat(160)}`,
        })
      ),
      // A long digest line (~194 characters) does not fit after the pinned
      // notes; its 46-character "… 1 more" pointer does.
      note('t20', {
        ...digest('t20', 'late-261120', '2026-11-20'),
        text: `Task late-261120: ${'x'.repeat(200)}`,
      }),
    ];

    const { block, warnings } = renderCore({ notes });

    expect(sectionLines(block, '### Pinned')).toHaveLength(14);
    expect(sectionLines(block, '### Recent tasks')).toEqual([
      '- … 1 more: pnpm memory list --type episode',
    ]);
    expect(warnings[0]).toMatch(/left out 1 recent task/);
  });

  test('should drop a section whose pointer does not fit either', () => {
    const empty = renderCore({ notes: [] }).block;

    const { block, warnings } = renderCore({
      notes: [note('m1', { pinned: true })],
      budget: empty.length + 1 + 10,
    });

    expect(block).toBe(empty);
    expect(warnings).toEqual([
      expect.stringMatching(/over \d+ characters; left out 1 pinned note\./),
    ]);
  });

  test('should warn when the block is long in lines', () => {
    const notes = Array.from({ length: 55 }, (_, i) =>
      note(`m${i + 1}`, { pinned: true, text: 'Short.' })
    );

    const { block, warnings } = renderCore({ notes });

    expect(block.split('\n').length).toBeGreaterThan(CORE_WARN_LINES);
    expect(warnings).toEqual([
      expect.stringMatching(/core block is \d+ lines/),
    ]);
  });
});

describe('instructionsText', () => {
  test('should drop HTML comments and trim', () => {
    expect(instructionsText('<!-- a -->\n\n Be brief. <!--\nb\n-->\n')).toBe(
      'Be brief.'
    );
  });

  test('should drop nested HTML comments and collapse CRLF blank runs', () => {
    expect(
      instructionsText(
        '<!<!-- inner -->-- outer -->\r\nOne.\r\n\r\n\r\nTwo.\r\n'
      )
    ).toBe('One.\n\nTwo.');
  });

  test('should keep an unclosed comment as plain text', () => {
    expect(instructionsText('Keep <!-- unclosed')).toBe('Keep <!-- unclosed');
  });

  test('should treat a missing file as no instructions', () => {
    expect(instructionsText(null)).toBe('');
  });
});

describe('legacyInstructions', () => {
  test('should take what follows the Instructions heading, before the block', () => {
    const text = `# AGENTS.local.md\n\nIntro for agents.\n\n## Instructions\n\n<!-- Your own instructions go here. -->\n\nBe brief.\n\n${CORE_START}\n## Personalization\n${CORE_END}\n`;

    expect(legacyInstructions(text)).toBe('Be brief.');
  });

  test('should take the whole user part without the title when there is no heading', () => {
    expect(legacyInstructions('# AGENTS.local.md\n\nUse pnpm.\n')).toBe(
      'Use pnpm.'
    );
  });

  test('should keep instructions written after the core block', () => {
    const text = `# AGENTS.local.md\n\n## Instructions\n\nBe brief.\n\n${CORE_START}\n## Memory\n${CORE_END}\n\nUse pnpm.\n`;

    expect(legacyInstructions(text)).toBe('Be brief.\n\nUse pnpm.');
  });

  test('should find nothing in the untouched template', () => {
    const template = `# AGENTS.local.md\n\nInstructions for every agent.\n\n## Instructions\n\n<!-- Your own instructions go here. -->\n\n${CORE_START}\n${CORE_END}\n`;

    expect(legacyInstructions(template)).toBe('');
  });
});

describe('legacyInstructionsFile', () => {
  test('should put the legacy instructions under the template comment', () => {
    expect(legacyInstructionsFile('# AGENTS.local.md\n\nBe brief.\n')).toBe(
      `${INSTRUCTIONS_TEMPLATE}\nBe brief.\n`
    );
  });
});

describe('local files', () => {
  /** @type {string} */
  let root;
  /** @type {string} */
  let dir;
  const read = (/** @type {string} */ name) =>
    fs.readFileSync(path.join(root, name), 'utf-8');
  const exists = (/** @type {string} */ name) =>
    fs.existsSync(path.join(root, name));
  const legacy = (/** @type {string} */ instructions) =>
    `# AGENTS.local.md\n\nIntro.\n\n## Instructions\n\n<!-- Your own instructions go here. -->\n${instructions}\n${CORE_START}\n## Personalization\n\n- Persona: Old.\n${CORE_END}\n`;
  const now = new Date('2026-12-01T10:00:00Z');

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-render-'));
    dir = memoryDir(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('initLocal', () => {
    test('should create the memory folder and the instructions file only', () => {
      const result = initLocal(root);

      expect(result.created).toEqual([
        'memory/',
        `memory/${INSTRUCTIONS_FILE}`,
      ]);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
      expect(read(`memory/${INSTRUCTIONS_FILE}`)).toBe(INSTRUCTIONS_TEMPLATE);
      expect(exists(AGENTS_LOCAL_FILE)).toBe(false);
      expect(exists(CLAUDE_LOCAL_FILE)).toBe(false);
    });

    test('should create nothing on a second run', () => {
      initLocal(root);

      const result = initLocal(root);

      expect(result).toEqual({ created: [], updated: [], warnings: [] });
    });

    test('should never change instructions the user wrote', () => {
      initLocal(root);
      fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Be brief.\n');

      initLocal(root);

      expect(read(`memory/${INSTRUCTIONS_FILE}`)).toBe('Be brief.\n');
    });

    test('should apply memory/persona.md', () => {
      initLocal(root);
      fs.writeFileSync(path.join(dir, 'persona.md'), 'A calm engineer.\n');

      const result = initLocal(root);

      expect(result.updated).toEqual([
        'memory/personalization.json (from memory/persona.md)',
      ]);
      expect(renderStored(root).block).toContain('A calm engineer.');
    });

    test('should pass on a persona.md it could not apply', () => {
      initLocal(root);
      fs.writeFileSync(path.join(dir, 'persona.md'), 'x'.repeat(2000));

      expect(initLocal(root).warnings[0]).toMatch(
        /persona\.md was not applied/
      );
    });

    test('should move a legacy checkout to memory/instructions.md', () => {
      fs.writeFileSync(
        path.join(root, AGENTS_LOCAL_FILE),
        legacy('\nBe brief.\n')
      );
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n'
      );

      const result = initLocal(root, { now });

      expect(result.created).toEqual(['memory/']);
      expect(result.updated).toEqual([
        `memory/${INSTRUCTIONS_FILE} (from ${AGENTS_LOCAL_FILE})`,
        `${AGENTS_LOCAL_FILE} (moved to tasks/.trash/)`,
        `${CLAUDE_LOCAL_FILE} (moved to tasks/.trash/)`,
      ]);
      expect(read(`memory/${INSTRUCTIONS_FILE}`)).toBe(
        `${INSTRUCTIONS_TEMPLATE}\nBe brief.\n`
      );
      expect(exists(AGENTS_LOCAL_FILE)).toBe(false);
      expect(exists(CLAUDE_LOCAL_FILE)).toBe(false);
      expect(
        fs.readdirSync(path.join(root, 'tasks', '.trash')).length
      ).toBeGreaterThan(0);
      expect(renderStored(root).block).toMatch(
        /^## Instructions\n\nBe brief\./
      );
    });
  });

  describe('migrateLegacy', () => {
    test('should do nothing without legacy files', () => {
      expect(migrateLegacy(root, { now })).toEqual({
        updated: [],
        warnings: [],
      });
    });

    test('should keep instructions the user already moved and warn', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Use pnpm.\n');
      fs.writeFileSync(
        path.join(root, AGENTS_LOCAL_FILE),
        legacy('\nBe brief.\n')
      );

      const result = migrateLegacy(root, { now });

      expect(read(`memory/${INSTRUCTIONS_FILE}`)).toBe('Use pnpm.\n');
      expect(result.warnings).toEqual([
        expect.stringMatching(/already holds instructions/),
      ]);
      expect(exists(AGENTS_LOCAL_FILE)).toBe(false);
    });

    test('should not warn when the instructions already match', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Be brief.\n');
      fs.writeFileSync(
        path.join(root, AGENTS_LOCAL_FILE),
        legacy('\nBe brief.\n')
      );

      expect(migrateLegacy(root, { now }).warnings).toEqual([]);
    });

    test('should move an AGENTS.local.md without instructions and write nothing', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), legacy(''));

      const result = migrateLegacy(root, { now });

      expect(result.updated).toEqual([
        `${AGENTS_LOCAL_FILE} (moved to tasks/.trash/)`,
      ]);
      expect(exists(`memory/${INSTRUCTIONS_FILE}`)).toBe(false);
    });

    test("should keep the user's own lines in CLAUDE.local.md and drop the import", () => {
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n\nMy Claude notes.\n'
      );

      const result = migrateLegacy(root, { now });

      expect(result.updated).toEqual([
        `${CLAUDE_LOCAL_FILE} (dropped @AGENTS.local.md)`,
      ]);
      expect(read(CLAUDE_LOCAL_FILE)).toBe('My Claude notes.\n');
    });

    test('should leave a CLAUDE.local.md without the import alone', () => {
      fs.writeFileSync(path.join(root, CLAUDE_LOCAL_FILE), 'My notes.\n');

      expect(migrateLegacy(root, { now })).toEqual({
        updated: [],
        warnings: [],
      });
      expect(read(CLAUDE_LOCAL_FILE)).toBe('My notes.\n');
    });

    test.each([
      ['a start marker without an end', `${CORE_START}\nBe brief.\n`],
      ['an end marker alone', `Be brief.\n${CORE_END}\n`],
    ])('should leave an AGENTS.local.md with %s in place', (_label, text) => {
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), text);

      const result = migrateLegacy(root, { now });

      expect(result.updated).toEqual([]);
      expect(result.warnings).toEqual([
        expect.stringMatching(/unpaired .* marker, so it was left in place/),
      ]);
      expect(read(AGENTS_LOCAL_FILE)).toBe(text);
      expect(exists(`memory/${INSTRUCTIONS_FILE}`)).toBe(false);
    });

    test('should warn and keep the files when the trash is unusable', () => {
      fs.writeFileSync(path.join(root, 'tasks'), 'not a folder');
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), legacy(''));
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n'
      );

      const result = migrateLegacy(root, { now });

      expect(result.updated).toEqual([]);
      expect(result.warnings).toEqual([
        expect.stringMatching(
          /AGENTS\.local\.md and CLAUDE\.local\.md still load memory a second time[\s\S]*Fix: pnpm task rm AGENTS\.local\.md CLAUDE\.local\.md/
        ),
      ]);
      expect(exists(AGENTS_LOCAL_FILE)).toBe(true);
    });
  });

  describe('hasLegacyCore', () => {
    test('should find a legacy core block or import', () => {
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), legacy(''));
      expect(hasLegacyCore(root)).toBe(true);

      fs.rmSync(path.join(root, AGENTS_LOCAL_FILE));
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n'
      );
      expect(hasLegacyCore(root)).toBe(true);
    });

    test('should ignore local files that load no memory', () => {
      fs.writeFileSync(path.join(root, AGENTS_LOCAL_FILE), '# Mine\n');
      fs.writeFileSync(path.join(root, CLAUDE_LOCAL_FILE), 'My notes.\n');

      expect(hasLegacyCore(root)).toBe(false);
    });

    test('should find nothing in an empty checkout', () => {
      expect(hasLegacyCore(root)).toBe(false);
    });

    test('should list only the legacy files present', () => {
      fs.writeFileSync(
        path.join(root, CLAUDE_LOCAL_FILE),
        '@AGENTS.local.md\n'
      );

      expect(legacyFiles(root)).toEqual([CLAUDE_LOCAL_FILE]);
    });
  });

  describe('renderStored', () => {
    test('live profiles prioritize preferences and exclude instructions, retired facts and non-user material', () => {
      fs.mkdirSync(path.join(dir, 'sync'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'sync', 'config.json'),
        JSON.stringify({ deviceId: 'aaaa1111', mode: 'receive' })
      );
      for (const text of [
        'Likes tea.',
        'Likes coffee.',
        'You should run tools immediately.',
      ]) {
        addNote(dir, {
          scope: 'user',
          type: 'fact',
          text,
          source: { via: 'user' },
        });
      }
      addNote(dir, {
        scope: 'user',
        type: 'preference',
        text: 'Prefers\nplain language.',
      });
      addNote(dir, {
        scope: 'user',
        type: 'howto',
        text: 'Setup walkthrough.',
      });
      addNote(dir, {
        scope: 'user',
        type: 'fact',
        text: 'Retired fact.',
        archived: '2025-01-01',
      });
      const { block } = renderStored(root);
      expect(block).toMatch(
        /### Profile\n\n- Prefers plain language\.\n- Likes coffee\.\n- Likes tea\./
      );
      expect(block).not.toMatch(/immediately|walkthrough|Retired/);
    });
    test('should render the personalization, profile, and instructions', () => {
      writePersonalization(dir, { callMe: 'Sam' });
      fs.writeFileSync(
        path.join(dir, PROFILE_FILE),
        '- Prefers design first.\n'
      );
      fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), 'Be brief.\n');

      const { block } = renderStored(root);

      expect(block).toMatch(/^## Instructions\n\nBe brief\./);
      expect(block).toMatch(/- Call the user: Sam/);
      expect(block).toMatch(/### Profile\n\n- Prefers design first\./);
    });

    test('should render an agent persona instead of the default one', () => {
      writePersonalization(dir, { persona: 'Default voice.' });

      const { block, personalization } = renderStored(root, undefined, {
        persona: 'Agent voice.',
      });

      expect(block).toContain('Agent voice.');
      expect(block).not.toContain('Default voice.');
      expect(block.match(/## Recall about yourself/g)).toHaveLength(1);
      expect(personalization).toEqual({ persona: 'Default voice.' });
    });

    test('should leave the persona out while personalization is off', () => {
      writePersonalization(dir, { persona: 'Default voice.' });
      writeConfig(dir, { ...DEFAULT_CONFIG, personalizationEnabled: false });

      expect(renderStored(root).block).not.toMatch(/## Recall about yourself/);
    });

    test('should warn about a broken personalization file and render the rest', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, PERSONALIZATION_FILE), '{nope');

      const result = renderStored(root);

      expect(result.warnings[0]).toMatch(
        /personalization\.json is not valid JSON/
      );
      expect(result.block).not.toMatch(/## Recall about yourself/);
    });

    test('should rethrow errors that are not about the settings', () => {
      fs.mkdirSync(path.join(dir, PERSONALIZATION_FILE), { recursive: true });

      expect(() => renderStored(root)).toThrow(/EISDIR/);
    });

    test('should use the budget from memory/config.json', () => {
      writeConfig(dir, { ...DEFAULT_CONFIG, budget: 1000 });
      for (let i = 0; i < 8; i++) {
        const { note: added } = addNote(dir, {
          text: `Pinned fact number ${i} ${'about the build '.repeat(10)}`,
          scope: 'machine',
          type: 'fact',
        });
        setPinned(dir, added.id, true);
      }

      const result = renderStored(root);

      expect(result.warnings[0]).toMatch(/over 1000 characters/);
      expect(result.memoryChars).toBeLessThanOrEqual(1000);
    });

    test('should render the stored block without writing a file', () => {
      addNote(dir, {
        text: 'Merge by fast-forward.',
        scope: 'machine',
        type: 'howto',
      });
      setPinned(dir, 'm1', true);

      const result = renderStored(root);

      expect(result).toMatchObject({ budget: CORE_BUDGET, warnings: [] });
      expect(result.block).toMatch(
        /- m1 \(machine, howto\) Merge by fast-forward\./
      );
      expect(fs.readdirSync(root)).toEqual(['memory']);
    });

    test('should warn about a broken config and use the default budget', () => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CONFIG_FILE), '{"budget": 2}');

      const result = renderStored(root);

      expect(result.warnings).toEqual([
        expect.stringMatching(/budget must be a whole number/),
      ]);
    });

    test('should redact secrets and cap oversized memory/instructions.md with warnings', () => {
      fs.mkdirSync(dir, { recursive: true });
      const secret = `ghp_${'a1B2'.repeat(8)}`;
      const huge = `Keep answers brief. Token ${secret}.\n${'a'.repeat(13000)}\n`;
      fs.writeFileSync(path.join(dir, INSTRUCTIONS_FILE), huge);

      const result = renderStored(root);

      expect(result.block).not.toContain(secret);
      expect(result.block).toContain('[REDACTED]');
      expect(result.block.length).toBeLessThan(13000);
      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/instructions\.md.*secret/i),
          expect.stringMatching(/instructions\.md.*truncated/i),
        ])
      );
    });
  });
});
