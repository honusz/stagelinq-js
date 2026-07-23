import { describe, expect, it } from 'vitest';
import { DeviceId } from '../../src/core/device-id.js';
import type { DiscoveryPeer } from '../../src/core/discovery.js';
import type { DirectoryConnection } from '../../src/services/directory/index.js';
import { Peer } from '../../src/peer.js';
import { onServiceAvailableOnce } from '../../examples/shared.js';

/** Exposes the protected `emit` so these tests can simulate `serviceAvailable` bursts and reconnects without real Discovery/TCP. */
class TestablePeer extends Peer {
  fireServiceAvailable(event: { peer: DiscoveryPeer; serviceName: string; port: number; directory: DirectoryConnection }): void {
    this.emit('serviceAvailable', event);
  }
}

function testablePeer(): TestablePeer {
  return new TestablePeer({
    config: { deviceId: DeviceId.random(), deviceName: 'me', softwareName: 'test', softwareVersion: '0.0.0' },
  });
}

function fakeDiscoveryPeer(): DiscoveryPeer {
  return {
    deviceId: DeviceId.random(),
    deviceName: 'sc6000',
    address: '127.0.0.1',
    servicePort: 1234,
    softwareName: 'JP13',
    softwareVersion: '5.0.3',
    connectionType: 'DISCOVERER_HOWDY_',
  } as DiscoveryPeer;
}

describe('onServiceAvailableOnce', () => {
  it('dedupes repeat announcements of the same service on the same connection', () => {
    const peer = testablePeer();
    const calls: unknown[] = [];
    onServiceAvailableOnce(peer, 'StateMap', () => calls.push(undefined));

    const discovered = fakeDiscoveryPeer();
    const directory = {} as DirectoryConnection;

    peer.fireServiceAvailable({ peer: discovered, serviceName: 'StateMap', port: 1, directory });
    peer.fireServiceAvailable({ peer: discovered, serviceName: 'StateMap', port: 1, directory });

    expect(calls.length).toBe(1);
  });

  it('fires again for a new connection to the same peer, even without peerLeft ever firing', () => {
    // Confirmed against real hardware
    // (statemap-late_rejoining_peer-not_working.pcapng): a peer that drops
    // and reconnects without ever sending DISCOVERER_EXIT_ still needs its
    // fresh service announcement handled — keying the old guard on
    // deviceId, cleared only by peerLeft, swallowed it forever in exactly
    // this case. Keying on the DirectoryConnection instance instead means
    // a new connection is always treated as fresh, with no peerLeft
    // bookkeeping required at all.
    const peer = testablePeer();
    const calls: unknown[] = [];
    onServiceAvailableOnce(peer, 'StateMap', () => calls.push(undefined));

    const discovered = fakeDiscoveryPeer();
    const firstConnection = {} as DirectoryConnection;
    const secondConnection = {} as DirectoryConnection;

    peer.fireServiceAvailable({ peer: discovered, serviceName: 'StateMap', port: 1, directory: firstConnection });
    peer.fireServiceAvailable({ peer: discovered, serviceName: 'StateMap', port: 2, directory: secondConnection });

    expect(calls.length).toBe(2);
  });

  it('ignores announcements for other service names', () => {
    const peer = testablePeer();
    const calls: unknown[] = [];
    onServiceAvailableOnce(peer, 'StateMap', () => calls.push(undefined));

    peer.fireServiceAvailable({
      peer: fakeDiscoveryPeer(),
      serviceName: 'Broadcast',
      port: 1,
      directory: {} as DirectoryConnection,
    });

    expect(calls.length).toBe(0);
  });
});
