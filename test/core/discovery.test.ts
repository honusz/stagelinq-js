import dgram from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionType } from '../../src/core/constants.js';
import { DeviceId } from '../../src/core/device-id.js';
import {
  Discovery,
  decodeDiscoveryFrame,
  encodeDiscoveryFrame,
  type DiscoveryFrame,
  type DiscoveryPeer,
} from '../../src/core/discovery.js';

describe('encodeDiscoveryFrame / decodeDiscoveryFrame', () => {
  const frame: DiscoveryFrame = {
    deviceId: DeviceId.fromUuid('00000000-0000-0000-8000-00b4be19a3d1'),
    deviceName: 'primego',
    connectionType: ConnectionType.Announce,
    softwareName: 'JP11',
    softwareVersion: '1.0.3',
    servicePort: 55123,
  };

  it('round-trips a well-formed frame', () => {
    expect(decodeDiscoveryFrame(encodeDiscoveryFrame(frame))).toEqual(frame);
  });

  it('returns null for a buffer missing the "airD" magic', () => {
    const buffer = encodeDiscoveryFrame(frame);
    buffer.write('xxxx', 0, 'ascii');
    expect(decodeDiscoveryFrame(buffer)).toBeNull();
  });

  it('returns null for a truncated buffer instead of throwing', () => {
    const buffer = encodeDiscoveryFrame(frame).subarray(0, 10);
    expect(decodeDiscoveryFrame(buffer)).toBeNull();
  });

  it('returns null for an empty buffer', () => {
    expect(decodeDiscoveryFrame(Buffer.alloc(0))).toBeNull();
  });
});

describe('Discovery (loopback integration)', () => {
  const openDiscoveries: Discovery[] = [];
  const openSockets: dgram.Socket[] = [];

  function makeDiscovery(options: ConstructorParameters<typeof Discovery>[0]): Discovery {
    const discovery = new Discovery(options);
    openDiscoveries.push(discovery);
    return discovery;
  }

  afterEach(async () => {
    await Promise.all(openDiscoveries.map((d) => d.close()));
    openDiscoveries.length = 0;
    await Promise.all(
      openSockets.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
    openSockets.length = 0;
  });

  it('lets a listener observe another peer announcing, without announcing itself', async () => {
    const listenerPort = 51900;
    const listenerId = DeviceId.random();
    const announcerId = DeviceId.random();

    const listener = makeDiscovery({
      deviceId: listenerId,
      deviceName: 'listener',
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 1,
      port: listenerPort,
      broadcastAddress: '127.0.0.1',
    });
    const announcer = makeDiscovery({
      deviceId: announcerId,
      deviceName: 'announcer',
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 2,
      // Bound to its own port (nothing needs to reach it here) but sends
      // straight at the listener's port — two sockets sharing one literal
      // port number on localhost don't both receive the same unicast
      // datagram, so this mirrors what actually happens on a real network
      // (separate hosts, same well-known port) without that same-host
      // ambiguity.
      port: 51910,
      destinationPort: listenerPort,
      broadcastAddress: '127.0.0.1',
      announceIntervalMs: 20,
    });

    const seen: DiscoveryPeer[] = [];
    listener.on('peer', (peer) => seen.push(peer));

    await listener.listen();
    await announcer.announce();

    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.deviceId.equals(announcerId)).toBe(true);
    expect(seen[0]?.deviceName).toBe('announcer');
    expect(seen[0]?.connectionType).toBe(ConnectionType.Announce);
  });

  it('never emits a peer event for its own announced frames', async () => {
    const port = 51901;
    const selfId = DeviceId.random();

    const discovery = makeDiscovery({
      deviceId: selfId,
      deviceName: 'self',
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 1,
      port,
      broadcastAddress: '127.0.0.1',
      announceIntervalMs: 20,
    });

    const seen: DiscoveryPeer[] = [];
    discovery.on('peer', (peer) => seen.push(peer));

    await discovery.announce();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(seen).toHaveLength(0);
  });

  it('sends a disconnect frame when stopAnnouncing is called', async () => {
    const port = 51902;

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    openSockets.push(raw);
    const received: DiscoveryFrame[] = [];
    raw.on('message', (message) => {
      const frame = decodeDiscoveryFrame(message);
      if (frame) received.push(frame);
    });
    await new Promise<void>((resolve) => raw.bind(port, resolve));

    const announcer = makeDiscovery({
      deviceId: DeviceId.random(),
      deviceName: 'announcer',
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 2,
      port: 51912,
      destinationPort: port,
      broadcastAddress: '127.0.0.1',
      announceIntervalMs: 1000,
    });

    await announcer.announce();
    await new Promise((resolve) => setTimeout(resolve, 50));
    announcer.stopAnnouncing();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const types = received.map((f) => f.connectionType);
    expect(types).toContain(ConnectionType.Announce);
    expect(types).toContain(ConnectionType.Disconnect);
    expect(types.at(-1)).toBe(ConnectionType.Disconnect);
  });
});
