/**
 * Manual test script for Discovery + Directory + BeatInfo together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — same pattern as
 * `examples/statemap.ts`: for each peer we dial (per `shouldDialPeer`),
 * ask it to start streaming its beat clock the moment Directory's
 * `serviceAvailable` reveals a BeatInfo service.
 *
 *   pnpm example:beatinfo
 *
 * This also runs its own BeatInfoServer (registered via `peer.addServer`)
 * so peers that dial us get real answers — it shares `peer.registry` with
 * Directory automatically, so Directory ends up advertising both services
 * to anyone that asks.
 *
 * This script doesn't own any real deck state, so if a peer asks us to
 * start streaming (via BeatInfoConnection's `start` event), there's
 * nothing to send back — see `watchBeatInfo`.
 */
import { Peer } from '../src/peer.js';
import { BeatInfoConnection, BeatInfoServer } from '../src/services/beatinfo/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, describeConnection, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer, onServiceAvailableOnce } from './shared.js';

/**
 * Asks for beats and logs whatever comes back — the same treatment for a
 * BeatInfoConnection regardless of whether we dialed it or accepted it,
 * same as StateMap's `watchStateMap`. Every log line calls
 * `describeConnection` fresh rather than closing over a label computed
 * once — see its doc comment for why that matters for an accepted
 * connection specifically.
 */
function watchBeatInfo(peer: Peer, connection: BeatInfoConnection): void {
  console.log(`  Watching ${describeConnection(peer, connection)}'s beat clock...`);

  connection.on('beat', ({ clock, decks }) => {
    const decksSummary = decks
      .map((deck, index) => `deck${index + 1}: beat ${deck.beat.toFixed(2)}, ${deck.bpm.toFixed(2)} BPM  Samples ${deck.samplePosition.toFixed(2)}`)
      .join(' | ');
    console.log(`  <- [${describeConnection(peer, connection)}] clock ${clock} — ${decksSummary}`);
  });
  connection.on('start', () => {
    console.log(`  Peer asked us to start streaming — we don't own any real deck state, nothing to send.`);
  });
  connection.on('error', (error) => {
    console.error(`  BeatInfo connection error (${describeConnection(peer, connection)}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  BeatInfo connection to ${describeConnection(peer, connection)} closed`);
  });

  connection.start();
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

  const beatInfoServer = new BeatInfoServer(peer.config.deviceId, peer.registry);
  beatInfoServer.on('connection', (connection) => {
    console.log(`\nAccepted BeatInfo connection from ${connection.remoteAddress ?? 'unknown'}`);
    connection.on('connect', () => {
      console.log(`  Peer identified itself as ${describeConnection(peer, connection)}`);
    });
    // Same watching behavior as a connection we dialed ourselves — this
    // peer was expected to dial us (per shouldDialPeer), but we still
    // want its beat clock.
    watchBeatInfo(peer, connection);
  });
  beatInfoServer.on('error', (error) => console.error('BeatInfoServer error:', error));
  peer.addServer(beatInfoServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  onServiceAvailableOnce(peer, 'BeatInfo', ({ peer: discovered, port }) => {
    BeatInfoConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((connection) => watchBeatInfo(peer, connection))
      .catch((error: unknown) => {
        console.error(`  BeatInfo connection to ${discovered.deviceName} failed:`, error);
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
