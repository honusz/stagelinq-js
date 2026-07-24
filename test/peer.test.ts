import net from 'node:net';
import dgram from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Peer } from '../src/peer.js';
import { DeviceId } from '../src/core/device-id.js';
import { ConnectionType } from '../src/core/constants.js';
import { encodeDiscoveryFrame } from '../src/core/discovery.js';
import { StateMapServer, type StateMapConnection } from '../src/services/statemap/index.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

/** Like waitForEvent, but keeps listening until `predicate` matches — Directory announces itself as a service too, so a plain "first event" wait can resolve on the wrong one. */
function waitForMatchingEvent<T>(
  emitter: { on(event: string, listener: (arg: T) => void): unknown; off(event: string, listener: (arg: T) => void): unknown },
  event: string,
  predicate: (arg: T) => boolean,
): Promise<T> {
  return new Promise((resolve) => {
    const listener = (arg: T): void => {
      if (!predicate(arg)) return;
      emitter.off(event, listener);
      resolve(arg);
    };
    emitter.on(event, listener);
  });
}

/** Two of these, given matching port/destinationPort pairs, can hear each other over loopback without touching the real network. */
function discoveryOptionsFor(ownPort: number, otherPort: number): { port: number; destinationPort: number; broadcastAddress: string; announceIntervalMs: number } {
  return { port: ownPort, destinationPort: otherPort, broadcastAddress: '127.0.0.1', announceIntervalMs: 20 };
}

function testConfig(deviceName: string): { deviceId: DeviceId; deviceName: string; softwareName: string; softwareVersion: string } {
  return { deviceId: DeviceId.random(), deviceName, softwareName: 'test', softwareVersion: '0.0.0' };
}

