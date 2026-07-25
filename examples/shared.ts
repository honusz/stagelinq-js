/** Small pieces shared across these manual test scripts — not part of the library's public API, just deduplicated between examples/*.ts. */
import type { DeviceId } from '../src/core/device-id.js';
import type { DiscoveryPeer } from '../src/core/discovery.js';
import type { DirectoryConnection } from '../src/services/directory/index.js';
import { defaultShouldDialPeer, type Peer } from '../src/peer.js';

/**
 * Prints a one-line startup reminder of `ignoredSoftware`, if non-empty —
 * everything these scripts do with that list beyond composing it into
 * `shouldDialPeer`/`closeIgnoredAcceptedConnections` below (see
 * `examples/config.ts`'s `loadIgnoredSoftware`).
 * `examples/directory.ts` additionally logs each live rejection as it
 * happens, since demonstrating Directory mechanics is that script's whole
 * point; every other example just needs this reminder that not all peers
 * seen on the network are being engaged with.
 */
export function logIgnoredSoftware(ignoredSoftware: ReadonlySet<string>): void {
  if (ignoredSoftware.size === 0) return;
  console.log(`Blocking connections from: ${[...ignoredSoftware].join(', ')} (see STAGELINQ_IGNORE_PEER_SOFTWARE in examples/config.ts)`);
}

/**
 * Composes `ignoredSoftware` on top of `defaultShouldDialPeer` for
 * `new Peer({ shouldDialPeer: makeShouldDialPeer(ignoredSoftware) })`.
 * Lives here rather than in `src/peer.ts` on purpose: refusing to engage
 * with a peer by *software name* isn't real protocol behavior (see
 * `Peer`'s class doc) — it's purely an example-level debugging aid for
 * ignoring noisy/uninteresting devices (e.g. `OfflineAnalyzer`) while
 * working on these scripts.
 */
export function makeShouldDialPeer(ignoredSoftware: ReadonlySet<string>): (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean {
  return (peer, ourDeviceId) => {
    if (ignoredSoftware.has(peer.softwareName)) return false;
    return defaultShouldDialPeer(peer, ourDeviceId);
  };
}

/**
 * The accept-side half of `ignoredSoftware`: closes an accepted Directory
 * connection once its peer is identified (via whichever of `service`/
 * `request` reveals its deviceId first — either can be first depending on
 * which side speaks, see `DirectoryConnection`'s class doc) as one of
 * `ignoredSoftware`. Mirrors `makeShouldDialPeer` above so the same list
 * blocks a peer symmetrically, regardless of which side happens to open
 * the TCP connection. A no-op wire-up if `ignoredSoftware` is empty.
 *
 * Note this only ever runs for a peer `directoryServer` actually replied
 * to in the first place — one Discovery hasn't told us about yet is
 * already closed without a reply by `Peer`'s own `isPeerKnown` gate (see
 * `docs/PROTOCOL.md`), so there's nothing here left to additionally block
 * for those.
 */
export function closeIgnoredAcceptedConnections(peer: Peer, ignoredSoftware: ReadonlySet<string>): void {
  if (ignoredSoftware.size === 0) return;
  peer.directoryServer.on('connection', (connection) => {
    let identified = false;
    const identify = (deviceId: DeviceId): void => {
      if (identified) return;
      identified = true;
      const knownPeer = peer.getKnownPeer(deviceId);
      if (knownPeer && ignoredSoftware.has(knownPeer.softwareName)) {
        connection.close();
      }
    };
    connection.on('service', (service) => identify(service.deviceId));
    connection.on('request', (deviceId) => identify(deviceId));
  });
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
    // never via this side; see DirectoryConnection's class doc) or a peer
    // on ignoredSoftware being skipped outright — this log line doesn't
    // distinguish which.
    console.log('  (not dialing this peer — see shouldDialPeer/ignoredSoftware)');
  }
}
