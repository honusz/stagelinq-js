/** Small pieces shared across these manual test scripts — not part of the library's public API, just deduplicated between examples/*.ts. */
import type { DeviceId } from '../src/core/device-id.js';
import type { DiscoveryPeer } from '../src/core/discovery.js';
import type { DirectoryConnection } from '../src/services/directory/index.js';
import { defaultShouldDialPeer, type Peer } from '../src/peer.js';

/** Software known to never run Directory — every example skips dialing these regardless of the DeviceId convention. */
const KNOWN_NON_DIRECTORY_SOFTWARE = new Set(['OfflineAnalyzer', 'JM08']);

/** The default dial policy, plus skipping known non-Directory peers — composes with `defaultShouldDialPeer` rather than reimplementing it. */
export function shouldDialPeer(peer: DiscoveryPeer, ourDeviceId: DeviceId): boolean {
  if (KNOWN_NON_DIRECTORY_SOFTWARE.has(peer.softwareName)) return false;
  return defaultShouldDialPeer(peer, ourDeviceId);
}

/**
 * A friendlier description of `deviceId` than a bare UUID, using whatever
 * `peer` has learned about it via Discovery (see `Peer.getKnownPeer`) —
 * useful on an accepted connection, where there's no earlier "Found ..."
 * log line to reference back to the way there is for one we dialed
 * ourselves.
 */
export function describePeer(peer: Peer, deviceId: DeviceId): string {
  const known = peer.getKnownPeer(deviceId);
  return known
    ? `${known.deviceName} (${deviceId.toUuid()}) — ${known.softwareName} ${known.softwareVersion}`
    : `${deviceId.toUuid()} (not seen via Discovery yet)`;
}

/**
 * The best label available for `connection`'s remote peer *right now* —
 * meant to be called fresh at each log site, not computed once and
 * closed over. Every `*Connection` class here exposes `remoteDeviceId`
 * (known immediately for a connection we dialed; only known on an
 * accepted one once its opening handshake arrives — see any of those
 * classes' own `remoteDeviceId` doc comment) and `remoteAddress`.
 *
 * A dialed connection has `remoteDeviceId` from the start, so this is
 * friendly immediately. An accepted connection doesn't — briefly, before
 * its handshake resolves, this falls back to the bare `remoteAddress`
 * (an IP:port, not a name); calling this again after that handshake
 * arrives (which every real capture shows happening immediately after
 * the TCP connection opens, well before any real traffic) picks up the
 * name on its own, with no separate "peer identified itself" bookkeeping
 * needed. Closing over a label computed once at accept time doesn't
 * self-correct this way — that's exactly the "accepted connections stay
 * labeled by IP forever" gap this replaces.
 */
export function describeConnection(peer: Peer, connection: { remoteDeviceId?: DeviceId | undefined; remoteAddress?: string | undefined }): string {
  return connection.remoteDeviceId ? describePeer(peer, connection.remoteDeviceId) : (connection.remoteAddress ?? 'unknown');
}

/**
 * Wraps `peer.on('serviceAvailable', ...)` so `handler` only fires once per
 * *connection* for `serviceName`, even if that connection announces the
 * same service more than once in a burst — confirmed to happen against
 * real hardware (see docs/PROTOCOL.md's "TimeSync ping/pong" section and
 * the backlog). `Peer.serviceAvailable` itself stays unguarded on purpose
 * (it mirrors the raw wire truth — see its doc comment); the "once per
 * connection" guard here is a policy choice for whoever's dialing, which is
 * why it lives in this wrapper instead of on the event itself — hence the
 * name: same event, but collapsed to firing once.
 *
 * The guard is keyed on the `DirectoryConnection` instance rather than the
 * peer's device id, so a fresh connection is always treated as fresh
 * without needing to key off `peerLeft` at all. This used to matter more
 * than it might look: a peer that silently dropped and reconnected without
 * ever sending `DISCOVERER_EXIT_` used to never fire `peerLeft` either
 * (confirmed against real hardware,
 * statemap-late_rejoining_peer-not_working.pcapng), so a guard keyed on
 * device id and cleared only by `peerLeft` swallowed the reconnected
 * peer's real announcement forever. `Peer` now treats a dropped connection
 * exactly like a `peerLeft` itself (see `docs/PROTOCOL.md`), so that
 * specific gap is closed either way — but keying this guard on the
 * connection instance is still the more direct fit: it doesn't need a
 * second event to agree with it about when a connection is actually new.
 */
export function onServiceAvailableOnce(
  peer: Peer,
  serviceName: string,
  handler: (event: { peer: DiscoveryPeer; port: number; directory: DirectoryConnection }) => void,
): void {
  const announced = new WeakSet<DirectoryConnection>();
  peer.on('serviceAvailable', (event) => {
    if (event.serviceName !== serviceName) return;
    if (announced.has(event.directory)) return;
    announced.add(event.directory);
    handler(event);
  });
}

/** Logs a peer's discovery details the same way in every example. */
export function logFoundPeer(peer: DiscoveryPeer, willDial: boolean): void {
  console.log(
    `\nFound ${peer.deviceName} (${peer.deviceId.toUuid()}) @ ${peer.address}:${peer.servicePort} — ` +
      `${peer.softwareName} ${peer.softwareVersion}`,
  );
  if (!willDial) {
    // Could be the DeviceId convention (expecting it to dial us instead —
    // its services are then only reachable via accepting that connection,
    // never via this side; see DirectoryConnection's class doc) or a
    // known non-Directory peer being skipped outright — shouldDialPeer
    // doesn't report which, so this stays generic.
    console.log('  (not dialing this peer — see shouldDialPeer)');
  }
}
