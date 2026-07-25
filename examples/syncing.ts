/**
 * Manual test script for Discovery + Directory + Syncing together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — same pattern as
 * `examples/beatinfo.ts`: for each peer we dial (per `shouldDialPeer`),
 * open a Syncing connection the moment Directory's `serviceAvailable`
 * reveals one.
 *
 *   pnpm example:syncing
 *
 * This also runs its own SyncingServer (registered via `peer.addServer`)
 * so peers that dial us get connected, same as beatinfo.ts.
 *
 * Unlike beatinfo.ts/timesync.ts, this script is purely observational —
 * it never calls `startBurst`/`sendUpdate`/`sendHandoffAck` itself. This
 * library doesn't own any real "am I the master deck" state (same stance
 * as StateMap not owning real deck state), and fabricating a fake master
 * broadcast would be actively misleading against real hardware. So this
 * just watches: every `update`, `handoffAck`, and — most importantly for
 * testing against real gear — every `unknown` message, logged loudly with
 * its raw type and bytes so anything this library doesn't yet understand
 * (see docs/PROTOCOL.md's "Syncing" section for what's confirmed so far)
 * is easy to spot and report rather than silently missed.
 */
import { Peer } from '../src/peer.js';
import { SyncingConnection, SyncingServer } from '../src/services/syncing/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, describeConnection, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer, onServiceAvailableOnce } from './shared.js';

/**
 * Logs everything that happens on a Syncing connection — the same
 * treatment regardless of whether it was dialed or accepted. `unknown`
 * gets a distinct `!!` marker and its full raw bytes: that's the one this
 * script exists to catch. Every log line calls `describeConnection` fresh
 * rather than closing over a label computed once — see its doc comment
 * for why that matters for an accepted connection specifically.
 */
function watchSyncing(peer: Peer, connection: SyncingConnection): void {
  connection.on('update', ({ burstStart, clock, beat, bpm }) => {
    const marker = burstStart ? ' [burst start — new master]' : '';
    console.log(`  <- [${describeConnection(peer, connection)}] update${marker} clock=${clock} beat=${beat.toFixed(3)} bpm=${bpm.toFixed(2)}`);
  });
  connection.on('handoffAck', () => {
    console.log(`  <- [${describeConnection(peer, connection)}] handoffAck`);
  });
  connection.on('unknown', ({ type, body }) => {
    console.log(
      `  !! [${describeConnection(peer, connection)}] UNKNOWN message — type=${type} body=${body.toString('hex')} (${body.length} bytes). ` +
        'Not a decode failure, just a shape this library doesn\'t understand yet — see docs/PROTOCOL.md ("Syncing").',
    );
  });
  connection.on('error', (error) => {
    console.error(`  Syncing connection error (${describeConnection(peer, connection)}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  Syncing connection to ${describeConnection(peer, connection)} closed`);
  });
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

  const syncingServer = new SyncingServer(peer.config.deviceId, peer.registry);
  syncingServer.on('connection', (connection) => {
    console.log(`\nAccepted Syncing connection from ${connection.remoteAddress ?? 'unknown'}`);
    connection.on('connect', () => {
      console.log(`  Peer identified itself as ${describeConnection(peer, connection)}`);
    });
    watchSyncing(peer, connection);
  });
  syncingServer.on('error', (error) => console.error('SyncingServer error:', error));
  peer.addServer(syncingServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  onServiceAvailableOnce(peer, 'Syncing', ({ peer: discovered, port }) => {
    SyncingConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((connection) => watchSyncing(peer, connection))
      .catch((error: unknown) => {
        console.error(`  Syncing connection to ${discovered.deviceName} failed:`, error);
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
