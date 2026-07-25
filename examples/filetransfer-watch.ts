/**
 * Manual test script: mirrors a remote db-shaped file locally and keeps
 * that mirror updated live, using the `Peer` orchestration layer (see
 * `src/peer.ts`) — same connection pattern as every other example.
 *
 *   pnpm example:filetransfer-watch -- "/Engine Library/Database2/m.db" ["<source name or index>"]
 *
 * IMPORTANT: quote the path argument — an unquoted path gets split by the
 * shell on every space. Also see `scriptArgs()` in `./filetransfer-shared.ts`
 * for a separate, subtler bug this and the download script both used to
 * have: `pnpm run <script> -- <args>` doesn't strip that `--` before it
 * reaches `process.argv`. The path argument is also a *subpath* under
 * whichever top-level source this peer offers (e.g. a USB drive), not a
 * path starting with the source's own name; that name is discovered
 * automatically via an empty-path `RequestList` (see `resolveSourceName`)
 * and prepended for you.
 *
 * This is the *pull* half of "retrieving updates" from
 * docs/FILETRANSFER_FINDINGS.md's flow 3a, not the push-your-own-writes
 * half (flow 3b) — that direction is explicitly the least-settled part of
 * the protocol (no confirmed ack for "the push succeeded"), so there's
 * nothing solid yet to build an example around. This script only ever
 * reads.
 *
 * **The real update flow, confirmed end-to-end against real hardware (see
 * docs/FILETRANSFER_FINDINGS.md's `PageLock`/`DataUpdate` writeup) —
 * this is a deliberate change from an earlier version of this script,
 * which just re-polled chunk 0 on a fixed timer and never actually
 * mirrored the file to disk:**
 *   1. Download the whole file once (stat -> fileSize -> every chunk),
 *      writing it to a local mirror under `downloads/`.
 *   2. Send `PageLock(0)` — this marks us "locked". (Confirmed meaning:
 *      `PageLock` value `1` sent by the receiver means "unlocked"; `0`
 *      means "locked", e.g. because a local reader has the file open.
 *      This was previously "purpose unconfirmed, guessed at
 *      pause/resume" — see the findings doc for the wire evidence that
 *      resolved it.) Starting locked rather than unlocked is itself
 *      found-live behavior: a source doesn't proactively push
 *      `DataUpdate` to a receiver that's simply sitting unlocked without
 *      ever having announced a lock state at all — see
 *      `announceLockState`'s call site below.
 *   3. Wait for `DataUpdate` — the source announces which chunk ranges
 *      changed (and the file's current total size) by re-sending the same
 *      announcement every ~100-150ms for as long as we stay locked. This
 *      is NOT a synchronous "go fetch right now" signal on its own — the
 *      findings doc's live-tested evidence is explicit that treating it
 *      that way doesn't match observed timing. While locked, every
 *      `DataUpdate` just gets buffered (see `pendingRanges` below).
 *   4. What *is* synchronous: the instant we send `PageLock(1)` (i.e.
 *      unlock), we fetch exactly the chunk ranges the most recent
 *      `DataUpdate` announced (within single-digit milliseconds, confirmed
 *      twice in a real capture) and write those bytes into the local
 *      mirror at the byte offset the device itself reports — no
 *      re-download of the whole file needed.
 *
 * This script also demonstrates the other half of the mechanism at the
 * interactive prompt: type "unlock" to check for and fetch whatever's
 * accumulated (sends `PageLock(1)` and immediately drains anything
 * queued up while locked) and "lock" to go back to buffering (sends
 * `PageLock(0)`; any `DataUpdate` that arrives while locked gets buffered,
 * not acted on) — matching what a real player's own frequent
 * `PageLock(1)`/`(0)` toggling during local browsing looks like on the
 * wire (see the findings doc — that toggling is independent background
 * activity, not something bracketing each individual chunk read).
 *
 * `operationId` is allocated once and reused for the life of this watch —
 * matching the real "watch handle" behavior documented for `Ping`/
 * `DataUpdate` traffic, not a fresh operationId per update. This script
 * never sends `TransferComplete`: unlike a one-shot download, a watch is
 * meant to stay open.
 *
 * Also watches an *accepted* connection, not just ones this script dials
 * out to: a peer whose DeviceId always dials (e.g. a `0x0000`-prefixed
 * one — see `DeviceId.initiatesConnectionTo`) never shows up via
 * `serviceAvailable`, so before watching anything this script prompts you
 * to pick *which* peer to use from a live, refreshable list covering both
 * directions (see `createFileTransferPicker` in `./filetransfer-shared.ts`
 * — same picker `filetransfer-browse.ts` and `filetransfer-download.ts`
 * use, for the same reason).
 */
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Peer } from '../src/peer.js';
import { buildSourcePath, createFileTransferPicker, downloadAllChunks, resolveSourceName, scriptArgs } from './filetransfer-shared.js';
import { FileTransferServer, type FileTransferConnection } from '../src/services/filetransfer/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer } from './shared.js';

