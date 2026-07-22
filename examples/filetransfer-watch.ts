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
 *   2. Send `PageLock(1)` — this marks us "unlocked", i.e. ready to
 *      receive updates. (Confirmed meaning: `PageLock` value `1` sent by
 *      the receiver means "unlocked"; `0` means "locked", e.g. because a
 *      local reader has the file open. This was previously "purpose
 *      unconfirmed, guessed at pause/resume" — see the findings doc for
 *      the wire evidence that resolved it.)
 *   3. Wait for `DataUpdate` — the source announces which chunk ranges
 *      changed (and the file's current total size) by re-sending the same
 *      announcement every ~100-150ms for as long as we stay locked. This
 *      is NOT a synchronous "go fetch right now" signal on its own — the
 *      findings doc's live-tested evidence is explicit that treating it
 *      that way doesn't match observed timing.
 *   4. What *is* synchronous: the instant we send `PageLock(1)`, we fetch
 *      exactly the chunk ranges the most recent `DataUpdate` announced
 *      (within single-digit milliseconds, confirmed twice in a real
 *      capture) and write those bytes into the local mirror at the byte
 *      offset the device itself reports — no re-download of the whole
 *      file needed.
 *
 * This script also demonstrates the other half of the mechanism at the
 * interactive prompt: type "lock" to simulate "we're currently reading our
 * own local copy" (sends `PageLock(0)`; any `DataUpdate` that arrives
 * while locked gets buffered, not acted on) and "unlock" to flip back
 * (sends `PageLock(1)` and immediately drains anything that queued up
 * while locked) — matching what a real player's own frequent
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
 * `serviceAvailable`, so `watchFile` also runs once an accepted
 * connection's opening handshake reveals who it is (see
 * `waitForAcceptedDeviceId` in `./filetransfer-shared.ts`), sharing the
 * same `attempted` dedup set as the dial-out path.
 */
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Peer } from '../src/peer.js';
import { buildSourcePath, downloadAllChunks, resolveSourceName, scriptArgs, waitForAcceptedDeviceId } from './filetransfer-shared.js';
import { FileTransferConnection, FileTransferServer } from '../src/services/filetransfer/index.js';
import { dedupedServiceAvailable, describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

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
    console.log(`  -> PageLock(${unlocked ? 1 : 0}) — marking ourselves ${unlocked ? 'unlocked (ready for updates)' : 'locked (simulating a local read in progress)'}`);
    await drainPendingRanges();
  }

  await announceLockState(true); // default watching state: unlocked, ready for updates

  console.log('\nWatching for DataUpdate. Type "lock" to simulate a local read in progress, "unlock" to resume, or "q" to stop.');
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
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);
  console.log(`Target subpath: ${targetSubPath}${sourceSelector ? ` (source: ${sourceSelector})` : ''}`);

  // Shared across both the dial-out and dial-in paths below, so a peer
  // reachable either way is only ever watched once — see this file's own
  // doc comment.
  const attempted = new Set<string>();

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
    connection.on('error', (error) => console.error(`  FileTransfer connection error (${label}):`, error.message));

    waitForAcceptedDeviceId(connection)
      .then(async (deviceId) => {
        console.log(`  Peer identified itself as ${describePeer(peer, deviceId)}`);

        const key = deviceId.toUuid();
        if (attempted.has(key)) {
          console.log('  (already watching this peer via dialing out — ignoring this inbound connection)');
          return;
        }
        attempted.add(key);

        const knownName = peer.getKnownPeer(deviceId)?.deviceName ?? deviceId.toUuid();
        const sourceName = await resolveSourceName(connection, knownName, sourceSelector);
        const fullPath = buildSourcePath(sourceName, targetSubPath);
        await watchFile(connection, fullPath, knownName);
      })
      .catch((error: unknown) => {
        console.error(`  FileTransfer session with ${label} failed:`, error);
      });
  });
  fileTransferServer.on('error', (error) => console.error('FileTransferServer error:', error));
  peer.addServer(fileTransferServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  dedupedServiceAvailable(peer, 'FileTransfer', ({ peer: discovered, port }) => {
    const key = discovered.deviceId.toUuid();
    if (attempted.has(key)) return;
    attempted.add(key);

    FileTransferConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then(async (connection) => {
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
