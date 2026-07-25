import { describe, expect, it } from 'vitest';
import { DeviceId } from '../../src/core/device-id.js';
import type { DiscoveryPeer } from '../../src/core/discovery.js';
import type { DirectoryConnection } from '../../src/services/directory/index.js';
import { defaultShouldDialPeer, Peer } from '../../src/peer.js';
import { closeIgnoredAcceptedConnections, makeShouldDialPeer, onServiceAvailableOnce } from '../../examples/shared.js';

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

describe('makeShouldDialPeer', () => {
  it('defers to defaultShouldDialPeer for a peer not on the ignored list', () => {
    const ourId = DeviceId.random('low');
    const peer = { ...fakeDiscoveryPeer(), deviceId: DeviceId.random('high'), softwareName: 'JP13' };
    const shouldDial = makeShouldDialPeer(new Set());
    expect(shouldDial(peer, ourId)).toBe(defaultShouldDialPeer(peer, ourId));
  });

  it('refuses to dial a peer on the ignored list, even when the DeviceId convention says to', () => {
    const ourId = DeviceId.random('low');
    const peer = { ...fakeDiscoveryPeer(), deviceId: DeviceId.random('high'), softwareName: 'OfflineAnalyzer' };
    expect(defaultShouldDialPeer(peer, ourId)).toBe(true); // sanity check: convention alone would dial

    const shouldDial = makeShouldDialPeer(new Set(['OfflineAnalyzer']));
    expect(shouldDial(peer, ourId)).toBe(false);
  });
});

describe('closeIgnoredAcceptedConnections', () => {
  /** Minimal fake standing in for `Peer.directoryServer` — just enough surface for the function under test to wire a 'connection' listener onto. */
  function fakeDirectoryServer(): { on: Peer['directoryServer']['on']; fire: (connection: DirectoryConnection) => void } {
    let listener: ((connection: DirectoryConnection) => void) | undefined;
    return {
      on: ((_event: string, l: (connection: DirectoryConnection) => void) => {
        listener = l;
      }) as Peer['directoryServer']['on'],
      fire: (connection) => listener?.(connection),
    };
  }

  /** Minimal fake standing in for an accepted DirectoryConnection — captures the 'request' listener the function under test attaches, and whether close() was called. */
  function fakeAcceptedConnection(): { connection: DirectoryConnection; fireRequest: (deviceId: DeviceId) => void; wasClosed: () => boolean } {
    let requestListener: ((deviceId: DeviceId) => void) | undefined;
    let closed = false;
    const connection = {
      on: (event: string, l: (arg: unknown) => void) => {
        if (event === 'request') requestListener = l as (deviceId: DeviceId) => void;
      },
      close: () => {
        closed = true;
      },
    } as unknown as DirectoryConnection;
    return {
      connection,
      fireRequest: (deviceId) => requestListener?.(deviceId),
      wasClosed: () => closed,
    };
  }

  it('does nothing when ignoredSoftware is empty', () => {
    const { on, fire } = fakeDirectoryServer();
    const peer = { directoryServer: { on }, getKnownPeer: () => undefined } as unknown as Peer;
    closeIgnoredAcceptedConnections(peer, new Set());

    const { connection, fireRequest, wasClosed } = fakeAcceptedConnection();
    fire(connection);
    fireRequest(DeviceId.random());

    expect(wasClosed()).toBe(false);
  });

  it('closes an accepted connection once identified as ignored software', () => {
    const { on, fire } = fakeDirectoryServer();
    const knownPeer = fakeDiscoveryPeer();
    const peer = { directoryServer: { on }, getKnownPeer: () => knownPeer } as unknown as Peer;
    closeIgnoredAcceptedConnections(peer, new Set([knownPeer.softwareName]));

    const { connection, fireRequest, wasClosed } = fakeAcceptedConnection();
    fire(connection);
    fireRequest(knownPeer.deviceId);

    expect(wasClosed()).toBe(true);
  });

  it('leaves an accepted connection open when its identified peer is not on the ignored list', () => {
    const { on, fire } = fakeDirectoryServer();
    const knownPeer = fakeDiscoveryPeer();
    const peer = { directoryServer: { on }, getKnownPeer: () => knownPeer } as unknown as Peer;
    closeIgnoredAcceptedConnections(peer, new Set(['SomethingElse']));

    const { connection, fireRequest, wasClosed } = fakeAcceptedConnection();
    fire(connection);
    fireRequest(knownPeer.deviceId);

    expect(wasClosed()).toBe(false);
  });

  it('leaves an accepted connection open when the peer is not known via Discovery at all', () => {
    // Matches Peer's own isPeerKnown gate already having refused to reply
    // to (and closed) a genuinely unknown peer before this ever runs — see
    // closeIgnoredAcceptedConnections' own doc comment.
    const { on, fire } = fakeDirectoryServer();
    const peer = { directoryServer: { on }, getKnownPeer: () => undefined } as unknown as Peer;
    closeIgnoredAcceptedConnections(peer, new Set(['OfflineAnalyzer']));

    const { connection, fireRequest, wasClosed } = fakeAcceptedConnection();
    fire(connection);
    fireRequest(DeviceId.random());

    expect(wasClosed()).toBe(false);
  });
});
