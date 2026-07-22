/**
 * Manual test script: stats and downloads a single file from a discovered
 * peer's FileTransfer service, using the `Peer` orchestration layer (see
 * `src/peer.ts`) — same connection pattern as every other example.
 *
 *   pnpm example:filetransfer-download -- "/Engine Library/Database2/m.db"
 *   pnpm example:filetransfer-download -- "/Engine Library/Database2/m.db" "Honusz (USB 1)"
 *
 * IMPORTANT: quote the path argument — without quotes, a shell splits it on
 * every space and this script only ever sees the piece before the first
 * one (e.g. just "/Engine"). Separately, and more subtly: `pnpm run
 * <script> -- <args>` does NOT strip that `--` before it reaches this
 * script's own `process.argv` — confirmed directly, see `scriptArgs()` in
 * `./filetransfer-shared.ts`. An earlier version of this script read
 * `process.argv[2]` directly, which silently picked up the literal
 * string `"--"` as if it were the path whenever invoked exactly as this
 * usage line recommends — that, not the space in "Engine Library", is
 * what actually broke path parsing. Fixed by filtering `--` out in
 * `scriptArgs()` rather than indexing `process.argv` directly.
 *
 * The path argument is a *subpath* under whichever top-level source this
 * peer offers (e.g. a USB drive) — it does NOT start with the source's own
 * name. That name isn't guessable, so this script discovers it first via
 * an empty-path `RequestList` (see `resolveSourceName` in
 * `./filetransfer-shared.ts`) and prepends it automatically. If more than
 * one source is found, the first one is used unless a second argument
 * names (or indexes) a specific one — the discovered list is printed
 * either way.
 *
 * This exercises the most solid part of FileTransfer (see
 * docs/FILETRANSFER_FINDINGS.md): connect → `requestStat` → `requestFileSize`
 * → repeated `requestChunk` → `sendTransferComplete`. All four calls share
 * one `operationId` for the life of this one logical operation, matching
 * every real capture seen — see `FileTransferConnection`'s class doc for
 * why that's not automatic.
 *
 * Also runs its own FileTransferServer (registered via `peer.addServer`),
 * same as every other example — but unlike BeatInfo/Syncing/Broadcast,
 * this library doesn't implement the *listing/source* role yet (see
 * `FileTransferServer`'s class doc), so an accepted connection here can't
 * answer what a peer asks it for.
 *
 * That accepted connection is still put to use, though: a peer whose
 * DeviceId always dials (e.g. a `0x0000`-prefixed one — see
 * `DeviceId.initiatesConnectionTo`) never shows up via `serviceAvailable`,
 * so this script also runs `downloadFile` against an accepted connection
 * once its opening handshake reveals who it is (see
 * `waitForAcceptedDeviceId` in `./filetransfer-shared.ts`), sharing the
 * same `attempted` dedup set as the dial-out path so a peer reachable
 * either way is only ever downloaded from once.
 */
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Peer } from '../src/peer.js';
import { buildSourcePath, downloadAllChunks, resolveSourceName, scriptArgs, waitForAcceptedDeviceId } from './filetransfer-shared.js';
import { FileTransferConnection, FileTransferServer } from '../src/services/filetransfer/index.js';
import { dedupedServiceAvailable, describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

function requireTargetPath(): string {
  const value = scriptArgs()[0];
  if (!value) {
    console.error(
      'Usage: pnpm example:filetransfer-download -- "<subpath under a source, e.g. /Engine Library/Database2/m.db>" ["<source name or index>"]',
    );
    process.exit(1);
  }
  return value;
}

const targetSubPath = requireTargetPath();
const sourceSelector = scriptArgs()[1];

/** Logs traffic this script isn't actively driving, but that's useful to see live while testing — same "watch and report" stance as syncing.ts's `unknown` handling. */
function watchMiscTraffic(connection: FileTransferConnection, label: string): void {
  connection.on('dataUpdate', ({ operationId, ranges, currentFileSize }) => {
    const rangeText = ranges.map((r) => `[${r.startChunkIndex},${r.endChunkIndex}]`).join(', ') || '(none)';
    console.log(`  .. [${label}] DataUpdate on operationId ${operationId} — ranges=${rangeText}, currentFileSize=${currentFileSize} (observational only, see docs/FILETRANSFER_FINDINGS.md)`);
  });
  connection.on('pageLock', ({ operationId, value }) => {
    console.log(`  .. [${label}] PageLock on operationId ${operationId}, value=${value}`);
  });
  connection.on('pingAck', ({ operationId }) => {
    console.log(`  .. [${label}] PingAck on operationId ${operationId}`);
  });
  connection.on('deviceShutdown', ({ operationId }) => {
    console.log(`  !! [${label}] DeviceShutdown on operationId ${operationId} — the backing resource just disappeared`);
  });
  connection.on('unknown', ({ operationId, type, body }) => {
    console.log(
      `  !! [${label}] UNKNOWN message on operationId ${operationId} — type=0x${type.toString(16)} body=${body.toString('hex')}. ` +
        'Not a decode failure, just a shape this library doesn\'t understand yet — see docs/FILETRANSFER_FINDINGS.md.',
    );
  });
  connection.on('error', (error) => console.error(`  FileTransfer connection error (${label}):`, error.message));
  connection.on('close', () => console.log(`  FileTransfer connection to ${label} closed`));
}

async function downloadFile(connection: FileTransferConnection, path: string, label: string): Promise<void> {
  const operationId = connection.allocateOperationId();
  console.log(`\n[${label}] operationId=${operationId} — requestStat: ${path}`);

  const stat = await connection.requestStat(operationId, path);
  if (!stat.exists) {
    console.log('  FileStat says this path does not exist. Stopping.');
    return;
  }
  console.log(
    `  exists — fileSize=${stat.fileSize}, permissions=0x${stat.permissions.toString(16)} ` +
      `(3 unconfirmed 13-byte blocks not shown — see docs/FILETRANSFER_FINDINGS.md's FileStat writeup)`,
  );

  const { fileSize } = await connection.requestFileSize(operationId, path);
  console.log(`  FileSize confirms: ${fileSize} bytes`);
  if (fileSize !== Number(stat.fileSize)) {
    console.log(`  !! FileStat and FileSize disagree (${stat.fileSize} vs ${fileSize}) — worth reporting, this wasn't seen in any capture so far.`);
  }

  const { data } = await downloadAllChunks(connection, operationId, BigInt(fileSize));

  connection.sendTransferComplete(operationId);
  console.log(`  sent TransferComplete for operationId ${operationId}.`);

  const outputPath = `downloads/${basename(path)}`;
  await writeFile(outputPath, data);
  console.log(`  saved to ${outputPath}`);
}

async function main(): Promise<void> {
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);
  console.log(`Target subpath: ${targetSubPath}${sourceSelector ? ` (source: ${sourceSelector})` : ''}`);

  // Shared across both the dial-out and dial-in paths below, so a peer
  // reachable either way (or somehow both) is only ever downloaded from
  // once — see this file's own doc comment.
  const attempted = new Set<string>();

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
    connection.on('requestStat', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestStat(operationId=${operationId}, path=${path}) — no source role implemented, not answering.`),
    );
    connection.on('requestList', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestList(operationId=${operationId}, path=${path}) — auto-answering "we have nothing" (see FileTransferConnection's class doc).`),
    );
    watchMiscTraffic(connection, label);

    waitForAcceptedDeviceId(connection)
      .then(async (deviceId) => {
        const peerLabel = describePeer(peer, deviceId);
        console.log(`  Peer identified itself as ${peerLabel}`);

        const key = deviceId.toUuid();
        if (attempted.has(key)) {
          console.log('  (already downloaded from this peer via dialing out — ignoring this inbound connection)');
          return;
        }
        attempted.add(key);

        const knownName = peer.getKnownPeer(deviceId)?.deviceName ?? deviceId.toUuid();
        const sourceName = await resolveSourceName(connection, knownName, sourceSelector);
        const fullPath = buildSourcePath(sourceName, targetSubPath);
        await downloadFile(connection, fullPath, knownName);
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
        watchMiscTraffic(connection, discovered.deviceName);
        const sourceName = await resolveSourceName(connection, discovered.deviceName, sourceSelector);
        const fullPath = buildSourcePath(sourceName, targetSubPath);
        await downloadFile(connection, fullPath, discovered.deviceName);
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
