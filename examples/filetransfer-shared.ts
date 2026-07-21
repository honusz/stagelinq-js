/** Small pieces shared between the FileTransfer example scripts specifically — not part of the library's public API. */
import type { FileTransferConnection } from '../src/services/filetransfer/index.js';

/**
 * `process.argv.slice(2)`, but with any literal `--` tokens filtered out.
 *
 * `pnpm run <script> -- <args>` does NOT strip that `--` before handing
 * argv to the script the way a plain shell's own option-parsing convention
 * might suggest — confirmed directly: `pnpm example:x -- "a" "b"` hands
 * the script `process.argv = [node, script, '--', 'a', 'b']`, i.e.
 * `process.argv[2]` is the literal string `"--"`, not `"a"`. Reading
 * `process.argv[2]` directly (as an earlier version of these scripts did)
 * silently reads the separator token itself as if it were the first real
 * argument whenever invoked exactly as these scripts' own usage strings
 * recommend — this is what actually broke path parsing, not the space in
 * "Engine Library". Filtering out `--` here makes these scripts work the
 * same way whether or not that separator was included.
 */
export function scriptArgs(): string[] {
  return process.argv.slice(2).filter((arg) => arg !== '--');
}

/**
 * Every real captured path (see docs/FILETRANSFER_FINDINGS.md) is rooted
 * at a top-level *source* name — e.g. `/Engine_BETA (USB 1)/Engine
 * Library/Database2/m.db`, not a bare `/Engine Library/...` — and that
 * name isn't something a caller can guess or hardcode: it has to be
 * discovered by sending an empty-path `RequestList` first (per the
 * findings doc's "Generic path-based directory traversal" section, this
 * is exactly what a top-level browse looks like, just automated here
 * instead of interactive like `examples/filetransfer-browse.ts`).
 *
 * If more than one source is found, this just picks the first one and
 * says so loudly, unless `selector` narrows it down (an exact name match,
 * or a numeric index into the printed list).
 */
export async function resolveSourceName(connection: FileTransferConnection, label: string, selector?: string): Promise<string> {
  const operationId = connection.allocateOperationId();
  console.log(`\n[${label}] operationId=${operationId} — requestList: / (root, discovering available sources)`);
  const { entries, success } = await connection.requestList(operationId, '');

  if (!success) {
    throw new Error('RequestList for the root failed (EndOfListing flag = failure) — no sources to browse.');
  }
  if (entries.length === 0) {
    throw new Error('RequestList for the root came back empty — is a USB drive (or similar source) actually attached to this peer?');
  }

  entries.forEach((entry, index) => {
    console.log(`  [${index}] ${entry.isDirectory ? '<dir> ' : '<file>'} ${entry.name}`);
  });

  if (selector !== undefined) {
    const index = Number(selector);
    const match = Number.isInteger(index) ? entries[index] : entries.find((entry) => entry.name === selector);
    if (!match) {
      throw new Error(`Could not find a source matching "${selector}" (see the numbered list just printed above).`);
    }
    console.log(`  using source: ${match.name}`);
    return match.name;
  }

  const first = entries[0];
  if (!first) {
    throw new Error('RequestList for the root came back empty.');
  }
  if (entries.length > 1) {
    console.log(`  multiple sources found — using the first one (${first.name}). Pass a source name or index as an extra argument to pick a different one.`);
  } else {
    console.log(`  using source: ${first.name}`);
  }
  return first.name;
}

/** Joins a discovered source name with a caller-supplied subpath into the full path shape real captures show (e.g. `/Honusz (USB 1)/Engine Library/Database2/m.db`). */
export function buildSourcePath(sourceName: string, subPath: string): string {
  const normalizedSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `/${sourceName}${normalizedSubPath}`;
}
