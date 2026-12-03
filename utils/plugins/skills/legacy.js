/**
 * One-line notice for the pnpm skills:* scripts, which stay for one release
 * while kyoten plugin takes over skills.
 */

/** @type {Record<string, string>} */
export const REPLACEMENTS = {
  add: 'kyoten plugin add --url <repo> --skill <name>',
  install: 'kyoten plugin sync',
  link: 'kyoten plugin sync',
  check: 'kyoten plugin list --skill',
};

/**
 * Print, on stderr, which kyoten plugin command replaces pnpm skills:<script>.
 *
 * @param {string} script
 * @param {(text: string) => unknown} [write]
 */
export function printLegacyNotice(
  script,
  write = (text) => process.stderr.write(text)
) {
  const replacement = REPLACEMENTS[script];
  if (!replacement) throw new Error(`Unknown skills script: ${script}`);
  write(
    `Note: pnpm skills:${script} goes away in a later release. Use: ${replacement}\n`
  );
}
