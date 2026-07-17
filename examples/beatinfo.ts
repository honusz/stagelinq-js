/**
 * Manual test script for Discovery + Directory + BeatInfo together: finds
 * peers, asks each for its service list, and if it advertises a BeatInfo
 * service, asks it to start streaming its beat clock and prints updates
 * as they arrive.
 *
 *   pnpm example:beatinfo
 *
 * Same role-negotiation pattern as examples/directory.ts and
 * examples/statemap.ts: `DeviceId.initiatesConnectionTo` decides whether
 * we dial a peer's Directory port or leave it alone and let it dial our
 * own DirectoryServer instead, and the same DeviceId pairing governs the
 * BeatInfo connection too — if a peer's expected to dial us for
 * Directory, it's expected to dial us for BeatInfo as well, so
 * `handleAcceptedBeatInfo` watches an accepted connection exactly the same
 * way `watchPeerBeatInfo` watches one we dialed out ourselves.
 *
 * This also runs its own DirectoryServer *and* BeatInfoServer so peers
 * that dial us get real answers — both register themselves into the same
 * ServiceRegistry, so Directory ends up advertising both services to
 * anyone that asks.
 *
 * This script doesn't own any real deck state, so if a peer asks us to
 * start streaming (via BeatInfoConnection's `start` event), there's
 * nothing to send back — see `handleAcceptedBeatInfo`.
 */
import { DeviceId, Discovery, loadConfig, ServiceRegistry, type DiscoveryPeer } from '../src/core/index.js';
import { DirectoryConnection, DirectoryServer } from '../src/services/directory/index.js';
import { BeatInfoConnection, BeatInfoServer } from '../src/services/beatinfo/index.js';

/**
 * Asks for beats and logs whatever comes back — the same treatment for a
 * BeatInfoConnection regardless of whether we dialed it or accepted it,
 * same as StateMap's `watchStateMap`.
 */
function watchBeatInfo(connection: BeatInfoConnection, label: string): void {
  console.log(`  Watching ${label}'s beat clock...`);

  connection.on('beat', ({ clock, decks }) => {
    const decksSummary = decks
      .map((deck, index) => `deck${index + 1}: beat ${deck.beat.toFixed(2)}, ${deck.bpm.toFixed(2)} BPM  Samples ${deck.samplePosition.toFixed(2)}`)
      .join(' | ');
    console.log(`  <- [${label}] clock ${clock} — ${decksSummary}`);
  });
  connection.on('start', () => {
    console.log(`  Peer asked us to start streaming — we don't own any real deck state, nothing to send.`);
  });
  connection.on('error', (error) => {
    console.error(`  BeatInfo connection error (${label}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  BeatInfo connection to ${label} closed`);
  });

  connection.start();
}

function watchPeerBeatInfo(peer: DiscoveryPeer, host: string, port: number, ourDeviceId: DeviceId): void {
  BeatInfoConnection.connect(host, port, ourDeviceId, peer.deviceId)
    .then((connection) => watchBeatInfo(connection, peer.deviceName))
    .catch((error: unknown) => {
      console.error(`  BeatInfo connection to ${peer.deviceName} failed:`, error);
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

  if (peer.softwareName === 'OfflineAnalyzer' || peer.softwareName === 'JM08') {
    console.log('  Skipping known non-Directory peer.');
    return;
  }

  // Which side dials is a protocol-level decision, per DeviceId — see
  // examples/directory.ts. The same pairing decides every connection
  // between these two peers, not just Directory: if this peer is expected
  // to dial us for Directory, it's expected to dial us for BeatInfo too,
  // and both are already handled, permanently, by handleAcceptedDirectory
  // and handleAcceptedBeatInfo — there's nothing more to do here in that
  // case, and nothing to dial or wait for.
  if (!ourDeviceId.initiatesConnectionTo(peer.deviceId)) {
    console.log(
      `  (expecting ${peer.deviceName} to dial us, per DeviceId — handleAcceptedDirectory/handleAcceptedBeatInfo cover it whenever it does)`,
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
    // for BeatInfo specifically to show up rather than assuming it's
    // there the instant the connection opens.
    await new Promise<void>((resolve) => {
      if (directory.services.has('BeatInfo')) {
        resolve();
        return;
      }
      const onService = (): void => {
        if (directory.services.has('BeatInfo')) {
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

    const beatInfoService = directory.services.get('BeatInfo');

    // Deliberately *not* closing the Directory connection here — same
    // lesson learned building StateMap: real captures show a peer keeping
    // its Directory session open well past when other service connections
    // are opened and already working.

    if (!beatInfoService) {
      console.log('  No BeatInfo service advertised, skipping.');
      return;
    }

    watchPeerBeatInfo(peer, peer.address, beatInfoService.port, ourDeviceId);
  } catch (error) {
    console.error('  Directory connection failed:', error);
  }
}

function handleAcceptedDirectory(connection: DirectoryConnection): void {
  connection.on('error', (error) => {
    console.error(`  Accepted Directory connection error (${connection.remoteAddress ?? 'unknown'}):`, error.message);
  });
}

function handleAcceptedBeatInfo(connection: BeatInfoConnection): void {
  const label = connection.remoteAddress ?? 'unknown';
  console.log(`\nAccepted BeatInfo connection from ${label}`);

  connection.on('connect', (deviceId) => {
    console.log(`  Peer identified itself as ${deviceId.toUuid()}`);
  });

  // Same watching behavior as a connection we dialed ourselves — see
  // watchBeatInfo's doc comment. This peer was expected to dial us (per
  // DeviceId.initiatesConnectionTo), but we still want its beat clock.
  watchBeatInfo(connection, label);
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`This peer: ${config.deviceName} (${config.deviceId.toUuid()})`);

  // Both services share one registry, so Directory ends up advertising
  // both to anyone that asks — same as it would in a real application
  // where BeatInfo is just another service that happened to register
  // itself.
  const registry = new ServiceRegistry();
  const directoryConnections: DirectoryConnection[] = [];

  const directoryServer = new DirectoryServer(config.deviceId, registry);
  directoryServer.on('connection', handleAcceptedDirectory);
  directoryServer.on('error', (error) => console.error('DirectoryServer error:', error));
  const directoryPort = await directoryServer.listen(0);
  console.log(`Our Directory service is listening on port ${directoryPort}.`);

  const beatInfoServer = new BeatInfoServer(config.deviceId, registry);
  beatInfoServer.on('connection', handleAcceptedBeatInfo);
  beatInfoServer.on('error', (error) => console.error('BeatInfoServer error:', error));
  const beatInfoPort = await beatInfoServer.listen(0);
  console.log(`Our BeatInfo service is listening on port ${beatInfoPort}.`);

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
    await beatInfoServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
