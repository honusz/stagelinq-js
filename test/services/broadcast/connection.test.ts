import { afterEach, describe, expect, it } from 'vitest';
import { BroadcastConnection, BroadcastServer } from '../../../src/services/broadcast/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('BroadcastConnection / BroadcastServer (real TCP over loopback)', () => {
  const servers: BroadcastServer[] = [];
  const connections: BroadcastConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('does not send or emit anything beyond the handshake on connect alone', async () => {
    const server = new BroadcastServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BroadcastConnection>(server, 'connection');
    const client = await BroadcastConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    let sawUpdate = false;
    accepted.on('update', () => {
      sawUpdate = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sawUpdate).toBe(false);
  });

  it("lets the accepting side learn the dialer's device id from the opening handshake", async () => {
    const server = new BroadcastServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<BroadcastConnection>(server, 'connection');
    const client = await BroadcastConnection.connect('127.0.0.1', port, dialerDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);
    expect(client.remoteDeviceId).toBeUndefined();
  });

  it('delivers an update sent via sendUpdate, splitting key from value', async () => {
    const server = new BroadcastServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BroadcastConnection>(server, 'connection');
    const client = await BroadcastConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const updatePromise = waitForEvent<{ key: string; value: unknown }>(accepted, 'update');
    client.sendUpdate('engine.track.changed', { databaseUuid: 'abc-123', trackId: '42' });
    expect(await updatePromise).toEqual({ key: 'engine.track.changed', value: { databaseUuid: 'abc-123', trackId: '42' } });
  });

  it('works the same regardless of which side dialed — either side can send an update', async () => {
    const server = new BroadcastServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BroadcastConnection>(server, 'connection');
    const client = await BroadcastConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // This time the *accepted* (server-side) connection is the one sending.
    const updatePromise = waitForEvent<{ key: string; value: unknown }>(client, 'update');
    accepted.sendUpdate('engine.historylist.added', { listId: '3' });
    expect(await updatePromise).toEqual({ key: 'engine.historylist.added', value: { listId: '3' } });
  });

  it('does not close the connection after a single exchange', async () => {
    const server = new BroadcastServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BroadcastConnection>(server, 'connection');
    const client = await BroadcastConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    client.sendUpdate('engine.track.changed', {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new BroadcastServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'Broadcast')).toEqual({ serviceName: 'Broadcast', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new BroadcastServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'Broadcast')).toBe(false);
  });
});
