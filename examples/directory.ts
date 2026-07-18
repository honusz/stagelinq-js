/**
 * Manual test script for Discovery + Directory together, exercising both
 * roles: for each peer it discovers, `DeviceId.initiatesConnectionTo`
 * decides whether we dial out to ask for its service list, or leave it
 * alone and let it dial our own DirectoryServer instead.
 *
 * The passive case genuinely has nothing to wait for here: accepting a
 * connection is handled permanently by `directoryServer`'s own
 * `connection` listener (`handleAcceptedConnection`, wired up once in
 * `main()`), whenever it happens — before, during, or after this function
 * runs. `inspectPeer` doesn't use that connection for anything afterward,
 * so there's no reason to dial, and no reason to block waiting for one
 * either; it just logs the expectation and returns.
 *
 * That passive case also means we will never learn *that* peer's own
 * service list, by design, not as a bug: confirmed against real
 * SC6000-to-SC6000 traffic, a real dialer only ever sends a bare
 * self-intro and never follows up with its own services, however long
 * the accepted connection is kept open (see `DirectoryConnection`'s class
 * doc for the full explanation). The only way to learn a specific peer's
 * services is to be the one who dials them — which is exactly why this
 * script still dials out to every peer `ourDeviceId.initiatesConnectionTo`
 * says we're allowed to, but has no equivalent path for peers on the
 * other side of that check.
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
import { DeviceId, Discovery, loadConfig, ServiceRegistry, type DiscoveryPeer } from '../src/core/index.js';
import { DirectoryConnection, DirectoryServer } from '../src/services/directory/index.js';

async function inspectPeer(peer: DiscoveryPeer, ourDeviceId: DeviceId, registry: ServiceRegistry): Promise<void> {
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

  // Which side dials is a protocol-level decision, per DeviceId, not
  // something this script should second-guess. If the peer is expected to
  // dial us instead, there's nothing to do here at all: accepting it is
  // already handled, permanently, by directoryServer's own `connection`
  // listener (`handleAcceptedConnection`, wired up once in `main()`) —
  // whenever that happens, before or after this check runs. We don't use
  // the resulting connection for anything in that case, so there's
  // nothing to dial and nothing to wait for either — and, per
  // DirectoryConnection's class doc, no amount of waiting would surface
  // this peer's services anyway, since a real dialer never sends its own
  // list. If we want to know what this peer offers, dialing it ourselves
  // (ignoring the convention) is the only way; this script doesn't do
  // that today.
  if (!ourDeviceId.initiatesConnectionTo(peer.deviceId)) {
    console.log(`  (expecting ${peer.deviceName} to dial us, per DeviceId — we won't learn its services this way, see DirectoryConnection's class doc)`);
    return;
  }

  try {
    const directory = await DirectoryConnection.connect(peer.address, peer.servicePort, ourDeviceId, registry);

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

function handleAcceptedConnection(connection: DirectoryConnection, peersByDeviceId: ReadonlyMap<string, DiscoveryPeer>): void {
  console.log(`\nAccepted Directory connection from ${connection.remoteAddress ?? 'unknown'}`);

  // Unlike inspectPeer's dial side, we don't know *who* this is until their
  // first message reveals a deviceId — Discovery and this accepted TCP
  // connection are two independent things that only get correlated here,
  // by deviceId, after the fact. Without this, every service line below
  // would print with only a raw deviceId, never the friendly name/software
  // the dial side gets for free.
  let identified = false;
  const identify = (deviceId: DeviceId): void => {
    if (identified) return;
    identified = true;
    const peer = peersByDeviceId.get(deviceId.toUuid());
    console.log(
      peer
        ? `  Identified as ${peer.deviceName} (${deviceId.toUuid()}) — ${peer.softwareName} ${peer.softwareVersion}`
        : `  Identified as ${deviceId.toUuid()} (not seen via Discovery yet)`,
    );
  };

  connection.on('service', (service) => {
    identify(service.deviceId);
    console.log(`  <- ${service.serviceName} @ port ${service.port} (from ${service.deviceId.toUuid()})`);
  });
  connection.on('request', (deviceId) => {
    identify(deviceId);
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
  const peersByDeviceId = new Map<string, DiscoveryPeer>();
  const directoryServer = new DirectoryServer(config.deviceId, registry);
  directoryServer.on('connection', (connection) => handleAcceptedConnection(connection, peersByDeviceId));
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
      peersByDeviceId.delete(key);
      return;
    }

    // Kept independently of `seen`/`pending` below (which only fire once
    // per peer, to drive dialing) — this map just needs to always reflect
    // whoever's currently on the network, so handleAcceptedConnection can
    // look a peer up by deviceId no matter when their connection arrives.
    peersByDeviceId.set(key, peer);

    if (seen.has(key)) return;
    seen.add(key);
    if (warmedUp) {
      void inspectPeer(peer, config.deviceId, registry);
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
  for (const peer of pending) void inspectPeer(peer, config.deviceId, registry);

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
