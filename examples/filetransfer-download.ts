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
 * `FileTransferServer`'s class doc), so an accepted connection here can
 * only log what a peer asked for, not actually answer it.
 */
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Peer } from '../src/peer.js';
import { buildSourcePath, resolveSourceName, scriptArgs } from './filetransfer-shared.js';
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
  connection.on('dataUpdate', ({ operationId, body }) => {
    console.log(`  .. [${label}] DataUpdate on operationId ${operationId} (${body.length} bytes) — meaning still unresolved, see docs/FILETRANSFER_FINDINGS.md`);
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

  const totalSize = BigInt(fileSize);
  const chunks: Buffer[] = [];
  let received = 0n;
  let chunkIndex = 0n;
  let chunkSize: bigint | undefined;

  while (received < totalSize) {
    const { byteOffset, data } = await connection.requestChunk(operationId, chunkIndex);
    if (chunkSize === undefined && data.length > 0) chunkSize = BigInt(data.length);
    const expectedOffset = chunkSize !== undefined ? chunkIndex * chunkSize : byteOffset;
    if (byteOffset !== expectedOffset) {
      console.log(`\n  !! offset mismatch — expected chunkIndex(${chunkIndex}) * chunkSize(${chunkSize}) = ${expectedOffset}, got ${byteOffset}`);
    }
    chunks.push(data);
    received += BigInt(data.length);
    process.stdout.write(`\r  downloading... ${received}/${totalSize} bytes (chunk ${chunkIndex}, chunkSize=${chunkSize ?? '?'})   `);
    if (data.length === 0) {
      console.log('\n  !! got a zero-length chunk before reaching the expected total size — stopping to avoid looping forever.');
      break;
    }
    chunkIndex += 1n;
  }
  console.log(`\n  done — ${chunks.length} chunk(s), ${received} bytes total.`);

  connection.sendTransferComplete(operationId);
  console.log(`  sent TransferComplete for operationId ${operationId}.`);

  const outputPath = `downloads/${basename(path)}`;
  await writeFile(outputPath, Buffer.concat(chunks));
  console.log(`  saved to ${outputPath}`);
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
    connection.on('requestStat', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestStat(operationId=${operationId}, path=${path}) — no source role implemented, not answering.`),
    );
    connection.on('requestList', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestList(operationId=${operationId}, path=${path}) — auto-answering "we have nothing" (see FileTransferConnection's class doc).`),
    );
    watchMiscTraffic(connection, label);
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
