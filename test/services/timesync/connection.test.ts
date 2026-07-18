import { afterEach, describe, expect, it } from 'vitest';
import { TimeSyncConnection, TimeSyncServer } from '../../../src/services/timesync/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('TimeSyncConnection / TimeSyncServer (real TCP over loopback)', () => {
  const servers: TimeSyncServer[] = [];
  const connections: TimeSyncConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('does not send or emit anything beyond the handshake on connect alone', async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    let sawPing = false;
    let sawPong = false;
    accepted.on('ping', () => {
      sawPing = true;
    });
    accepted.on('pong', () => {
      sawPong = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sawPing).toBe(false);
    expect(sawPong).toBe(false);
  });

  it("lets the accepting side learn the dialer's device id from the opening handshake", async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, dialerDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);
    expect(client.remoteDeviceId).toBeUndefined();
  });

  it('populates remoteDeviceId immediately on the dialing side when the caller already knows it', async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const knownPeerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, DeviceId.random(), knownPeerDeviceId);
    connections.push(client);
    connections.push(await acceptedPromise);

    expect(client.remoteDeviceId?.equals(knownPeerDeviceId)).toBe(true);
  });

  it('lets one side ping and the other side pong back, echoing the clock value', async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const pingPromise = waitForEvent<{ clock: bigint }>(accepted, 'ping');
    client.sendPing(1000n);
    const ping = await pingPromise;
    expect(ping.clock).toBe(1000n);

    const pongPromise = waitForEvent<{ echoedClock: bigint; epoch: bigint }>(client, 'pong');
    accepted.sendPong(ping.clock, 9999n);
    expect(await pongPromise).toEqual({ echoedClock: 1000n, epoch: 9999n });
  });

  it('works the same regardless of which side dialed — either side can ping or pong', async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // This time the *accepted* (server-side) connection is the one pinging.
    const pingPromise = waitForEvent<{ clock: bigint }>(client, 'ping');
    accepted.sendPing(42n);
    const ping = await pingPromise;

    const pongPromise = waitForEvent<{ echoedClock: bigint; epoch: bigint }>(accepted, 'pong');
    client.sendPong(ping.clock, 7n);
    expect(await pongPromise).toEqual({ echoedClock: 42n, epoch: 7n });
  });

  it('does not close the connection after a single exchange', async () => {
    const server = new TimeSyncServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<TimeSyncConnection>(server, 'connection');
    const client = await TimeSyncConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    client.sendPing(1n);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new TimeSyncServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'TimeSynchronization')).toEqual({ serviceName: 'TimeSynchronization', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new TimeSyncServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'TimeSynchronization')).toBe(false);
  });
});
