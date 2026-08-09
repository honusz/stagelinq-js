/**
 * Manual test script for Discovery + Directory + StateMap together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — finds peers, and
 * for each one it dials (per `shouldDialPeer`), subscribes to a handful of
 * interesting deck/track states the moment Directory reveals a StateMap
 * service, via `serviceAvailable`. No fixed-name polling with a timeout:
 * `serviceAvailable` just fires whenever that particular announcement
 * arrives, whether that's immediately or later. Subscribes with
 * `MINIMUM_UPDATE_INTERVAL_MS` so something like a pitch fader being moved
 * continuously doesn't flood the console — see `encodeStateMapRequest`'s
 * doc comment for the real-hardware evidence behind that throttle.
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
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { closeIgnoredAcceptedConnections, describeConnection, logFoundPeer, logIgnoredSoftware, makeShouldDialPeer, onServiceAvailableOnce } from './shared.js';

// A representative slice of Player_States.txt: enough to get a hit
// regardless of which deck(s) a given peer has loaded, without
// subscribing to every path we know about. Swap in whichever paths you
// actually care about — `docs/KNOWN_STATES.md` has a longer, copy-pasteable
// list of paths seen on real hardware.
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

// Confirmed against real hardware (see `encodeStateMapRequest`'s doc
// comment and `docs/PROTOCOL.md`'s "StateMap: minimum update interval"):
// a peer rate-limits how often it pushes updates for a subscribed state to
// roughly once per this many milliseconds. Without it, something like a
// pitch fader being moved continuously floods far more updates than this
// example's console output can usefully keep up with.
// 
// This can be omitted entirely (or set to 0) to get every update.
const MINIMUM_UPDATE_INTERVAL_MS = 1000;

/**
 * Subscribes to INTERESTING_STATES and logs whatever comes back — the same
 * treatment for a StateMapConnection regardless of whether we dialed it or
 * accepted it. Which side opened the TCP connection is transport only;
 * watching a peer's state, and rejecting requests for state we don't have,
 * works identically either way. Every log line calls `describeConnection`
 * fresh rather than closing over a label computed once — see its doc
 * comment for why that matters for an accepted connection specifically.
 */
function watchStateMap(peer: Peer, stateMap: StateMapConnection): void {
  console.log(
    `  Watching ${describeConnection(peer, stateMap)}'s StateMap, subscribing to ${INTERESTING_STATES.length} states ` +
      `(min ${MINIMUM_UPDATE_INTERVAL_MS}ms between updates)...`,
  );

  stateMap.on('response', ({ name, json }) => {
    console.log(`  <- [${describeConnection(peer, stateMap)}] ${name} = ${formatValue(json)}`);
  });
  stateMap.on('request', (name) => {
    console.log(`  Peer requested ${name} — we don't own any real state, rejecting.`);
    stateMap.reject(name);
  });
  stateMap.on('error', (error) => {
    console.error(`  StateMap connection error (${describeConnection(peer, stateMap)}):`, error.message);
  });
  stateMap.on('close', () => {
    console.log(`  StateMap connection to ${describeConnection(peer, stateMap)} closed`);
  });

  stateMap.requestAll(INTERESTING_STATES, MINIMUM_UPDATE_INTERVAL_MS);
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

  const stateMapServer = new StateMapServer(peer.config.deviceId, peer.registry);
  stateMapServer.on('connection', (connection) => {
    console.log(`\nAccepted StateMap connection from ${connection.remoteAddress ?? 'unknown'}`);
    connection.on('connect', () => {
      console.log(`  Peer identified itself as ${describeConnection(peer, connection)}`);
    });
    // Same watching behavior as a connection we dialed ourselves — this
    // peer was expected to dial us (per shouldDialPeer), but we still
    // want its state.
    watchStateMap(peer, connection);
  });
  stateMapServer.on('error', (error) => console.error('StateMapServer error:', error));
  peer.addServer(stateMapServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  onServiceAvailableOnce(peer, 'StateMap', ({ peer: discovered, port }) => {
    StateMapConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((stateMap) => watchStateMap(peer, stateMap))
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
