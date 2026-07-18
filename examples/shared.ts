/** Small pieces shared across these manual test scripts — not part of the library's public API, just deduplicated between examples/*.ts. */
import type { DeviceId } from '../src/core/device-id.js';
import type { DiscoveryPeer } from '../src/core/discovery.js';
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
