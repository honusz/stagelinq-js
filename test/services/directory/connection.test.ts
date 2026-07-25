import { afterEach, describe, expect, it } from 'vitest';
import { DirectoryConnection, DirectoryServer } from '../../../src/services/directory/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeDirectoryMessage,
  encodeDirectoryRequest,
  encodeTimeAlivePing,
  type DirectoryMessage,
  type TimeAlivePing,
} from '../../../src/services/directory/codec.js';
import { FrameConnection } from '../../../src/core/frame-connection.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

/**
 * Resolves once `connection` knows every service named in `names` (or, with
 * no names, at least one service). Checks the current state first, then on
 * each `service` event — so it's immune to two races a bare
 * `waitForEvent(connection, 'service')` isn't:
 *   1. A `service` event that fired in the gap between connecting and
 *      attaching the listener — `.once` never catches an already-fired
 *      event, so that wait hangs until the test times out.
 *   2. Resolving on the *first* service when the assertion needs a specific
 *      one (or the full set): services can arrive across separate TCP reads,
 *      so the first event is no guarantee the awaited service is present yet.
 * Callers pass the exact service name(s) they go on to assert on.
 */
function waitForServices(connection: DirectoryConnection, ...names: string[]): Promise<void> {
  const satisfied = (): boolean =>
    names.length > 0 ? names.every((name) => connection.services.has(name)) : connection.services.size > 0;
  return new Promise((resolve) => {
    if (satisfied()) {
      resolve();
      return;
    }
    connection.on('service', () => {
      if (satisfied()) resolve();
    });
  });
}

function registryWith(deviceId: DeviceId, ...services: { serviceName: string; port: number }[]): ServiceRegistry {
  const registry = new ServiceRegistry();
  for (const service of services) registry.register(deviceId, service);
  return registry;
}

