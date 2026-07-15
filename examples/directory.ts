/**
 * Manual test script for Discovery + Directory together: finds peers on
 * the network and asks each one for its service list.
 *
 *   pnpm example:directory
 *
 * The protocol gives no signal for "done announcing" — Directory
 * connections are observed to just stay open indefinitely. This script
 * picks a practical policy (wait a couple of seconds, print whatever
 * arrived, close) rather than the library guessing at one for you.
 *
 * It also announces our own presence (not just listens), and waits a
 * couple of announce cycles before opening any Directory connection —
 * there's evidence a device won't accept a Directory connection from an
 * id it hasn't heard us announce yet, which would show up as an
 * ECONNRESET independent of anything about the id itself.
 */
import { DeviceId, Discovery, loadConfig, type DiscoveryPeer } from '../src/core/index.js';
import { DirectoryConnection } from '../src/services/directory/index.js';

async function inspectPeer(peer: DiscoveryPeer, ourDeviceId: DeviceId): Promise<void> {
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

  try {
    const directory = await DirectoryConnection.connect(peer.address, peer.servicePort, ourDeviceId);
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

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(`This peer: ${config.deviceName} (${config.deviceId.toUuid()})`);

  const discovery = new Discovery({
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    softwareName: config.softwareName,
    softwareVersion: config.softwareVersion,
    servicePort: 0, // we don't run our own Directory yet
  });

  const seen = new Set<string>();
  const pending: DiscoveryPeer[] = [];
  let warmedUp = false;

  discovery.on('peer', (peer) => {
    const key = peer.deviceId.toUuid();
    if (seen.has(key)) return;
    seen.add(key);
    if (warmedUp) {
      void inspectPeer(peer, config.deviceId);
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
  for (const peer of pending) void inspectPeer(peer, config.deviceId);

  const shutdown = async (): Promise<void> => {
    console.log('\nShutting down...');
    await discovery.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
