/**
 * Manual test script: an interactive directory browser against a
 * FileTransfer peer you pick from a live list, using the `Peer`
 * orchestration layer (see `src/peer.ts`) — same connection pattern as
 * every other example, but this one drives a terminal prompt instead of
 * just watching.
 *
 *   pnpm example:filetransfer-browse
 *
 * Exercises `RequestList`/`Listing`/`EndOfListing` — see
 * docs/FILETRANSFER_FINDINGS.md's "Generic path-based directory traversal"
 * writeup, which this mirrors: there's no dedicated "list this nested
 * directory" message, just repeated `RequestList` calls with a deeper
 * path string built from whatever name you pick. A fresh `operationId` is
 * used for each listing (one per logical browse action) — see
 * `FileTransferConnection`'s class doc for why `operationId` reuse is a
 * caller decision, not something this library does for you.
 *
 * Selecting a directory descends into it (another `RequestList`); selecting
 * a *file* instead sends `RequestStat`/`RequestFileSize` for it and prints
 * the result, then stays at the same listing — a file has no children to
 * list, so treating it like one would just get an empty/failed `Listing`
 * back. Typing ".." at the root (nothing left to pop) backs all the way out
 * to the peer picker instead of doing nothing, so switching to a different
 * device (or re-picking the same one) doesn't require restarting this
 * script — "q" is the one that actually ends the session.
 *
 * Before any of that, this script prompts you to pick *which* peer to
 * browse from a live, refreshable list — see `createFileTransferPicker` in
 * `./filetransfer-shared.ts`. That's needed (not just convenient) for some
 * real hardware: a `DeviceId` chosen so this software always has the
 * numerically higher id (see `DeviceId.initiatesConnectionTo`) means
 * *nothing* ever gets dialed out to — every peer, including a companion
 * OfflineAnalyzer process, dials **us** instead, often more than one at
 * once, with no Directory-learned list to consult beforehand. The picker
 * lists both already-accepted connections and peers merely discovered via
 * Directory (dialing the latter only once actually chosen), so you choose
 * deliberately instead of this script silently grabbing whichever
 * connection happened to resolve first.
 */
import { createInterface } from 'node:readline/promises';
import { Peer } from '../src/peer.js';
import { createFileTransferPicker } from './filetransfer-shared.js';
import { FileTransferServer, type FileTransferConnection } from '../src/services/filetransfer/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer } from './shared.js';

/** Why `browse()` stopped: "q" ends the whole session, ".." at the root backs out to the peer picker instead. */
type BrowseOutcome = 'quit' | 'backToPicker';

async function browse(connection: FileTransferConnection, label: string): Promise<BrowseOutcome> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const stack: string[] = [];
  let path = '';

  // Named so they can be removed again in `finally` — this connection may
  // be reused across several `browse()` calls (see ".." at the root
  // backing out to the picker, then the same peer being picked again), and
  // re-`on`-ing every call without ever removing the previous session's
  // listeners would print each event once per prior session.
  const onEndOfListing = ({ success }: { operationId: number; success: boolean }): void => {
    if (!success) console.log('  (EndOfListing flag = failure — not found, or the device is gone)');
  };
  const onDeviceShutdown = ({ operationId }: { operationId: number }): void => console.log(`  !! DeviceShutdown on operationId ${operationId}`);
  const onError = (error: Error): void => console.error(`  FileTransfer connection error (${label}):`, error.message);
  connection.on('endOfListing', onEndOfListing);
  connection.on('deviceShutdown', onDeviceShutdown);
  connection.on('error', onError);

  try {
    for (;;) {
      const operationId = connection.allocateOperationId();
      console.log(`\n[${label}] operationId=${operationId} — listing: ${path || '/ (root)'}`);
      const { entries, success } = await connection.requestList(operationId, path);

      if (!success) {
        console.log('  listing failed');
      } else if (entries.length === 0) {
        console.log('  (empty)');
      } else {
        entries.forEach((entry, index) => {
          console.log(`  [${index}] ${entry.isDirectory ? '<dir> ' : '<file>'} ${entry.name}`);
        });
      }

      const answer = (await rl.question('\nEnter an index to descend, ".." to go up, "q" to quit: ')).trim();
      if (answer === 'q') return 'quit';
      if (answer === '..') {
        const parent = stack.pop();
        if (parent === undefined) {
          return 'backToPicker';
        }
        path = parent;
        continue;
      }
      const index = Number(answer);
      const entry = Number.isInteger(index) ? entries[index] : undefined;
      if (!entry) {
        console.log('  invalid selection');
        continue;
      }
      const selectedPath = path ? `${path}/${entry.name}` : `/${entry.name}`;

      if (entry.isDirectory) {
        stack.push(path);
        path = selectedPath;
        continue;
      }

      // A file, not a directory — RequestList has nothing to list here;
      // show its stat info instead and stay at the same listing.
      const statOperationId = connection.allocateOperationId();
      console.log(`\n[${label}] operationId=${statOperationId} — requestStat: ${selectedPath}`);
      const stat = await connection.requestStat(statOperationId, selectedPath);
      if (!stat.exists) {
        console.log('  FileStat says this path does not exist.');
        continue;
      }
      console.log(
        `  exists — fileSize=${stat.fileSize}, permissions=0x${stat.permissions.toString(16)} ` +
          `(3 unconfirmed 13-byte blocks not shown — see docs/FILETRANSFER_FINDINGS.md's FileStat writeup)`,
      );
      const { fileSize } = await connection.requestFileSize(statOperationId, selectedPath);
      console.log(`  FileSize confirms: ${fileSize} bytes`);
      if (fileSize !== Number(stat.fileSize)) {
        console.log(`  !! FileStat and FileSize disagree (${stat.fileSize} vs ${fileSize}) — worth reporting, this wasn't seen in any capture so far.`);
      }
    }
  } finally {
    connection.off('endOfListing', onEndOfListing);
    connection.off('deviceShutdown', onDeviceShutdown);
    connection.off('error', onError);
    rl.close();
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

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
    connection.on('requestList', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestList(operationId=${operationId}, path=${path}) — auto-answering "we have nothing" (see FileTransferConnection's class doc).`),
    );
    connection.on('requestStat', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestStat(operationId=${operationId}, path=${path}) — no source role implemented, not answering.`),
    );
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

  // Loops so ".." from a device's root can back out to the picker and
  // choose a different (or the same) peer, instead of a one-shot
  // pick-then-browse-then-exit — see `browse`'s `BrowseOutcome`.
  for (;;) {
    const picked = await picker.pick();
    if (!picked) {
      console.log('\nNo peer selected. Ctrl+C to exit.');
      return;
    }

    const outcome = await browse(picked.connection, picked.label);
    if (outcome === 'backToPicker') {
      console.log('\nBack to the peer list...');
      continue;
    }

    picked.connection.close();
    console.log('\nDone browsing. Ctrl+C to exit.');
    return;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