describe('DirectoryConnection / DirectoryServer (real TCP over loopback)', () => {
  const servers: DirectoryServer[] = [];
  const connections: DirectoryConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('lets a client learn a server\'s full service list', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const ourServices = [
      { serviceName: 'StateMap', port: 11111 },
      { serviceName: 'FileTransfer', port: 22222 },
      { serviceName: 'BeatInfo', port: 33333 },
    ];

    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, ...ourServices));
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // The server also lists itself ("Directory" @ its own port), so the
    // client should end up hearing about all three registered services
    // plus that one.
    const expectedCount = ourServices.length + 1;
    await new Promise<void>((resolve) => {
      if (client.services.size >= expectedCount) {
        resolve();
        return;
      }
      client.on('service', () => {
        if (client.services.size >= expectedCount) resolve();
      });
    });

    expect(client.services.size).toBe(4);
    const stateMap = client.services.get('StateMap');
    expect(stateMap?.port).toBe(11111);
    expect(stateMap?.deviceId.equals(serverDeviceId)).toBe(true);
    expect(client.services.get('FileTransfer')?.port).toBe(22222);
    expect(client.services.get('BeatInfo')?.port).toBe(33333);
    expect(client.services.get('Directory')?.port).toBe(port);
    expect(client.services.get('Directory')?.deviceId.equals(serverDeviceId)).toBe(true);
  });

  it('lets the server side learn the requesting client\'s device id', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();

    const server = new DirectoryServer(serverDeviceId);
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const requestingId = await waitForEvent<DeviceId>(accepted, 'request');
    expect(requestingId.equals(clientDeviceId)).toBe(true);
  });

  it('does not close the connection after the initial exchange', async () => {
    const serverDeviceId = DeviceId.random();
    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    await waitForServices(client, 'StateMap');

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('auto-replies to a TimeAlive ping with the value echoed back and its own id as sender', async () => {
    const serverDeviceId = DeviceId.random();
    const server = new DirectoryServer(serverDeviceId);
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const raw = await FrameConnection.connect('127.0.0.1', port, decodeDirectoryMessage);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const pingerId = DeviceId.random();
    const zeroId = DeviceId.fromBuffer(Buffer.alloc(16));

    const replyPromise = new Promise<Extract<DirectoryMessage, { kind: 'timeAlive' }>>((resolve) => {
      raw.on('frame', (message) => {
        if (message.kind === 'timeAlive') resolve(message);
      });
    });

    const observedPromise = waitForEvent<TimeAlivePing>(accepted, 'timeAlive');
    raw.send(encodeTimeAlivePing({ subjectId: pingerId, senderId: zeroId, value: Buffer.alloc(8, 0x01) }));

    const [observed, reply] = await Promise.all([observedPromise, replyPromise]);

    expect(observed.subjectId.equals(pingerId)).toBe(true);
    expect(observed.value).toEqual(Buffer.alloc(8, 0x01));

    expect(reply.ping.subjectId.equals(pingerId)).toBe(true); // echoed back
    expect(reply.ping.senderId.equals(serverDeviceId)).toBe(true); // replier's own id
    expect(reply.ping.value).toEqual(Buffer.alloc(8, 0x01)); // echoed back, not zeroed

    raw.destroy();
  });

  it('lets the dialer learn the acceptor\'s services, but never the reverse on the same connection', async () => {
    // Confirmed real-hardware behavior (docs/PROTOCOL.md, "There is no
    // request/response pair"): a peer's services can only ever be learned
    // by being the one who dials them. This used to not hold for two
    // instances of this library talking to each other, purely because the
    // accepted side used to also proactively self-introduce on
    // construction — never real protocol behavior, just an artifact of
    // that (see the class doc). `example:directory` demonstrates the
    // actual way to learn a dialer-in peer's services: dial it back.
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();

    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, { serviceName: 'FileTransfer', port: 999 }));
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect(
      '127.0.0.1',
      port,
      clientDeviceId,
      registryWith(clientDeviceId, { serviceName: 'BeatInfo', port: 111 }),
    );
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // The dialer learns the acceptor's services, same as ever.
    await waitForServices(client, 'FileTransfer');
    expect(client.services.get('FileTransfer')?.port).toBe(999);

    // The acceptor never learns the dialer's services just by accepting —
    // give it a beat to make sure nothing ever arrives.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(accepted.services.size).toBe(0);
  });

  it('closes an accepted connection without replying when isPeerKnown says no', async () => {
    // Matches confirmed real-hardware behavior: a dialer not yet known via
    // Discovery gets no reply at all, just a dropped connection (see the
    // no-Discovery-announce capture referenced on DirectoryConnection's
    // constructor doc, and docs/PROTOCOL.md).
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const server = new DirectoryServer(
      serverDeviceId,
      registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }),
      undefined,
      () => false,
    );
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;

    const serviceEvents: unknown[] = [];
    const requestEvents: unknown[] = [];
    client.on('service', (s) => serviceEvents.push(s));
    client.on('request', (id) => requestEvents.push(id));

    await waitForEvent<void>(client, 'close');

    expect(serviceEvents.length).toBe(0);
    expect(requestEvents.length).toBe(0);
    expect(client.services.size).toBe(0);
    void accepted; // already closed by the server side; nothing further to assert on it
  });

  it('replies normally to an accepted connection when isPeerKnown says yes', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const server = new DirectoryServer(
      serverDeviceId,
      registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }),
      undefined,
      () => true,
    );
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId);
    connections.push(client);
    connections.push(await acceptedPromise);

    await waitForServices(client, 'StateMap');
    expect(client.services.get('StateMap')?.port).toBe(1);
  });

  it('defaults to replying regardless of Discovery state when isPeerKnown is not supplied', async () => {
    // The gate is opt-in — DirectoryServer/DirectoryConnection built
    // without isPeerKnown (e.g. every other test in this file) behave
    // exactly as before this gate existed.
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId);
    connections.push(client);

    await waitForServices(client, 'StateMap');
    expect(client.services.get('StateMap')?.port).toBe(1);
  });

  it('handles multiple independent client connections to one server', async () => {
    const serverDeviceId = DeviceId.random();
    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const clientA = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    const clientB = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(clientA, clientB);

    await Promise.all([waitForServices(clientA, 'StateMap'), waitForServices(clientB, 'StateMap')]);

    expect(clientA.services.get('StateMap')?.port).toBe(1);
    expect(clientB.services.get('StateMap')?.port).toBe(1);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new DirectoryServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'Directory')).toEqual({ serviceName: 'Directory', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new DirectoryServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'Directory')).toBe(false);
  });

  it('mirrors a peer\'s announcements into the shared registry under their device id', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const server = new DirectoryServer(serverDeviceId, registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const clientRegistry = new ServiceRegistry();
    const client = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId, clientRegistry);
    connections.push(client);

    await waitForServices(client, 'StateMap', 'Directory');

    // Same information the client's own `.services` map holds, but
    // reachable from the shared registry without needing a reference to
    // this specific connection — the point of the shared table.
    expect(clientRegistry.get(serverDeviceId, 'StateMap')).toEqual({ serviceName: 'StateMap', port: 1 });
    expect(clientRegistry.get(serverDeviceId, 'Directory')).toEqual({ serviceName: 'Directory', port });
  });

  it('does not re-announce for a request-shaped frame arriving within the debounce window, but does once it elapses', async () => {
    const serverDeviceId = DeviceId.random();
    const debounceMs = 100;
    const server = new DirectoryServer(
      serverDeviceId,
      registryWith(serverDeviceId, { serviceName: 'StateMap', port: 1 }),
      debounceMs,
    );
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const raw = await FrameConnection.connect('127.0.0.1', port, decodeDirectoryMessage);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const peerDeviceId = DeviceId.random();
    let requestFramesFromServer = 0;
    raw.on('frame', (message) => {
      if (message.kind === 'request') requestFramesFromServer++;
    });

    // The accepted side no longer proactively self-introduces on
    // construction (only the dialing side does — see DirectoryConnection's
    // class doc), so nothing has been sent yet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestFramesFromServer).toBe(0);

    // A genuine first ask (lastAnnouncedAt is still -Infinity) gets a real
    // reply — the echo request-shaped frame, counted here too.
    raw.send(encodeDirectoryRequest(peerDeviceId));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestFramesFromServer).toBe(1);

    // A second request-shaped frame, well within the debounce window,
    // does not get a fresh reply — this is exactly the shape a peer's own
    // echoed reply-header would have, which is the scenario this guards
    // against.
    raw.send(encodeDirectoryRequest(peerDeviceId));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestFramesFromServer).toBe(1);

    // Once the debounce window has fully elapsed, a new request is
    // treated as genuine again.
    await new Promise((resolve) => setTimeout(resolve, debounceMs));
    raw.send(encodeDirectoryRequest(peerDeviceId));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestFramesFromServer).toBe(2);

    raw.destroy();
  });

  it('settles after the initial exchange instead of ping-ponging forever between two symmetric peers', async () => {
    const aDeviceId = DeviceId.random();
    const bDeviceId = DeviceId.random();
    const debounceMs = 50;

    const serverB = new DirectoryServer(bDeviceId, new ServiceRegistry(), debounceMs);
    servers.push(serverB);
    const portB = await serverB.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(serverB, 'connection');
    const clientA = await DirectoryConnection.connect('127.0.0.1', portB, aDeviceId, new ServiceRegistry(), debounceMs);
    connections.push(clientA);
    const acceptedB = await acceptedPromise;
    connections.push(acceptedB);

    let aRequestCount = 0;
    let bRequestCount = 0;
    clientA.on('request', () => {
      aRequestCount++;
    });
    acceptedB.on('request', () => {
      bRequestCount++;
    });

    // Let everything settle well past the debounce window. Without the
    // debounce guard, both counts would climb without bound — each side's
    // reply looks like a fresh ask to the other, forever.
    await new Promise((resolve) => setTimeout(resolve, debounceMs * 6));

    expect(aRequestCount).toBeLessThanOrEqual(2);
    expect(bRequestCount).toBeLessThanOrEqual(2);
    expect(aRequestCount).toBeGreaterThanOrEqual(1);
    expect(bRequestCount).toBeGreaterThanOrEqual(1);
  });

  it('replaces a peer\'s stale registry entries when a new session announces a different service set', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();
    const serverRegistry = new ServiceRegistry();
    serverRegistry.register(serverDeviceId, { serviceName: 'StateMap', port: 1 });
    serverRegistry.register(serverDeviceId, { serviceName: 'FileTransfer', port: 2 });

    const server = new DirectoryServer(serverDeviceId, serverRegistry);
    servers.push(server);
    const port = await server.listen(0);

    const clientRegistry = new ServiceRegistry();

    // First session: client learns the server's original two services.
    const firstClient = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId, clientRegistry);
    await waitForServices(firstClient, 'Directory', 'FileTransfer', 'StateMap');
    await new Promise((resolve) => setTimeout(resolve, 50)); // let any remaining announcements land
    firstClient.close();

    expect(clientRegistry.list(serverDeviceId).map((s) => s.serviceName).sort()).toEqual([
      'Directory',
      'FileTransfer',
      'StateMap',
    ]);

    // Simulate the server power-cycling and coming back with a different
    // service set: FileTransfer is gone, BeatInfo is new.
    serverRegistry.unregister(serverDeviceId, 'FileTransfer');
    serverRegistry.register(serverDeviceId, { serviceName: 'BeatInfo', port: 3 });

    // Second, independent session to the same server/device id.
    const secondClient = await DirectoryConnection.connect('127.0.0.1', port, clientDeviceId, clientRegistry);
    connections.push(secondClient);
    await waitForServices(secondClient, 'BeatInfo', 'Directory', 'StateMap');
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The stale FileTransfer entry from the first session must be gone,
    // not merged with the new set.
    expect(clientRegistry.list(serverDeviceId).map((s) => s.serviceName).sort()).toEqual([
      'BeatInfo',
      'Directory',
      'StateMap',
    ]);
  });
});
