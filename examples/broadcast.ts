/**
 * Manual test script for Discovery + Directory + Broadcast together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — same pattern as
 * `examples/beatinfo.ts`: for each peer we dial (per `shouldDialPeer`),
 * open a Broadcast connection the moment Directory's `serviceAvailable`
 * reveals one.
 *
 *   pnpm example:broadcast
 *
 * This also runs its own BroadcastServer (registered via `peer.addServer`)
 * so peers that dial us get connected, same as beatinfo.ts.
 *
 * Broadcast is the simplest service here (see docs/PROTOCOL.md): either
 * side just pushes an `update` whenever its own database changes, no
 * request/reply. This script is purely observational — it never calls
 * `sendUpdate()` itself, since this library doesn't own any real database
 * to report changes from (same stance as StateMap not owning real deck
 * state). It just logs every `update`'s key and value, exactly as
 * confirmed on the wire — this library doesn't interpret what a given key
 * means, and neither does this script.
 */
import { Peer } from '../src/peer.js';
import { BroadcastConnection, BroadcastServer } from '../src/services/broadcast/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, describeConnection, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer, onServiceAvailableOnce } from './shared.js';

/**
 * Logs every update on a Broadcast connection — same treatment regardless
 * of whether it was dialed or accepted. Calls `describeConnection` fresh
 * rather than closing over a label computed once — see its doc comment
 * for why that matters for an accepted connection specifically.
 */
function watchBroadcast(peer: Peer, connection: BroadcastConnection): void {
  connection.on('update', ({ key, value }) => {
    console.log(`  <- [${describeConnection(peer, connection)}] ${key} = ${JSON.stringify(value)}`);
  });
  connection.on('error', (error) => {
    console.error(`  Broadcast connection error (${describeConnection(peer, connection)}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  Broadcast connection to ${describeConnection(peer, connection)} closed`);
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

  const broadcastServer = new BroadcastServer(peer.config.deviceId, peer.registry);
  broadcastServer.on('connection', (connection) => {
    console.log(`\nAccepted Broadcast connection from ${connection.remoteAddress ?? 'unknown'}`);
    connection.on('connect', () => {
      console.log(`  Peer identified itself as ${describeConnection(peer, connection)}`);
    });
    watchBroadcast(peer, connection);
  });
  broadcastServer.on('error', (error) => console.error('BroadcastServer error:', error));
  peer.addServer(broadcastServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  onServiceAvailableOnce(peer, 'Broadcast', ({ peer: discovered, port }) => {
    BroadcastConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((connection) => watchBroadcast(peer, connection))
      .catch((error: unknown) => {
        console.error(`  Broadcast connection to ${discovered.deviceName} failed:`, error);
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
