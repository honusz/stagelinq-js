/**
 * Manual test script for the Discovery layer.
 *
 * Run against real hardware on your LAN:
 *
 *   pnpm example:discover                # listen only
 *   pnpm example:discover -- --announce  # also broadcast our own presence
 *
 * This will grow as more of the library lands — connection negotiation,
 * StateMap, etc. — so it stays the fastest way to manually sanity-check
 * whatever's currently built against real devices.
 */
import { DISCOVERY_PORT, Discovery, type DiscoveryPeer } from '../src/core/index.js';
import { loadConfig } from './config.js';

function describePeer(peer: DiscoveryPeer): string {
  const marker = peer.connectionType === 'DISCOVERER_HOWDY_' ? '+' : '-';
  return (
    `${marker} ${peer.deviceName} (${peer.deviceId.toUuid()}) @ ${peer.address} — ` +
    `${peer.softwareName} ${peer.softwareVersion}, service port ${peer.servicePort}`
  );
}

async function main(): Promise<void> {
  // Uses a random 'mid'-tier id by default. To pin it instead, pass
  // loadConfig({ deviceIdTier: 'high' }) (or 'low') — or set
  // STAGELINQ_DEVICE_ID=1c654db7-c250-46c9-8f40-d8f7a7ef0ec9 in .env (or
  // process.env) to use one specific id outright.
  const config = loadConfig();
  console.log(`This peer: ${config.deviceName} (${config.deviceId.toUuid()})`);
  console.log(`Software:  ${config.softwareName} ${config.softwareVersion}`);
  console.log('');

  const discovery = new Discovery({
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    softwareName: config.softwareName,
    softwareVersion: config.softwareVersion,
    // FileTransfer/StateMap/etc. aren't wired up yet, so there's no real
    // TCP service port to advertise yet. Placeholder until the
    // connection/service-handshake layer replaces it.
    servicePort: 0,
  });

  discovery.on('peer', (peer) => {
    console.log(`[${new Date().toISOString()}] ${describePeer(peer)}`);
  });
  discovery.on('error', (error) => {
    console.error('Discovery error:', error);
  });

  await discovery.listen();
  console.log(`Listening for StageLinq peers on UDP ${DISCOVERY_PORT}...`);

  const shouldAnnounce = process.argv.includes('--announce');
  if (shouldAnnounce) {
    await discovery.announce();
    console.log('Also announcing our own presence.');
  } else {
    console.log('Listen-only (pass --announce to also broadcast).');
  }
  console.log('Ctrl+C to stop.\n');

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
