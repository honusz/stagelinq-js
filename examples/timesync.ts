/**
 * Manual test script for Discovery + Directory + TimeSync together, using
 * the `Peer` orchestration layer (see `src/peer.ts`) — same pattern as
 * `examples/beatinfo.ts`: for each peer we dial (per `shouldDialPeer`),
 * open a TimeSync connection the moment Directory's `serviceAvailable`
 * reveals one.
 *
 *   pnpm example:timesync
 *
 * This also runs its own TimeSyncServer (registered via `peer.addServer`)
 * so peers that dial us get real answers — it shares `peer.registry` with
 * Directory automatically, same as beatinfo.ts.
 *
 * Unlike BeatInfo, this library doesn't need to invent any owned state to
 * make TimeSync meaningful: every process already has both halves of what
 * the wire format calls for — a monotonic clock (`process.hrtime.bigint()`)
 * and a wall-clock epoch (`Date.now()`) — so this script actually drives
 * both directions of the exchange: it pings any peer it's connected to on
 * the same ~125ms interval observed in real captures (see
 * docs/PROTOCOL.md's "TimeSync ping/pong"), and answers any ping it
 * receives with a real pong. What a receiver is supposed to *do* with a
 * peer's epoch (adjust its own clock, just display it, ignore it, ...) is
 * still an open question — see `TimeSyncConnection`'s class doc — so this
 * script only logs it.
 *
 * Known rough edge: `peer.on('serviceAvailable', ...)` below dials every
 * time the event fires, with no dedup by (deviceId, serviceName) — if a
 * peer announces TimeSync twice in one burst (observed against real
 * hardware), you'll see two independent connections and two live ping
 * timers to the same peer. Harmless, just noisy — see the backlog item on
 * adding dedup before relying on this pattern for anything real.
 */
import { Peer } from '../src/peer.js';
import { TimeSyncConnection, TimeSyncServer } from '../src/services/timesync/index.js';
import { describePeer, logFoundPeer, shouldDialPeer } from './shared.js';

/** Matches the ~125ms ping interval observed in real TimeCode captures — see docs/PROTOCOL.md ("TimeSync ping/pong"). */
const PING_INTERVAL_MS = 125;

/** Nanoseconds since the Unix epoch, at millisecond precision — matches the granularity observed on the wire (the low 6 digits are always zero in real captures). */
function currentEpochNanos(): bigint {
  return BigInt(Date.now()) * 1_000_000n;
}

/**
 * Pings `connection` on an interval and answers any ping it receives with
 * a real pong — the same treatment regardless of whether the connection
 * was dialed or accepted, same as every other example here.
 */
function watchTimeSync(connection: TimeSyncConnection, label: string): void {
  const interval = setInterval(() => {
    connection.sendPing(process.hrtime.bigint());
  }, PING_INTERVAL_MS);

  connection.on('ping', ({ clock }) => {
    console.log(`  <- [${label}] ping (clock ${clock})`);
    connection.sendPong(clock, currentEpochNanos());
  });
  connection.on('pong', ({ echoedClock, epoch }) => {
    const epochDate = new Date(Number(epoch / 1_000_000n));
    console.log(`  <- [${label}] pong (echoed ${echoedClock}, epoch ${epochDate.toISOString()})`);
  });
  connection.on('error', (error) => {
    console.error(`  TimeSync connection error (${label}):`, error.message);
  });
  connection.on('close', () => {
    console.log(`  TimeSync connection to ${label} closed`);
    clearInterval(interval);
  });
}

async function main(): Promise<void> {
  const peer = new Peer({ shouldDialPeer });
  console.log(`This peer: ${peer.config.deviceName} (${peer.config.deviceId.toUuid()})`);

  const timeSyncServer = new TimeSyncServer(peer.config.deviceId, peer.registry);
  timeSyncServer.on('connection', (connection) => {
    const label = connection.remoteAddress ?? 'unknown';
    console.log(`\nAccepted TimeSync connection from ${label}`);
    connection.on('connect', (deviceId) => {
      console.log(`  Peer identified itself as ${describePeer(peer, deviceId)}`);
    });
    // Same watching (and pinging) behavior as a connection we dialed
    // ourselves — this peer was expected to dial us (per shouldDialPeer),
    // but we still want to exchange clock readings with it.
    watchTimeSync(connection, label);
  });
  timeSyncServer.on('error', (error) => console.error('TimeSyncServer error:', error));
  peer.addServer(timeSyncServer);

  peer.on('peerFound', ({ peer: discovered, willDial }) => logFoundPeer(discovered, willDial));

  peer.on('serviceAvailable', ({ peer: discovered, serviceName, port }) => {
    if (serviceName !== 'TimeSynchronization') return;
    TimeSyncConnection.connect(discovered.address, port, peer.config.deviceId, discovered.deviceId)
      .then((connection) => watchTimeSync(connection, discovered.deviceName))
      .catch((error: unknown) => {
        console.error(`  TimeSync connection to ${discovered.deviceName} failed:`, error);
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