function requireTargetPath(): string {
  const value = scriptArgs()[0];
  if (!value) {
    console.error('Usage: pnpm example:filetransfer-watch -- "<subpath under a source, e.g. /Engine Library/Database2/m.db>" ["<source name or index>"]');
    process.exit(1);
  }
  return value;
}

const targetSubPath = requireTargetPath();
const sourceSelector = scriptArgs()[1];

async function watchFile(connection: FileTransferConnection, path: string, label: string): Promise<void> {
  const operationId = connection.allocateOperationId();
  console.log(`\n[${label}] operationId=${operationId} — requestStat: ${path}`);

  const stat = await connection.requestStat(operationId, path);
  if (!stat.exists) {
    console.log('  FileStat says this path does not exist. Stopping.');
    return;
  }

  // RequestFileSize must precede RequestChunkRange on a fresh operationId —
  // see docs/FILETRANSFER_FINDINGS.md's DeviceShutdown writeup: skipping it
  // gets a DeviceShutdown back instead of a chunk, even though nothing about
  // the file actually went away.
  const { fileSize } = await connection.requestFileSize(operationId, path);
  console.log(`  exists — fileSize=${stat.fileSize}, FileSize confirms ${fileSize}. Downloading a local mirror before watching for updates...`);

  const { data } = await downloadAllChunks(connection, operationId, BigInt(fileSize));

  const outputPath = `downloads/${basename(path)}`;
  const fileHandle = await open(outputPath, 'w+');
  await fileHandle.write(data, 0, data.length, 0);
  console.log(`  mirror saved to ${outputPath}`);

  // Ranges a DataUpdate has named that we haven't fetched yet — only ever
  // drained while unlocked. See the class doc: DataUpdate's content is
  // real, but this library still never uses its mere arrival to drive
  // fetch timing — only our own PageLock(1) does that.
  let pendingRanges: { startChunkIndex: bigint; endChunkIndex: bigint }[] = [];
  let unlocked = false;

  async function drainPendingRanges(): Promise<void> {
    if (!unlocked || pendingRanges.length === 0) return;
    const ranges = pendingRanges;
    pendingRanges = [];
    for (const { startChunkIndex, endChunkIndex } of ranges) {
      for (let chunkIndex = startChunkIndex; chunkIndex <= endChunkIndex; chunkIndex++) {
        const { byteOffset, data: chunkData } = await connection.requestChunk(operationId, chunkIndex);
        await fileHandle.write(chunkData, 0, chunkData.length, Number(byteOffset));
        console.log(`  merged chunk ${chunkIndex} (${chunkData.length} bytes at offset ${byteOffset}) into ${outputPath}`);
      }
    }
  }

  connection.on('dataUpdate', ({ operationId: eventOperationId, ranges, currentFileSize }) => {
    if (eventOperationId !== operationId) return;
    const rangeText = ranges.map((r) => `[${r.startChunkIndex},${r.endChunkIndex}]`).join(', ') || '(none)';
    const status = unlocked ? 'unlocked, fetching now' : 'locked, buffering until unlocked';
    console.log(`  <- DataUpdate: ranges=${rangeText}, currentFileSize=${currentFileSize} — ${status}`);
    pendingRanges.push(...ranges);
    void drainPendingRanges();
  });
  connection.on('deviceShutdown', ({ operationId: eventOperationId }) => {
    if (eventOperationId === operationId) console.log(`  !! DeviceShutdown on operationId ${operationId} — the backing resource just disappeared.`);
  });

  async function announceLockState(nowUnlocked: boolean): Promise<void> {
    unlocked = nowUnlocked;
    connection.sendPageLock(operationId, unlocked ? 1 : 0);
    console.log(`  -> PageLock(${unlocked ? 1 : 0}) — marking ourselves ${unlocked ? 'unlocked (fetching whatever accumulated)' : 'locked (buffering any DataUpdate until unlocked)'}`);
    await drainPendingRanges();
  }

  // Default watching state is LOCKED, not unlocked — found live: a real
  // source doesn't proactively push DataUpdate to a receiver that's
  // simply sitting unlocked and has never announced a lock state change
  // at all. Starting locked here gets us onto the source's radar right
  // away (any DataUpdate it sends while we're locked gets buffered, per
  // drainPendingRanges above); typing "unlock" then actually fetches
  // whatever accumulated. Without this, a receiver that never manually
  // locks first just never sees an update, no matter how long it waits.
  await announceLockState(false);

  console.log('\nWatching for DataUpdate. When update received, type "unlock" to fetch updates, "lock" to go back to standby, or "q" to stop.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question('> ')).trim().toLowerCase();
      if (answer === 'q') break;
      if (answer === 'lock') await announceLockState(false);
      else if (answer === 'unlock') await announceLockState(true);
      else console.log('  (type "lock", "unlock", or "q")');
    }
  } finally {
    rl.close();
    await fileHandle.close();
  }
}

