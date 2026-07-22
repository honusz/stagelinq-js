/**
 * Manual test script: an interactive directory browser against the first
 * discovered peer's FileTransfer service, using the `Peer` orchestration
 * layer (see `src/peer.ts`) — same connection pattern as every other
 * example, but this one drives a terminal prompt instead of just watching.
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
 * back.
 *
 * Only the first FileTransfer peer found gets an interactive session
 * (a terminal can only usefully drive one prompt at a time); any others
 * found later are just logged.
 */
import { createInterface } from 'node:readline/promises';
import { Peer } from '../src/peer.js';
import { FileTransferConnection, FileTransferServer } from '../src/services/filetransfer/index.js';
import { dedupedServiceAvailable, describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

async function browse(connection: FileTransferConnection, label: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const stack: string[] = [];
  let path = '';

  connection.on('endOfListing', ({ success }) => {
    if (!success) console.log('  (EndOfListing flag = failure — not found, or the device is gone)');
  });
  connection.on('deviceShutdown', ({ operationId }) => console.log(`  !! DeviceShutdown on operationId ${operationId}`));
  connection.on('error', (error) => console.error(`  FileTransfer connection error (${label}):`, error.message));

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
      if (answer === 'q') break;
      if (answer === '..') {
        const parent = stack.pop();
        if (parent === undefined) {
          console.log('  already at the root');
        } else {
          path = parent;
        }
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
    rl.close();
  }
}

async function main(): Promise<void> {
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);

  const fileTransferServer = new FileTransferServer(peer.config.deviceId, peer.registry);
  fileTransferServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted FileTransfer connection from ${label}`);
    connection.on('connect', (deviceId) => console.log(`  Peer identified itself as ${describePeer(peer, deviceId)}`));
    connection.on('requestList', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestList(operationId=${operationId}, path=${path}) — auto-answering "we have nothing" (see FileTransferConnection's class doc).`),
    );
    connection.on('requestStat', ({ operationId, path }) =>
      console.log(`  <- [${label}] RequestStat(operationId=${operationId}, path=${path}) — no source role implemented, not answering.`),
    );
  });
  fileTransferServer.on('error', (error) => console.error('FileTransferServer error:', error));
  peer.addServer(fileTransferServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  let started = false;
  dedupedServiceAvailable(peer, 'FileTransfer', ({ peer: discovered, port }) => {
    if (started) {
      console.log(`\n(${discovered.deviceName} also has FileTransfer — already browsing another peer, ignoring this one)`);
      return;
    }
    started = true;

    FileTransferConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then(async (connection) => {
        await browse(connection, discovered.deviceName);
        connection.close();
        console.log('\nDone browsing. Ctrl+C to exit.');
      })
      .catch((error: unknown) => {
        console.error(`  FileTransfer connection to ${discovered.deviceName} failed:`, error);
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
  console.log('Announcing our presence and waiting for a StageLinq peer with FileTransfer... (Ctrl+C to stop)');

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
