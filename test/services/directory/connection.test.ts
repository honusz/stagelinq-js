import { afterEach, describe, expect, it } from 'vitest';
import { DirectoryConnection, DirectoryServer } from '../../../src/services/directory/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeDirectoryMessage,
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

function registryWith(...services: { serviceName: string; port: number }[]): ServiceRegistry {
  const registry = new ServiceRegistry();
  for (const service of services) registry.register(service);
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

    const server = new DirectoryServer(serverDeviceId, registryWith(...ourServices));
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
    const server = new DirectoryServer(DeviceId.random(), registryWith({ serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    await waitForEvent<void>(client, 'service');

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('auto-replies to a TimeAlive ping with the value zeroed and its own id as sender', async () => {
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

    // The server's accepted connection also auto-sends its own
    // ServicesRequest as soon as it's constructed (see class doc: no
    // client/server split), so `raw` may see that frame too — find the
    // timeAlive reply specifically rather than assuming it's the first
    // (or only) frame received.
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
    expect(reply.ping.value).toEqual(Buffer.alloc(8)); // zeroed

    raw.destroy();
  });

  it('behaves identically regardless of which side dialed — both sides learn the other\'s services', async () => {
    const serverDeviceId = DeviceId.random();
    const clientDeviceId = DeviceId.random();

    const server = new DirectoryServer(serverDeviceId, registryWith({ serviceName: 'FileTransfer', port: 999 }));
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<DirectoryConnection>(server, 'connection');
    const client = await DirectoryConnection.connect(
      '127.0.0.1',
      port,
      clientDeviceId,
      registryWith({ serviceName: 'BeatInfo', port: 111 }),
    );
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // Neither side had to call requestServices()/announceServices()
    // manually, and the server's side learns the client's services the
    // same way the client learns the server's — no special-casing either
    // direction.
    await Promise.all([waitForEvent<void>(client, 'service'), waitForEvent<void>(accepted, 'service')]);

    expect(client.services.get('FileTransfer')?.port).toBe(999);
    expect(accepted.services.get('BeatInfo')?.port).toBe(111);
  });

  it('handles multiple independent client connections to one server', async () => {
    const server = new DirectoryServer(DeviceId.random(), registryWith({ serviceName: 'StateMap', port: 1 }));
    servers.push(server);
    const port = await server.listen(0);

    const clientA = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    const clientB = await DirectoryConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(clientA, clientB);

    await Promise.all([waitForEvent<void>(clientA, 'service'), waitForEvent<void>(clientB, 'service')]);

    expect(clientA.services.get('StateMap')?.port).toBe(1);
    expect(clientB.services.get('StateMap')?.port).toBe(1);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const registry = new ServiceRegistry();
    const server = new DirectoryServer(DeviceId.random(), registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get('Directory')).toEqual({ serviceName: 'Directory', port });
  });

  it('unregisters itself on close', async () => {
    const registry = new ServiceRegistry();
    const server = new DirectoryServer(DeviceId.random(), registry);
    await server.listen(0);
    await server.close();

    expect(registry.has('Directory')).toBe(false);
  });
});