async function main(): Promise<void> {
  // Uses a random 'mid'-tier id by default. To pin it instead, pass
  // loadConfig({ deviceIdTier: 'high' }) (or 'low') — or set
  // STAGELINQ_DEVICE_ID=1c654db7-c250-46c9-8f40-d8f7a7ef0ec9 in .env (or
  // process.env) to use one specific id outright.
  const config = loadConfig();
  const ignoredSoftware = loadIgnoredSoftware();
  logIgnoredSoftware(ignoredSoftware);
  const peer = new Peer({ config, shouldDialPeer: makeShouldDialPeer(ignoredSoftware) });
  closeIgnoredAcceptedConnections(peer, ignoredSoftware);
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);
  console.log(`Target subpath: ${targetSubPath}${sourceSelector ? ` (source: ${sourceSelector})` : ''}`);

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
  });
  fileTransferServer.on('error', (error) => console.error('FileTransferServer error:', error));
  peer.addServer(fileTransferServer);

  // Set up before peer.start() so no connection/announcement that arrives
  // during Discovery's warmup is missed — see createFileTransferPicker's
  // doc comment.
  const picker = createFileTransferPicker(peer, fileTransferServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));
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

  const picked = await picker.pick();
  if (!picked) {
    console.log('\nNo peer selected. Ctrl+C to exit.');
    return;
  }

  picked.connection.on('error', (error) => console.error(`  FileTransfer connection error (${picked.label}):`, error.message));
  const sourceName = await resolveSourceName(picked.connection, picked.label, sourceSelector);
  const fullPath = buildSourcePath(sourceName, targetSubPath);
  await watchFile(picked.connection, fullPath, picked.label);
  picked.connection.close();
  console.log('\nDone watching. Ctrl+C to exit.');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
