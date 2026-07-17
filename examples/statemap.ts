/**
 * Manual test script for Discovery + Directory + StateMap together: finds
 * peers, asks each for its service list, and if it advertises a StateMap
 * service, subscribes to a handful of interesting deck/track states and
 * prints updates as they arrive.
 *
 *   pnpm example:statemap
 *
 * Like examples/directory.ts, `DeviceId.initiatesConnectionTo` decides
 * whether we dial a peer's Directory port or leave it alone and let it
 * dial our own DirectoryServer instead — the passive case has nothing to
 * wait for, since accepting is already handled permanently by
 * `directoryServer`'s own `connection` listener. The same DeviceId pairing
 * governs *every* connection between these two peers, not just Directory:
 * if a peer's expected to dial us for Directory, it's expected to dial us
 * for StateMap too, so `handleAcceptedStateMap` watches an accepted
 * StateMap connection exactly the same way `watchPeerStateMap` watches one
 * we dialed out ourselves (see `watchStateMap`) — which side opened the
 * TCP connection doesn't change what we do with it.
 *
 * This also runs its own DirectoryServer *and* StateMapServer so peers
 * that dial us get real answers — both register themselves into the same
 * ServiceRegistry, so Directory ends up advertising both services to
 * anyone that asks, exactly as it would if StateMap had been started by
 * some other part of a real application.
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
import { DeviceId, Discovery, loadConfig, ServiceRegistry, type DiscoveryPeer } from '../src/core/index.js';
import { DirectoryConnection, DirectoryServer } from '../src/services/directory/index.js';
import { StateMapConnection, StateMapServer, parseStateValue } from '../src/services/statemap/index.js';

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
 * treatment for a StateMapConnection regardless of whether we dialed it
 * (see `watchPeerStateMap`) or accepted it (see `handleAcceptedStateMap`).
 * Which side opened the TCP connection is transport only; watching a
 * peer's state, and rejecting requests for state we don't have, works
 * identically either way.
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

function watchPeerStateMap(peer: DiscoveryPeer, host: string, port: number, ourDeviceId: DeviceId): void {
  StateMapConnection.connect(host, port, ourDeviceId, peer.deviceId)
    .then((stateMap) => watchStateMap(stateMap, peer.deviceName))
    .catch((error: unknown) => {
      console.error(`  StateMap connection to ${peer.deviceName} failed:`, error);
    });
}

async function inspectPeer(
  peer: DiscoveryPeer,
  ourDeviceId: DeviceId,
  registry: ServiceRegistry,
  directoryConnections: DirectoryConnection[],
): Promise<void> {
  console.log(
    `\nFound ${peer.deviceName} (${peer.deviceId.toUuid()}) @ ${peer.address}:${peer.servicePort} — ` +
      `${peer.softwareName} ${peer.softwareVersion}`,
  );

  if (peer.servicePort === 0) {
    console.log('  No service port advertised, skipping.');
    return;
  }

  // if (peer.softwareName === 'OfflineAnalyzer' || peer.softwareName === 'JM08') {
  if (peer.softwareName === 'OfflineAnalyzer' ) {
    console.log('  Skipping known non-Directory peer.');
    return;
  }

  // Which side dials is a protocol-level decision, per DeviceId — see
  // examples/directory.ts. The same pairing decides every connection
  // between these two peers, not just Directory: if this peer is expected
  // to dial us for Directory, it's expected to dial us for StateMap too,
  // and both are already handled, permanently, by handleAcceptedDirectory
  // and handleAcceptedStateMap — whenever that happens, there's nothing
  // more to do here, and nothing to dial or wait for.
  if (!ourDeviceId.initiatesConnectionTo(peer.deviceId)) {
    console.log(
      `  (expecting ${peer.deviceName} to dial us, per DeviceId — handleAcceptedDirectory/handleAcceptedStateMap cover it whenever it does)`,
    );
    return;
  }

  try {
    const directory = await DirectoryConnection.connect(peer.address, peer.servicePort, ourDeviceId, registry);
    directoryConnections.push(directory);

    directory.on('error', (error) => {
      console.error(`  Directory connection error (${peer.deviceName}):`, error.message);
    });

    // The peer's full service list normally arrives within one exchange,
    // but announcements trickle in as individual events — wait a moment
    // for StateMap specifically to show up rather than assuming it's
    // there the instant the connection opens.
    await new Promise<void>((resolve) => {
      if (directory.services.has('StateMap')) {
        resolve();
        return;
      }
      const onService = (): void => {
        if (directory.services.has('StateMap')) {
          directory.off('service', onService);
          resolve();
        }
      };
      directory.on('service', onService);
      setTimeout(() => {
        directory.off('service', onService);
        resolve();
      }, 2000);
    });

    const stateMapService = directory.services.get('StateMap');

    // Deliberately *not* closing the Directory connection here: real
    // captures show a peer keeping its Directory session open (exchanging
    // TimeAlive keepalives) well past when its StateMap connection is
    // opened and already answering — closing Directory right after reading
    // the service list looks like it may be why the player was never
    // servicing our StateMap requests. It's kept alive for the lifetime of
    // this peer instead, and torn down (via `directoryConnections`) only
    // on shutdown.

    if (!stateMapService) {
      console.log('  No StateMap service advertised, skipping.');
      return;
    }

    watchPeerStateMap(peer, peer.address, stateMapService.port, ourDeviceId);
  } catch (error) {
    console.error('  Directory connection failed:', error);
  }
}

function handleAcceptedDirectory(connection: DirectoryConnection): void {
  connection.on('error', (error) => {
    console.error(`  Accepted Directory connection error (${connection.remoteAddress ?? 'unknown'}):`, error.message);
  });
}

function handleAcceptedStateMap(connection: StateMapConnection): void {
  const label = connection.remoteAddress ?? 'unknown';
  console.log(`\nAccepted StateMap connection from ${label}`);

  connection.on('connect', (deviceId) => {
    console.log(`  Peer identified itself as ${deviceId.toUuid()}`);
  });

  // Same watching behavior as a connection we dialed ourselves — see
  // watchStateMap's doc comment. This peer was expected to dial us (per
  // DeviceId.initiatesConnectionTo), but we still want its state.
  watchStateMap(connection, label);
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`This peer: ${config.deviceName} (${config.deviceId.toUuid()})`);

  // Both services share one registry, so Directory ends up advertising
  // both to anyone that asks — same as it would in a real application
  // where StateMap is just another service that happened to register
  // itself.
  const registry = new ServiceRegistry();
  const directoryConnections: DirectoryConnection[] = [];

  const directoryServer = new DirectoryServer(config.deviceId, registry);
  directoryServer.on('connection', handleAcceptedDirectory);
  directoryServer.on('error', (error) => console.error('DirectoryServer error:', error));
  const directoryPort = await directoryServer.listen(0);
  console.log(`Our Directory service is listening on port ${directoryPort}.`);

  const stateMapServer = new StateMapServer(config.deviceId, registry);
  stateMapServer.on('connection', handleAcceptedStateMap);
  stateMapServer.on('error', (error) => console.error('StateMapServer error:', error));
  const stateMapPort = await stateMapServer.listen(0);
  console.log(`Our StateMap service is listening on port ${stateMapPort}.`);

  // Only now, with both services actually listening (and therefore
  // registered), do we let Discovery tell the network about us.
  const discovery = new Discovery({
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    softwareName: config.softwareName,
    softwareVersion: config.softwareVersion,
    servicePort: directoryPort,
  });

  const seen = new Set<string>();
  const pending: DiscoveryPeer[] = [];
  let warmedUp = false;

  discovery.on('peer', (peer) => {
    const key = peer.deviceId.toUuid();

    if (peer.connectionType === 'DISCOVERER_EXIT_') {
      console.log(`\n${peer.deviceName} (${key}) left the network, forgetting its services.`);
      registry.unregisterDevice(peer.deviceId);
      seen.delete(key);
      return;
    }

    if (seen.has(key)) return;
    seen.add(key);
    if (warmedUp) {
      void inspectPeer(peer, config.deviceId, registry, directoryConnections);
    } else {
      pending.push(peer);
    }
  });
  discovery.on('error', (error) => console.error('Discovery error:', error));

  await discovery.listen();
  await discovery.announce();
  console.log('Announcing our presence and listening for StageLinq peers... (Ctrl+C to stop)');

  const warmupMs = 2000;
  console.log(`Waiting ${warmupMs}ms for peers to hear our announcement before connecting to any of them...\n`);
  await new Promise((resolve) => setTimeout(resolve, warmupMs));
  warmedUp = true;
  for (const peer of pending) void inspectPeer(peer, config.deviceId, registry, directoryConnections);

  const shutdown = async (): Promise<void> => {
    console.log('\nShutting down...');
    for (const directory of directoryConnections) directory.close();
    await discovery.close();
    await directoryServer.close();
    await stateMapServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
