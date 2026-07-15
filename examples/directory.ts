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
 */
import {
  DeviceId,
  DirectoryConnection,
  Discovery,
  loadConfig,
  type DiscoveryPeer,
} from '../src/core/index.js';

async function inspectPeer(peer: DiscoveryPeer, ourDeviceId: DeviceId): Promise<void> {
  console.log(
    `\nFound ${peer.deviceName} (${peer.deviceId.toUuid()}) @ ${peer.address}:${peer.servicePort} — ` +
      `${peer.softwareName} ${peer.softwareVersion}`,
  );

  if (peer.servicePort === 0) {
    console.log('  No service port advertised, skipping.');
    return;
  }

  try {
    const directory = await DirectoryConnection.connect(peer.address, peer.servicePort, ourDeviceId);
    directory.on('service', (service) => {
      console.log(`  - ${service.serviceName} @ port ${service.port}`);
    });
    directory.on('error', (error) => {
      console.error(`  Directory connection error (${peer.deviceName}):`, error.message);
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
  discovery.on('peer', (peer) => {
    const key = peer.deviceId.toUuid();
    if (seen.has(key)) return;
    seen.add(key);
    void inspectPeer(peer, config.deviceId);
  });
  discovery.on('error', (error) => console.error('Discovery error:', error));

  await discovery.listen();
  console.log('Listening for StageLinq peers... (Ctrl+C to stop)\n');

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
