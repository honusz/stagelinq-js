/**
 * Manual test script for Discovery + Directory + StateMap together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — finds peers, and
 * for each one it dials (per `shouldDialPeer`), subscribes to a handful of
 * interesting deck/track states the moment Directory reveals a StateMap
 * service, via `serviceAvailable`. No fixed-name polling with a timeout:
 * `serviceAvailable` just fires whenever that particular announcement
 * arrives, whether that's immediately or later.
 *
 *   pnpm example:statemap
 *
 * This also runs its own StateMapServer (registered via `peer.addServer`)
 * so peers that dial us get real answers — it shares `peer.registry` with
 * Directory automatically, so Directory ends up advertising both services
 * to anyone that asks, exactly as it would in a real application where
 * StateMap is just another service that happened to register itself.
 *
 * This script doesn't own any real deck state, though, so if a peer asks
 * us for one of these paths, we just reject it — there's nothing to
 * answer with.
 *
 * Unlike the Directory-only example, StateMap connections are *not* closed
 * after a short wait: subscribing is meaningless if you immediately hang
 * up, since the whole point is watching values change over time. They
 * stay open until this script is stopped.
 */
import { Peer } from '../src/peer.js';
import { StateMapConnection, StateMapServer, parseStateValue } from '../src/services/statemap/index.js';
import { describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

// A representative slice of Player_States.txt: enough to get a hit
// regardless of which deck(s) a given peer has loaded, without
// subscribing to every path we know about.
const INTERESTING_STATES = [
  '/Mixer/ChannelAssignment1',
  '/Mixer/ChannelAssignment2',
  '/Mixer/CH1faderPosition',
  '/Mixer/CH2faderPosition',
  '/Mixer/NumberOfChannels',
  '/Client/Preferences/Player',
  '/Client/Preferences/PlayerJogColorA',
  '/Client/Preferences/PlayerJogColorB',
  '/Client/Librarian/DevicesController/CurrentDevice',
  '/Client/Librarian/DevicesController/CurrentDeviceNetworkPath',
  '/Client/Librarian/DevicesController/HasSDCardConnected',
  '/Client/Librarian/DevicesController/HasUsbDeviceConnected',
  '/Engine/Master/MasterTempo',
  '/Engine/Sync/Network/MasterStatus',
  '/Engine/Sync/Network/SyncType',
  '/Engine/DeckCount',
  '/Engine/Master/MasterTempo',
  '/GUI/Decks/Deck/ActiveDeck',
  ...[1, 2].flatMap((deck) => [
    `/Engine/Deck${deck}/Play`,
    `/Engine/Deck${deck}/PlayState`,
    `/Engine/Deck${deck}/CurrentBPM`,
    `/Engine/Deck${deck}/DeckIsMaster`,
    `/Engine/Deck${deck}/ExternalMixerVolume`,
    `/Engine/Deck${deck}/Track/SongName`,
    `/Engine/Deck${deck}/Track/ArtistName`,
    `/Engine/Deck${deck}/Track/TrackLength`,
  ]),
];

function formatValue(json: string | null): string {
  if (json === null) return '(rejected — peer doesn\'t have this state)';
  const parsed = parseStateValue(json);
  switch (parsed.kind) {
    case 'boolean':
    case 'string':
    case 'number':
    case 'color':
      return `${parsed.value} (${parsed.kind}, type ${parsed.type})`;
    case 'unknown':
      return `${json} (unrecognized shape, type ${parsed.type})`;
  }
}

/**
 * Subscribes to INTERESTING_STATES and logs whatever comes back — the same
 * treatment for a StateMapConnection regardless of whether we dialed it or
 * accepted it. Which side opened the TCP connection is transport only;
 * watching a peer's state, and rejecting requests for state we don't have,
 * works identically either way.
 */
function watchStateMap(stateMap: StateMapConnection, label: string): void {
  console.log(`  Watching ${label}'s StateMap, subscribing to ${INTERESTING_STATES.length} states...`);

  stateMap.on('response', ({ name, json }) => {
    console.log(`  <- [${stateMap.remoteDeviceId}] ${name} = ${formatValue(json)}`);
  });
  stateMap.on('request', (name) => {
    console.log(`  Peer requested ${name} — we don't own any real state, rejecting.`);
    stateMap.reject(name);
  });
  stateMap.on('error', (error) => {
    console.error(`  StateMap connection error (${label}):`, error.message);
  });
  stateMap.on('close', () => {
    console.log(`  StateMap connection to ${label} closed`);
  });

  stateMap.requestAll(INTERESTING_STATES);
}

async function main(): Promise<void> {
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);

  const stateMapServer = new StateMapServer(peer.config.deviceId, peer.registry);
  stateMapServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted StateMap connection from ${label}`);
    connection.on('connect', (deviceId) => {
      console.log(`  Peer identified itself as ${describePeer(peer, deviceId)}`);
    });
    // Same watching behavior as a connection we dialed ourselves — this
    // peer was expected to dial us (per shouldDialPeer), but we still
    // want its state.
    watchStateMap(connection, label);
  });
  stateMapServer.on('error', (error) => console.error('StateMapServer error:', error));
  peer.addServer(stateMapServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  peer.on('serviceAvailable', ({ peer: discovered, serviceName, port }) => {
    if (serviceName !== 'StateMap') return;
    StateMapConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((stateMap) => watchStateMap(stateMap, discovered.deviceName))
      .catch((error: unknown) => {
        console.error(`  StateMap connection to ${discovered.deviceName} failed:`, error);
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
