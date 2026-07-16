/**
 * Manual test script for Discovery + Directory together, exercising both
 * roles: for each peer it discovers, `connectToPeer` decides — per
 * `DeviceId.initiatesConnectionTo`, not this script — whether we dial out
 * to ask for its service list, or wait for it to dial our own
 * DirectoryServer instead. Which way the TCP connection actually went is
 * meant to be transparent from here on: either way you get back a live
 * DirectoryConnection.
 *
 * (Its counterpart on the passive side: a peer with a numerically higher
 * DeviceId than ours, e.g. the X1800 mixer or software using a near-zero
 * id, dials *us* — this script's own DirectoryServer is what answers
 * that.)
 *
 *   pnpm example:directory
 *
 * Startup order matters: we don't advertise our real Directory port to
 * Discovery until that server is actually listening (and has therefore
 * already registered itself in the ServiceRegistry) — a peer that dials
 * us the instant it hears our announcement should never see an empty or
 * partial service list. The same rule will apply to every future service:
 * start it (which means "listening for connections"), let it register
 * itself, only then let Discovery advertise it.
 *
 * The protocol gives no signal for "done announcing" — Directory
 * connections are observed to just stay open indefinitely. For the
 * outbound (dial) side, this script picks a practical policy (wait a
 * couple of seconds, print whatever arrived, close) rather than the
 * library guessing at one for you. Inbound (accepted) connections are
 * just left open and logged as events arrive, same as a real peer would.
 *
 * It also waits a couple of announce cycles before opening any outbound
 * Directory connection — there's evidence a device won't accept a
 * Directory connection from an id it hasn't heard us announce yet, which
 * would show up as an ECONNRESET independent of anything about the id
 * itself.
 */
import { DeviceId, Discovery, connectToPeer, waitForConnectionFrom, loadConfig, ServiceRegistry, type DiscoveryPeer } from '../src/core/index.js';
import { DirectoryConnection, DirectoryServer } from '../src/services/directory/index.js';

async function inspectPeer(
  peer: DiscoveryPeer,
  ourDeviceId: DeviceId,
  registry: ServiceRegistry,
  directoryServer: DirectoryServer,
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

  // Which side dials is a protocol-level decision, per DeviceId — not
  // something this script should second-guess. `connectToPeer` makes that
  // call; we only need to know it here to decide which *local* policy
  // applies afterward (see below).
  const weInitiate = ourDeviceId.initiatesConnectionTo(peer.deviceId);

  try {
    const directory = await connectToPeer(
      peer.deviceId,
      ourDeviceId,
      () => DirectoryConnection.connect(peer.address, peer.servicePort, ourDeviceId, registry),
      () => waitForConnectionFrom<DirectoryConnection>(directoryServer, peer.address),
    );

    if (!weInitiate) {
      // This peer dialed us — `handleAcceptedConnection` already logged
      // it and attached listeners the moment `directoryServer` accepted
      // the socket, and per the same lesson learned building StateMap, an
      // inbound connection should stay open like any other accepted one,
      // not get the short probe-and-close treatment below.
      console.log(`  (${peer.deviceName} dialed us, as expected for this DeviceId pairing — leaving it open)`);
      return;
    }

    directory.on('service', (service) => {
      console.log(`  - ${service.serviceName} @ port ${service.port}`);
    });
    directory.on('error', (error) => {
      console.error(`  Directory connection error (${peer.deviceName} - ${peer.softwareName}):`, error.message);
    });

    directory.on('request', (deviceId) => {
      console.log(`  Peer requested our service list (deviceId: ${deviceId.toUuid()})`);
    });
    directory.on('timeAlive', (ping) => {
      console.log(`  TimeAlive ping from ${ping.subjectId.toUuid()} (value ${ping.value.toString('hex')}), replied`);
    });

    await new Promise((resolve) => setTimeout(resolve, 2000));
    console.log(`  (${directory.services.size} service(s) total, closing)`);
    directory.close();
  } catch (error) {
    console.error('  Directory connection failed:', error);
  }
}

function handleAcceptedConnection(connection: DirectoryConnection): void {
  console.log(`\nAccepted Directory connection from ${connection.remoteAddress ?? 'unknown'}`);

  connection.on('service', (service) => {
    console.log(`  <- ${service.serviceName} @ port ${service.port} (from ${service.deviceId.toUuid()})`);
  });
  connection.on('request', (deviceId) => {
    console.log(`  Peer requested our service list (deviceId: ${deviceId.toUuid()})`);
  });
  // connection.on('timeAlive', (ping) => {
    // console.log(`  TimeAlive ping from ${ping.subjectId.toUuid()} (value ${ping.value.toString('hex')}), replied`);
  // });
  connection.on('error', (error) => {
    console.error(`  Accepted Directory connection error (${connection.remoteAddress ?? 'unknown'}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  Accepted Directory connection from ${connection.remoteAddress ?? 'unknown'} closed`);
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`This peer: ${config.deviceName} (${config.deviceId.toUuid()})`);

  // Registering with the services we actually offer, then starting the
  // server, is what "starting a service" means: it opens a listener for
  // incoming connections and (as of that point) shows up in our own
  // service list. Directory registers itself the same way any future
  // service (StateMap, FileTransfer, BeatInfo, ...) will.
  const registry = new ServiceRegistry();
  const directoryServer = new DirectoryServer(config.deviceId, registry);
  directoryServer.on('connection', handleAcceptedConnection);
  directoryServer.on('error', (error) => console.error('DirectoryServer error:', error));

  const directoryPort = await directoryServer.listen(0);
  console.log(`Our Directory service is listening on port ${directoryPort}.`);

  // Only now — once the service we're about to advertise is actually
  // ready to answer — do we let Discovery tell the network about it. A
  // peer that dials us the moment it hears this announcement should never
  // see an empty or partial service list.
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
      // A graceful exit is the clearest signal we get that a peer's
      // announced ports are no longer valid — forget them so a stale
      // Directory session's ports don't hang around after it's gone.
      // (Not every device sends this on its way out, which is exactly why
      // DirectoryConnection also clears a peer's entries on its own, the
      // moment a *new* session tells us their current list — see its
      // `resetRemoteRegistryOnce`.)
      console.log(`\n${peer.deviceName} (${key}) left the network, forgetting its services.`);
      registry.unregisterDevice(peer.deviceId);
      seen.delete(key);
      return;
    }

    if (seen.has(key)) return;
    seen.add(key);
    if (warmedUp) {
      void inspectPeer(peer, config.deviceId, registry, directoryServer);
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
  for (const peer of pending) void inspectPeer(peer, config.deviceId, registry, directoryServer);

  const shutdown = async (): Promise<void> => {
    console.log('\nShutting down...');
    await discovery.close();
    await directoryServer.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