describe('Peer', () => {
  const peers: Peer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(peers.map((p) => p.stop()));
    peers.length = 0;
  });

  function makePeer(port: number, otherPort: number, options: ConstructorParameters<typeof Peer>[0]): Peer {
    const peer = new Peer({
      warmupMs: 50,
      discoveryOptions: discoveryOptionsFor(port, otherPort),
      ...options,
    });
    peers.push(peer);
    return peer;
  }

  it('dials the peer with the numerically higher DeviceId and receives its advertised services', async () => {
    const lowConfig = testConfig('low');
    const highConfig = testConfig('high');
    // Force the pairing regardless of what DeviceId.random() happened to generate.
    const [lower, higher] =
      DeviceId.compare(lowConfig.deviceId, highConfig.deviceId) < 0 ? [lowConfig, highConfig] : [highConfig, lowConfig];

    const dialer = makePeer(52001, 52002, { config: lower });
    const acceptor = makePeer(52002, 52001, { config: higher });

    const acceptorStateMap = new StateMapServer(acceptor.config.deviceId, acceptor.registry);
    const acceptedConnections: StateMapConnection[] = [];
    acceptorStateMap.on('connection', (c) => acceptedConnections.push(c));
    acceptor.addServer(acceptorStateMap);

    const dialerFound = waitForEvent<{ peer: { deviceId: DeviceId }; willDial: boolean }>(dialer, 'peerFound');
    const acceptorFound = waitForEvent<{ peer: { deviceId: DeviceId }; willDial: boolean }>(acceptor, 'peerFound');
    // Directory announces itself as a service too (see DirectoryServer's
    // own doc comment), so the first serviceAvailable event isn't
    // necessarily StateMap's.
    const serviceAvailable = waitForMatchingEvent<{ serviceName: string; port: number }>(
      dialer,
      'serviceAvailable',
      (s) => s.serviceName === 'StateMap',
    );

    await acceptor.start();
    await dialer.start();

    const [dialerSeen, acceptorSeen, service] = await Promise.all([dialerFound, acceptorFound, serviceAvailable]);

    expect(dialerSeen.willDial).toBe(true);
    expect(dialerSeen.peer.deviceId.equals(higher.deviceId)).toBe(true);
    expect(acceptorSeen.willDial).toBe(false);
    expect(acceptorSeen.peer.deviceId.equals(lower.deviceId)).toBe(true);

    expect(service.serviceName).toBe('StateMap');
    expect(typeof service.port).toBe('number');
  });

  it('respects a custom shouldDialPeer override instead of the DeviceId convention', async () => {
    const a = testConfig('a');
    const b = testConfig('b');

    // Whichever way the convention would normally decide, force it off.
    const dialer = makePeer(52011, 52012, { config: a, shouldDialPeer: () => false });
    const other = makePeer(52012, 52011, { config: b });

    const dialerFound = waitForEvent<{ willDial: boolean }>(dialer, 'peerFound');
    let directoryConnected = false;
    dialer.on('directoryConnected', () => {
      directoryConnected = true;
    });

    await other.start();
    await dialer.start();

    const found = await dialerFound;
    expect(found.willDial).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(directoryConnected).toBe(false);
  });

  it('fires peerLeft and removes the peer from the registry once it announces it is leaving', async () => {
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    const dialer = makePeer(52021, 52022, { config: lower });
    const acceptor = makePeer(52022, 52021, { config: higher });

    // Wait for the registry to actually be populated (directoryConnected
    // fires as soon as the TCP connection is up, before any announcement
    // has necessarily arrived) — Directory announcing itself is the
    // signal that the exchange has actually happened.
    const directoryAnnounced = waitForMatchingEvent<{ serviceName: string }>(
      dialer,
      'serviceAvailable',
      (s) => s.serviceName === 'Directory',
    );
    await acceptor.start();
    await dialer.start();
    await directoryAnnounced;

    expect(dialer.registry.has(higher.deviceId, 'Directory')).toBe(true);

    // Sending the exit frame is all this test cares about, so it goes
    // through discovery.close() directly rather than the full
    // acceptor.stop() — see the dedicated "stop() closes promptly" test
    // below for the full-shutdown-with-a-live-peer scenario.
    const peerLeft = waitForEvent<{ deviceId: DeviceId }>(dialer, 'peerLeft');
    await acceptor.discovery.close();
    const left = await peerLeft;

    expect(left.deviceId.equals(higher.deviceId)).toBe(true);
    expect(dialer.registry.has(higher.deviceId, 'Directory')).toBe(false);
  });

  it('stop() closes promptly even while a peer is still actively connected', async () => {
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    const dialer = makePeer(52061, 52062, { config: lower });
    const acceptor = makePeer(52062, 52061, { config: higher });

    const directoryConnected = waitForEvent<unknown>(dialer, 'directoryConnected');
    await acceptor.start();
    await dialer.start();
    await directoryConnected;

    // The dialer's connection to acceptor is still open at this point —
    // this is exactly the scenario that used to hang forever, since plain
    // net.Server.close() waits for every accepted connection to end on
    // its own first. acceptor.stop() must resolve without the dialer
    // being stopped/closed at all.
    await acceptor.stop();
  });

  it('emits dialError, not an unhandled rejection, when a peer is unreachable', async () => {
    // Bind and immediately release a port so it's very likely closed by the time we dial it.
    const deadPort = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });

    const dialerConfig = testConfig('dialer');
    const fakePeerId = DeviceId.random();
    // Force the dialer to be numerically lower than the fake peer so it dials.
    const lower = DeviceId.compare(dialerConfig.deviceId, fakePeerId) < 0 ? dialerConfig.deviceId : fakePeerId;
    void lower;

    const dialer = makePeer(52031, 52032, {
      config: dialerConfig,
      shouldDialPeer: () => true, // force it regardless of convention, since we're fabricating the peer
    });

    const dialErrorPromise = waitForEvent<{ error: Error }>(dialer, 'dialError');
    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const frame = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: deadPort,
    });
    raw.send(frame, 52031, '127.0.0.1');

    const { error } = await dialErrorPromise;
    expect(error).toBeInstanceOf(Error);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('retries a failed dial with backoff instead of giving up after one attempt', async () => {
    // Confirmed against real hardware (docs/PROTOCOL.md): a peer's
    // Directory connection can fail or get reset for reasons that resolve
    // themselves given time (e.g. it's still settling in after joining the
    // network). This asserts the retry loop itself, independent of that
    // specific cause — an unreachable fake peer should still get dialed
    // more than once.
    const deadPort = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });

    const dialer = makePeer(52081, 52082, {
      config: testConfig('dialer'),
      shouldDialPeer: () => true,
      warmupMs: 10,
      retryBaseDelayMs: 30,
      retryMaxDelayMs: 100,
    });

    const dialErrors: unknown[] = [];
    dialer.on('dialError', () => dialErrors.push(undefined));

    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const frame = encodeDiscoveryFrame({
      deviceId: DeviceId.random(),
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: deadPort,
    });
    raw.send(frame, 52081, '127.0.0.1');

    // warmupMs (10) + first attempt fails immediately + at least one
    // 30ms-backoff retry (also failing) should easily fit in 250ms.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(dialErrors.length).toBeGreaterThanOrEqual(2);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('gives up on a dial that hangs instead of waiting out the OS connect timeout', async () => {
    // Confirmed against real hardware (statemap-late_rejoining_peer-working_-still_slow.pcapng,
    // see docs/PROTOCOL.md): a dial against a stale port left over from
    // before a peer rejoined doesn't always get refused or reset — it can
    // just hang, with the OS's own TCP connect timeout (confirmed taking
    // upwards of a minute) the only thing that eventually gives up on it.
    // `dialTimeoutMs` bounds that. Stubbed rather than pointed at a real
    // unreachable address for the same reason as FrameConnection's own
    // test: whether an address actually hangs depends on the network the
    // test happens to run on.
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      return this; // never invokes its callback, never emits 'error' or 'connect'
    } as unknown as net.Socket['connect']);

    const dialer = makePeer(52111, 52112, {
      config: testConfig('dialer'),
      shouldDialPeer: () => true,
      warmupMs: 10,
      dialTimeoutMs: 30,
      retryMaxDelayMs: 10000, // large enough that this test only ever sees the *first* attempt's timeout, not a retry
    });

    const dialErrorPromise = waitForEvent<{ error: Error }>(dialer, 'dialError');
    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const frame = encodeDiscoveryFrame({
      deviceId: DeviceId.random(),
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 12345,
    });
    const sentAt = Date.now();
    raw.send(frame, 52111, '127.0.0.1');

    const { error } = await dialErrorPromise;
    const elapsed = Date.now() - sentAt;

    expect((error as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
    // warmupMs (10) + dialTimeoutMs (30), with some slack — would otherwise
    // hang for however long the (stubbed-away) OS connect timeout took.
    expect(elapsed).toBeLessThan(500);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('cancels a pending redial once the peer being retried announces it is leaving', async () => {
    const deadPort = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });

    const fakePeerId = DeviceId.random();
    const dialer = makePeer(52091, 52092, {
      config: testConfig('dialer'),
      shouldDialPeer: () => true,
      warmupMs: 10,
      retryBaseDelayMs: 50,
      retryMaxDelayMs: 50,
    });

    const dialErrors: unknown[] = [];
    dialer.on('dialError', () => dialErrors.push(undefined));

    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const announce = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: deadPort,
    });
    raw.send(announce, 52091, '127.0.0.1');

    // Let the first attempt fail and a redial get scheduled (50ms out).
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(dialErrors.length).toBeGreaterThanOrEqual(1);

    const peerLeftPromise = waitForEvent<{ deviceId: DeviceId }>(dialer, 'peerLeft');
    const exit = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Disconnect,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: deadPort,
    });
    raw.send(exit, 52091, '127.0.0.1');
    await peerLeftPromise;

    const countAtExit = dialErrors.length;
    // Long enough that the cancelled redial would have fired (and failed
    // again) by now if it hadn't actually been cancelled.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(dialErrors.length).toBe(countAtExit);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('redials immediately with fresh info when an already-known peer re-announces while a retry is pending', async () => {
    // Confirmed against real hardware
    // (statemap-late_rejoining_peer-working_eventually.pcapng): a peer that
    // rejoins with a new port shouldn't have to wait out the rest of a
    // backoff scheduled against its old, now-dead port — Discovery already
    // told us the fresh one by the time that backoff would otherwise
    // elapse.
    const deadPort = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });

    // A real listener this time, so a redial against it can actually
    // succeed — DirectoryConnection.connect() resolves at the TCP
    // handshake (see its own doc comment), so no protocol reply is needed
    // for this. Tracks accepted sockets so cleanup can destroy them
    // directly: net.Server#close()'s callback otherwise waits for every
    // accepted connection to end on its own, which the dialer's side of
    // this one won't do until `peer.stop()` runs in `afterEach` — after
    // this test body has already returned.
    const acceptedSockets: net.Socket[] = [];
    const freshServer = net.createServer((socket) => {
      acceptedSockets.push(socket);
      socket.on('error', () => undefined);
    });
    const freshPort = await new Promise<number>((resolve) => {
      freshServer.listen(0, () => {
        const address = freshServer.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    const fakePeerId = DeviceId.random();
    const dialer = makePeer(52101, 52102, {
      config: testConfig('dialer'),
      shouldDialPeer: () => true,
      warmupMs: 10,
      retryBaseDelayMs: 2000,
      retryMaxDelayMs: 2000,
    });

    const dialErrors: unknown[] = [];
    dialer.on('dialError', () => dialErrors.push(undefined));

    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const deadAnnounce = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: deadPort,
    });
    raw.send(deadAnnounce, 52101, '127.0.0.1');

    // Let the first attempt fail and a (2s) redial get scheduled.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dialErrors.length).toBeGreaterThanOrEqual(1);
    const errorsBeforeReannounce = dialErrors.length;

    const directoryConnectedPromise = waitForEvent<{ peer: { servicePort: number } }>(dialer, 'directoryConnected');
    const freshAnnounce = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: freshPort,
    });
    const reannouncedAt = Date.now();
    raw.send(freshAnnounce, 52101, '127.0.0.1');

    const connected = await directoryConnectedPromise;
    const elapsed = Date.now() - reannouncedAt;

    expect(connected.peer.servicePort).toBe(freshPort);
    // Would take ~2000ms — the scheduled retry's backoff — without the
    // immediate-redial fix.
    expect(elapsed).toBeLessThan(500);
    // No extra failed attempt against the dead port snuck in between.
    expect(dialErrors.length).toBe(errorsBeforeReannounce);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
    for (const socket of acceptedSockets) socket.destroy();
    await new Promise<void>((resolve) => freshServer.close(() => resolve()));
  });

  it('applies the same warmupMs delay to a peer discovered well after start() has already resolved', async () => {
    // Confirmed against real hardware (see docs/PROTOCOL.md, "A peer must
    // have heard our Discovery announcement before it accepts a dial"):
    // dialing a peer within milliseconds of first hearing it — as used to
    // happen for anything discovered after Peer.start() had returned — got
    // the connection reset, since there'd been no chance for our own
    // announcement to reach it yet. This guards against that regressing:
    // a peer discovered long after start() must still wait warmupMs.
    const dialerConfig = testConfig('dialer');
    const latePeerId = DeviceId.random();

    const dialer = makePeer(52071, 52072, {
      config: dialerConfig,
      warmupMs: 100,
      shouldDialPeer: () => false, // only timing of peerFound matters here
    });

    await dialer.start();
    // Well past warmupMs, so this peer is discovered nowhere near the
    // initial startup batch — simulating a genuine late joiner.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const peerFoundPromise = waitForEvent<{ peer: { deviceId: DeviceId } }>(dialer, 'peerFound');

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const frame = encodeDiscoveryFrame({
      deviceId: latePeerId,
      deviceName: 'late-joiner',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: 12345,
    });
    const sentAt = Date.now();
    raw.send(frame, 52071, '127.0.0.1');

    const found = await peerFoundPromise;
    const elapsed = Date.now() - sentAt;

    expect(found.peer.deviceId.equals(latePeerId)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(90); // allow a little slack under the 100ms warmupMs

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('throws if addServer is called after start()', async () => {
    const dialer = makePeer(52041, 52042, { config: testConfig('solo') });
    await dialer.start();

    const server = new StateMapServer(dialer.config.deviceId, dialer.registry);
    expect(() => dialer.addServer(server)).toThrow();
  });

  it('throws if discovery is accessed before start()', () => {
    const peer = makePeer(52051, 52052, { config: testConfig('solo') });
    expect(() => peer.discovery).toThrow();
  });
});
