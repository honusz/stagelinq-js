/**
 * Manual test script for Discovery + Directory, using the `Peer`
 * orchestration layer (see `src/peer.ts`) instead of hand-rolling the
 * Discovery warmup/dedup, dial-vs-accept decision, and listen-before-
 * advertise sequencing every example used to duplicate independently —
 * see `docs/PROTOCOL.md` for the underlying protocol facts all of this
 * rests on, and `Peer`'s class doc for exactly what it owns vs. what
 * stays this script's job.
 *
 * Directory connections stay open indefinitely (see `DirectoryConnection`'s
 * class doc) — this script just logs whatever arrives on each one, dialed
 * or accepted, until stopped. A peer we don't dial (per `shouldDialPeer`)
 * is never going to hand us its own service list on that same connection
 * either way — see `docs/PROTOCOL.md` — so there's nothing more to do for
 * it here than log that we're not dialing it.
 *
 *   pnpm example:directory
 */
import { DeviceId } from '../src/core/index.js';
import { Peer } from '../src/peer.js';
import type { DirectoryConnection } from '../src/services/directory/index.js';
import { loadConfig, loadIgnoredSoftware } from './config.js';
import { describePeer, logFoundPeer, logIgnoredSoftware } from './shared.js';

/** Same logging for a Directory connection regardless of whether it was dialed or accepted — which side opened the TCP connection doesn't change what we do with it. */
function watchDirectory(directory: DirectoryConnection, label: string): void {
  directory.on('service', (service) => {
    console.log(`  <- [${label}] ${service.serviceName} @ port ${service.port} (from ${service.deviceId.toUuid()})`);
  });
  directory.on('request', (deviceId) => {
    console.log(`  [${label}] peer requested our service list (deviceId: ${deviceId.toUuid()})`);
  });
  directory.on('error', (error) => {
    console.error(`  [${label}] Directory connection error:`, error.message);
  });
  directory.on('close', () => {
    console.log(`  [${label}] Directory connection closed`);
  });
}

function handleAcceptedDirectory(peer: Peer, connection: DirectoryConnection): void {
  const label = connection.remoteAddress ?? 'unknown';
  console.log(`\nAccepted Directory connection from ${label}`);

  // Unlike a connection we dialed ourselves (where the deviceId came from
  // Discovery before we ever connected), an accepted connection's deviceId
  // isn't known until something on it reveals one — print a friendlier
  // identification once that happens, on top of watchDirectory's own logs.
  let identified = false;
  const identify = (deviceId: DeviceId): void => {
    if (identified) return;
    identified = true;
    console.log(`  Identified as ${describePeer(peer, deviceId)}`);
  };
  connection.on('service', (service) => identify(service.deviceId));
  connection.on('request', (deviceId) => identify(deviceId));

  watchDirectory(connection, label);
}

async function main(): Promise<void> {
  // Uses a random 'mid'-tier id by default. To pin it instead, pass
  // loadConfig({ deviceIdTier: 'high' }) (or 'low') — or set
  // STAGELINQ_DEVICE_ID=1c654db7-c250-46c9-8f40-d8f7a7ef0ec9 in .env (or
  // process.env) to use one specific id outright.
  const config = loadConfig();
  const ignoredSoftware = loadIgnoredSoftware();
  logIgnoredSoftware(ignoredSoftware);
  const peer = new Peer({ config, ignoredSoftware });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));
  peer.on('directoryConnected', ({ peer: discovered, directory }) => watchDirectory(directory, discovered.deviceName));
  peer.on('dialError', ({ peer: discovered, error }) => {
    console.error(`  Directory connection to ${discovered.deviceName} failed:`, error.message);
  });
  // Unlike the other examples, which just print logIgnoredSoftware's static
  // startup reminder, this script exists to show Directory mechanics in
  // detail — so it also logs each live rejection as it happens, on top of
  // that reminder.
  peer.on('peerIgnored', ({ peer: discovered, reason }) => {
    const action = reason === 'dial' ? 'skipped dialing' : 'closed its accepted connection';
    console.log(`  Ignoring ${discovered.deviceName} (${discovered.softwareName}) — ${action} (see ignoredSoftware).`);
  });
  peer.on('peerLeft', (discovered) => {
    console.log(`\n${discovered.deviceName} (${discovered.deviceId.toUuid()}) left the network, forgetting its services.`);
  });
  peer.on('error', (error) => console.error('Peer error:', error));

  peer.directoryServer.on('connection', (connection) => handleAcceptedDirectory(peer, connection));
  peer.directoryServer.on('error', (error) => console.error('DirectoryServer error:', error));

  await peer.start();
  const directoryPort = peer.registry.get(peer.config.deviceId, 'Directory')?.port;
  console.log(`Our Directory service is listening on port ${directoryPort ?? '(unknown)'}.`);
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
