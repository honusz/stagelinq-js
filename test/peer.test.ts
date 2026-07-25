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

  it('never dials a peer on ignoredSoftware, even if shouldDialPeer/the DeviceId convention would otherwise', async () => {
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    // lower would normally dial higher per the convention — ignoredSoftware should override that.
    const dialer = makePeer(52151, 52152, { config: lower, ignoredSoftware: new Set([higher.softwareName]) });
    const acceptor = makePeer(52152, 52151, { config: higher });

    const dialerFound = waitForEvent<{ willDial: boolean }>(dialer, 'peerFound');
    const dialerIgnored = waitForEvent<{ peer: { deviceId: DeviceId }; reason: string }>(dialer, 'peerIgnored');
    let directoryConnected = false;
    dialer.on('directoryConnected', () => {
      directoryConnected = true;
    });

    await acceptor.start();
    await dialer.start();

    const [found, ignored] = await Promise.all([dialerFound, dialerIgnored]);
    expect(found.willDial).toBe(false);
    expect(ignored.reason).toBe('dial');
    expect(ignored.peer.deviceId.equals(higher.deviceId)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(directoryConnected).toBe(false);
  });

  it('closes an accepted Directory connection once its peer is identified as ignoredSoftware', async () => {
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    const dialer = makePeer(52161, 52162, { config: lower });
    // higher accepts lower's dial (per the convention) but ignores its
    // software. A long warmupMs here keeps the acceptor's *own* dial-side
    // ignoredSoftware check (handleWarmedPeer) from also firing during this
    // test — knownPeers is populated immediately on Discovery regardless of
    // warmupMs, so the accept-side check still runs and can be observed in
    // isolation, rather than racing the dial-side one for the same peer.
    const acceptor = makePeer(52162, 52161, {
      config: higher,
      warmupMs: 10_000,
      ignoredSoftware: new Set([lower.softwareName]),
    });

    const acceptorIgnored = waitForEvent<{ peer: { deviceId: DeviceId }; reason: string }>(acceptor, 'peerIgnored');
    const acceptedConnection = waitForEvent<{ on(event: 'close', listener: () => void): unknown }>(acceptor.directoryServer, 'connection');

    await acceptor.start();
    await dialer.start();

    const [ignored, connection] = await Promise.all([acceptorIgnored, acceptedConnection]);
    expect(ignored.reason).toBe('accept');
    expect(ignored.peer.deviceId.equals(lower.deviceId)).toBe(true);

    await waitForEvent<void>(connection, 'close');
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

  it('forgets a peer after a failed dial instead of retrying it directly', async () => {
    // Confirmed against real hardware (docs/PROTOCOL.md): recovering a
    // failed dial isn't Peer's own job anymore — a failure is treated
    // exactly like the peer leaving (peerLeft), and the only way it gets
    // dialed again is a fresh Discovery announcement (see the class doc).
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
    });

    const dialErrors: unknown[] = [];
    dialer.on('dialError', () => dialErrors.push(undefined));
    const peerLeftPromise = waitForEvent<unknown>(dialer, 'peerLeft');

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

    await peerLeftPromise;

    // Long enough that a retry-with-backoff system would already have
    // fired a second attempt by now — there should be exactly one
    // dialError, since nothing here re-announces the peer.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(dialErrors.length).toBe(1);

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
    });

    const dialErrorPromise = waitForEvent<{ error: Error }>(dialer, 'dialError');
    const peerLeftPromise = waitForEvent<unknown>(dialer, 'peerLeft');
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
    await peerLeftPromise; // a failed dial is treated as the peer leaving, not retried directly
    const elapsed = Date.now() - sentAt;

    expect((error as NodeJS.ErrnoException).code).toBe('ETIMEDOUT');
    // warmupMs (10) + dialTimeoutMs (30), with some slack — would otherwise
    // hang for however long the (stubbed-away) OS connect timeout took.
    expect(elapsed).toBeLessThan(500);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it('reconnects via Discovery re-announcement after a dropped connection, through the same warmupMs as any new peer', async () => {
    // Confirmed against real hardware (docs/PROTOCOL.md): recovering a
    // dropped connection isn't Peer retrying it directly anymore — a drop
    // is treated exactly like the peer leaving (peerLeft), and the peer's
    // own next Discovery announcement (which real devices keep sending
    // regardless of any TCP connection state) drives an ordinary new dial,
    // through the same warmupMs grace period as any freshly-discovered peer.
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    const dialer = makePeer(52121, 52122, { config: lower, warmupMs: 100 });
    const acceptor = makePeer(52122, 52121, { config: higher, warmupMs: 100 });

    const firstConnected = waitForEvent<{ directory: { close(): void } }>(dialer, 'directoryConnected');
    await acceptor.start();
    await dialer.start();
    const { directory: firstDirectory } = await firstConnected;

    const peerLeftPromise = waitForEvent<{ deviceId: DeviceId }>(dialer, 'peerLeft');
    const secondConnectedPromise = waitForEvent<{ peer: { deviceId: DeviceId } }>(dialer, 'directoryConnected');

    const droppedAt = Date.now();
    firstDirectory.close(); // simulate the connection just dropping, not a graceful Discovery exit

    const left = await peerLeftPromise;
    expect(left.deviceId.equals(higher.deviceId)).toBe(true);

    const second = await secondConnectedPromise;
    const elapsed = Date.now() - droppedAt;

    expect(second.peer.deviceId.equals(higher.deviceId)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(90); // the ordinary warmupMs grace period, not some faster internal retry path
  });

  it('does not double-emit peerLeft if a forgotten peer\'s own connection close arrives afterward', async () => {
    // forgetPeer (see src/peer.ts) removes a peer's DirectoryConnection
    // from bookkeeping before closing it, specifically so that connection's
    // own belated 'close' event — closing is graceful, not instant — finds
    // nothing left to forget and doesn't emit a second peerLeft.
    const a = testConfig('a');
    const b = testConfig('b');
    const [lower, higher] = DeviceId.compare(a.deviceId, b.deviceId) < 0 ? [a, b] : [b, a];

    const dialer = makePeer(52131, 52132, { config: lower });
    const acceptor = makePeer(52132, 52131, { config: higher });

    const directoryAnnounced = waitForMatchingEvent<{ serviceName: string }>(
      dialer,
      'serviceAvailable',
      (s) => s.serviceName === 'Directory',
    );
    await acceptor.start();
    await dialer.start();
    await directoryAnnounced;

    const peerLeftEvents: unknown[] = [];
    dialer.on('peerLeft', () => peerLeftEvents.push(undefined));

    await acceptor.discovery.close(); // sends DISCOVERER_EXIT_ — forgetPeer runs immediately

    // Long enough for the dialer's own now-closing connection to have
    // fired its belated 'close' too, if it was going to double-count.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(peerLeftEvents.length).toBe(1);
  });

  it('closes a dial that succeeds after its peer has already been forgotten', async () => {
    // A genuine exit can arrive while a separate dial attempt for the same
    // peer is still in flight — dialTimeoutMs bounds how long that takes,
    // but doesn't cancel it. If it then succeeds anyway, there's nothing
    // to do with a connection to a peer we no longer believe is there.
    const acceptedSockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      acceptedSockets.push(socket);
      socket.on('error', () => undefined);
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, () => {
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : 0);
      });
    });

    // Delays the real connect by 80ms so the test can land an exit frame
    // while it's still in flight, then let it succeed shortly after.
    const realConnect = net.Socket.prototype.connect;
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      setTimeout(() => {
        (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
      }, 80);
      return this;
    } as unknown as net.Socket['connect']);

    const fakePeerId = DeviceId.random();
    const dialer = makePeer(52141, 52142, {
      config: testConfig('dialer'),
      shouldDialPeer: () => true,
      warmupMs: 10,
    });

    const directoryConnectedEvents: unknown[] = [];
    dialer.on('directoryConnected', () => directoryConnectedEvents.push(undefined));

    await dialer.start();

    const raw = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const announce = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Announce,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: port,
    });
    raw.send(announce, 52141, '127.0.0.1');

    // warmupMs (10) has elapsed and the connect is now in flight (delayed
    // 80ms by the stub above) — send the exit before it resolves.
    await new Promise((resolve) => setTimeout(resolve, 40));
    const peerLeftPromise = waitForEvent<unknown>(dialer, 'peerLeft');
    const exit = encodeDiscoveryFrame({
      deviceId: fakePeerId,
      deviceName: 'ghost',
      connectionType: ConnectionType.Disconnect,
      softwareName: 'test',
      softwareVersion: '0.0.0',
      servicePort: port,
    });
    raw.send(exit, 52141, '127.0.0.1');
    await peerLeftPromise;

    // Long enough for the delayed connect to have actually resolved by now.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(directoryConnectedEvents.length).toBe(0);
    expect(dialer.directoryConnections.length).toBe(0);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
    for (const socket of acceptedSockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
