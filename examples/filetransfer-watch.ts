/**
 * Manual test script: watches a remote db-shaped file for changes made by
 * its *owner* (the peer that has the actual disk), using the `Peer`
 * orchestration layer (see `src/peer.ts`) — same connection pattern as
 * every other example.
 *
 *   pnpm example:filetransfer-watch -- "/Engine Library/Database2/m.db" [intervalMs] ["<source name or index>"]
 *
 * IMPORTANT: quote the path argument — an unquoted path gets split by the
 * shell on every space. Also see `scriptArgs()` in `./filetransfer-shared.ts`
 * for a separate, subtler bug this and the download script both used to
 * have: `pnpm run <script> -- <args>` doesn't strip that `--` before it
 * reaches `process.argv`, so reading `process.argv[2]` directly (as an
 * earlier version of this script did) silently read the literal `"--"`
 * token as if it were the path. The path argument is also a *subpath*
 * under whichever top-level source this peer offers (e.g. a USB drive),
 * not a path starting with the source's own name; that name is discovered
 * automatically via an empty-path `RequestList` (see `resolveSourceName`)
 * and prepended for you.
 *
 * This is deliberately the *pull* half of "retrieving updates" from
 * docs/FILETRANSFER_FINDINGS.md's flow 3a, not the push-your-own-writes
 * half (flow 3b) — that direction is explicitly the least-settled part of
 * the protocol (no confirmed ack for "the push succeeded"), so there's
 * nothing solid yet to build an example around. This script only ever
 * reads.
 *
 * Re-reads chunk 0 (the file's own header) on a timer and compares two
 * well-known SQLite fields — `change_counter` (byte offset 24) and
 * `page_count` (byte offset 28), both big-endian u32 — against what it
 * saw last time. This is genuinely SQLite-specific knowledge, not
 * something `FileTransferConnection` understands or should: the library
 * only ever hands back raw chunk bytes, this script is the one applying
 * meaning to them, the same layering this library uses everywhere else
 * (e.g. Broadcast not interpreting its own JSON payloads).
 *
 * `operationId` is allocated once and reused for every re-read for the
 * life of this watch — matching the real "watch handle" behavior
 * documented for `Ping`/`DataUpdate` traffic, not a fresh operationId per
 * poll.
 */
import { Peer } from '../src/peer.js';
import { buildSourcePath, resolveSourceName, scriptArgs } from './filetransfer-shared.js';
import { FileTransferConnection, FileTransferServer } from '../src/services/filetransfer/index.js';
import { dedupedServiceAvailable, describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

function requireTargetPath(): string {
  const value = scriptArgs()[0];
  if (!value) {
    console.error(
      'Usage: pnpm example:filetransfer-watch -- "<subpath under a source, e.g. /Engine Library/Database2/m.db>" [pollIntervalMs] ["<source name or index>"]',
    );
    process.exit(1);
  }
  return value;
}

const targetSubPath = requireTargetPath();
const pollIntervalMs = Number(scriptArgs()[1] ?? 5000);
const sourceSelector = scriptArgs()[2];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function watchFile(connection: FileTransferConnection, path: string, label: string): Promise<void> {
  const operationId = connection.allocateOperationId();
  console.log(`\n[${label}] operationId=${operationId} — requestStat: ${path}`);

  const stat = await connection.requestStat(operationId, path);
  if (!stat.exists) {
    console.log('  FileStat says this path does not exist. Stopping.');
    return;
  }
  console.log(`  exists — fileSize=${stat.fileSize}. Polling chunk 0 every ${pollIntervalMs}ms (Ctrl+C to stop)...`);

  let lastChangeCounter: number | undefined;
  for (;;) {
    const { data } = await connection.requestChunk(operationId, 0n);
    if (data.length < 32) {
      console.log(`  chunk 0 was only ${data.length} bytes — too small to contain a SQLite header (offset 28). Stopping.`);
      return;
    }
    // SQLite file format: change_counter at byte offset 24, page_count at byte offset 28, both big-endian u32.
    const changeCounter = data.readUInt32BE(24);
    const pageCount = data.readUInt32BE(28);
    const timestamp = new Date().toISOString();

    if (lastChangeCounter === undefined) {
      console.log(`  [${timestamp}] initial: change_counter=${changeCounter}, page_count=${pageCount}`);
    } else if (changeCounter !== lastChangeCounter) {
      console.log(`  [${timestamp}] CHANGED: change_counter ${lastChangeCounter} -> ${changeCounter} (page_count=${pageCount})`);
    } else {
      console.log(`  [${timestamp}] unchanged (change_counter=${changeCounter})`);
    }
    lastChangeCounter = changeCounter;

    await sleep(pollIntervalMs);
  }
}

async function main(): Promise<void> {
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);
  console.log(`Target subpath: ${targetSubPath}${sourceSelector ? ` (source: ${sourceSelector})` : ''}`);

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
    connection.on('connect', (deviceId) => console.log(`  Peer identified itself as ${describePeer(peer, deviceId)}`));
  });
  fileTransferServer.on('error', (error) => console.error('FileTransferServer error:', error));
  peer.addServer(fileTransferServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  const attempted = new Set<string>();
  dedupedServiceAvailable(peer, 'FileTransfer', ({ peer: discovered, port }) => {
    const key = discovered.deviceId.toUuid();
    if (attempted.has(key)) return;
    attempted.add(key);

    FileTransferConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then(async (connection) => {
        connection.on('dataUpdate', ({ operationId, body }) =>
          console.log(`  .. [${discovered.deviceName}] DataUpdate on operationId ${operationId} (${body.length} bytes)`),
        );
        connection.on('deviceShutdown', ({ operationId }) => console.log(`  !! [${discovered.deviceName}] DeviceShutdown on operationId ${operationId}`));
        connection.on('error', (error) => console.error(`  FileTransfer connection error (${discovered.deviceName}):`, error.message));
        const sourceName = await resolveSourceName(connection, discovered.deviceName, sourceSelector);
        const fullPath = buildSourcePath(sourceName, targetSubPath);
        await watchFile(connection, fullPath, discovered.deviceName);
      })
      .catch((error: unknown) => {
        console.error(`  FileTransfer session with ${discovered.deviceName} failed:`, error);
      });
  });

  peer.on('dialError', ({ peer: discovered, error }) => {
    console.error(`  Directory connection to ${discovered.deviceName} failed:`, error.message);
  });
  peer.on('peerLeft', (discovered) => {
    console.log(`\n${discovered.deviceName} (${discovered.deviceId.toUuid()}) left the network, forgetting its services.`);
  });
  peer.on('error', (error) => console.error('Peer error:', error));

  peer.directoryServer.on('error', (error) => console.error('DirectoryServer error:', error));

  await peer.start();
  console.log('Announcing our presence and listening for StageLinq peers... (Ctrl+C to stop)');

  const shutdown = async (): Promise<void> => {
    console.log('\nShutting down...');
    await peer.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
