/**
 * Extract static command words for the Windows Codex guard. The input is
 * never evaluated. Each nested expression gets its own command context,
 * including quotes, line continuations and statement boundaries.
 *
 * @typedef {{words: string[], quoted: Set<number>}} PowerShellCommand
 */

/**
 * Quoted expressions are data, except in command position after a call
 * operator. Literal lists feed the enclosing command. Other statements in
 * an array or substitution are checked independently.
 * @param {string} input
 * @param {(words: string[], quoted: Set<number>) => string[]} [groupPaths]
 *   Static path results of a nested command, without executing it.
 * @returns {PowerShellCommand[] | null} null for ambiguous calls or excessive nesting
 */
export function powerShellCommands(input, groupPaths) {
  const line = input.replace(/\r\n?/g, '\n');
  /** @type {PowerShellCommand[]} */
  const commands = [];
  let i = 0;
  let ambiguous = false;

  /**
   * @param {number} depth
   * @param {{ close?: string, hash?: boolean }} [scope]
   * @returns {string[]}
   */
  function scan(depth, { close = '', hash = false } = {}) {
    if (depth > 64) {
      ambiguous = true;
      return [];
    }
    /** @type {string[]} */
    const literals = [];
    /** @type {string[]} */
    let words = [];
    /** @type {Set<number>} */
    let quoted = new Set();
    /** @type {string | null} */
    let word = null;
    let call = false;
    let inKey = hash;
    let groupedValue = false;
    const endWord = () => {
      if (word !== null) words.push(word);
      word = null;
    };
    const endStatement = (separator = '') => {
      endWord();
      // Only a complete hash entry starts another key. A pipe, a call
      // operator or a newline immediately after '=' stays inside the value.
      if (
        hash &&
        (separator === ';' ||
          (separator === '\n' && (words.length || groupedValue)))
      )
        inKey = true;
      const list =
        close === ')' &&
        !call &&
        /^(?:,|\$|\[|[-+]?\d)/.test(words[0]) &&
        words.some((value, index) => value === ',' && !quoted.has(index));
      if (quoted.has(0) || list) {
        // An expression (including a cast) can span several words before
        // its first comma. Keep quoted members even if the first is unknown.
        if (!quoted.has(0)) literals.push('');
        for (const index of quoted) literals.push(words[index]);
      }
      // A comma alone does not prove the leading word is inert data.
      if (words.length && !quoted.has(0)) {
        commands.push({ words, quoted });
        if (close === ')' && groupPaths) {
          for (const path of groupPaths(words, quoted)) literals.push(path);
        }
      }
      words = [];
      quoted = new Set();
      call = false;
      groupedValue = false;
    };
    const scanSubexpr = () => {
      i += 2;
      const values = scan(depth + 1, { close: ')' });
      if (values.length === 1) word = (word ?? '') + values[0];
      else if (call && !words.length) ambiguous = true;
    };

    while (i < line.length && !ambiguous) {
      const c = line[i];
      // Outside quotes, reset at the operator for variable assignments and
      // hashtable entry keys. Leave argument flags intact.
      if (
        c === '=' &&
        (inKey || (!quoted.has(0) && /^(?:\$|\[)/.test(words[0] ?? word ?? '')))
      ) {
        words = [];
        quoted = new Set();
        word = null;
        call = false;
        inKey = false;
        i++;
        continue;
      }
      if (line.startsWith('${', i)) {
        // Braces within a variable name do not introduce a script block.
        const start = i;
        i += 2;
        while (i < line.length && line[i] !== '}') {
          if (line[i] === '`') i++;
          i++;
        }
        word = (word ?? '') + line.slice(start, ++i);
      } else if (line.startsWith('<#', i)) {
        endWord();
        const end = line.indexOf('#>', i + 2);
        i = end < 0 ? line.length : end + 2;
      } else if (c === '#' && word === null) {
        const end = line.indexOf('\n', i);
        i = end < 0 ? line.length : end;
      } else if (c === '`') {
        const escaped = line[++i];
        if (escaped && escaped !== '\n') word = (word ?? '') + escaped;
        i++;
      } else if (
        (c === "'" || c === '"') &&
        word?.endsWith('@') &&
        /^[ \t]*\n/.test(line.slice(i + 1))
      ) {
        // Keep a colon-attached parameter separate from its literal body.
        word = word.slice(0, -1) || null;
        endWord();
        if (words.length || !call) quoted.add(words.length);
        word = '';
        i = line.indexOf('\n', i + 1) + 1;
        while (i < line.length && !ambiguous) {
          if (line[i - 1] === '\n' && line.startsWith(c + '@', i)) {
            if (word.endsWith('\n')) word = word.slice(0, -1);
            i += 2;
            break;
          }
          if (c === '"' && line.startsWith('$(', i)) {
            scanSubexpr();
            continue;
          }
          if (c === '"' && line[i] === '`') i++;
          word += line[i++] ?? '';
        }
      } else if (c === "'" || c === '"') {
        if (word === null && (words.length || !call)) quoted.add(words.length);
        word ??= '';
        i++;
        while (i < line.length && !ambiguous) {
          if (line[i] === c) {
            i++;
            if (line[i] !== c) break;
          } else if (c === '"' && line.startsWith('$(', i)) {
            scanSubexpr();
            continue;
          } else if (c === '"' && line[i] === '`') {
            i++;
          }
          word += line[i++] ?? '';
        }
      } else if (c === '{' && word?.endsWith('@')) {
        word = word.slice(0, -1) || null;
        endWord();
        i++;
        scan(depth + 1, { close: '}', hash: true });
        groupedValue = true;
      } else if (c === '{') {
        endStatement();
        i++;
        scan(depth + 1, { close: '}' });
        groupedValue = true;
      } else if (
        c === '(' ||
        ((c === '$' || c === '@') && line[i + 1] === '(')
      ) {
        i += c === '(' ? 1 : 2;
        const values = scan(depth + 1, { close: ')' });
        groupedValue = true;
        if (call && !words.length && word === null) {
          if (values.length !== 1) ambiguous = true;
          else words.push(values[0]);
        } else if (words.length || values.length) {
          endWord();
          // A leading group may be the first element of a longer list.
          // Keep the argument slot even when the group's result is unknown.
          // Otherwise a switch such as -TotalCount consumes the next path.
          if (!values.length) values.push('');
          for (const [index, value] of values.entries()) {
            if (index) words.push(',');
            quoted.add(words.length);
            words.push(value);
          }
        }
      } else if (c === close) {
        i++;
        break;
      } else if (c === ',') {
        endWord();
        words.push(',');
        i++;
      } else if (
        c === '\n' &&
        word === null &&
        words.at(-1) === ',' &&
        !quoted.has(words.length - 1)
      ) {
        i++;
      } else if (';&|\n}'.includes(c)) {
        endStatement(c);
        call = c === '&' && line[i - 1] !== '&';
        i++;
      } else if (/\s/.test(c)) {
        endWord();
        i++;
      } else {
        word = (word ?? '') + c;
        i++;
      }
    }
    endStatement();
    return literals;
  }

  scan(0);
  return ambiguous ? null : commands;
}
