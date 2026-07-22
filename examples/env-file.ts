/**
 * Minimal, dependency-free .env-style file support: simple `KEY=VALUE`
 * lines, `#` comments, blank lines ignored, optional surrounding quotes
 * stripped. Deliberately does not support multiline values, variable
 * interpolation, or escape sequences — if config ever needs those, this
 * is the file to replace, not extend.
 *
 * Lives here (not `src/core`) because it exists purely to support
 * `./config.ts`'s `.env` loading — see that file's doc comment for why
 * this project's core library itself never touches the filesystem.
 */

/** Parses .env-style file contents into a flat key/value map. */
export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== '') result[key] = value;
  }

  return result;
}

/** Appends a single `KEY=VALUE` line to .env file contents. */
export function appendEnvLine(contents: string, key: string, value: string): string {
  const trimmed = contents.length === 0 || contents.endsWith('\n') ? contents : `${contents}\n`;
  return `${trimmed}${key}=${value}\n`;
}
