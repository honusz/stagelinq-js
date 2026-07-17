import { afterEach, describe, expect, it } from 'vitest';
import { BeatInfoConnection, BeatInfoServer } from '../../../src/services/beatinfo/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('BeatInfoConnection / BeatInfoServer (real TCP over loopback)', () => {
  const servers: BeatInfoServer[] = [];
  const connections: BeatInfoConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('does not start streaming, or emit anything, on connect alone', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    let sawStart = false;
    let sawBeat = false;
    accepted.on('start', () => {
      sawStart = true;
    });
    accepted.on('beat', () => {
      sawBeat = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sawStart).toBe(false);
    expect(sawBeat).toBe(false);
  });

  it('lets the accepting side learn the dialer\'s device id from the opening handshake', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, dialerDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);
    expect(client.remoteDeviceId).toBeUndefined();
  });

  it('populates remoteDeviceId immediately on the dialing side when the caller already knows it', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const knownPeerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, DeviceId.random(), knownPeerDeviceId);
    connections.push(client);
    connections.push(await acceptedPromise);

    expect(client.remoteDeviceId?.equals(knownPeerDeviceId)).toBe(true);
  });

  it('lets one side ask for beats and the other side stream them', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const startPromise = waitForEvent<void>(accepted, 'start');
    client.start();
    await startPromise;

    const decks = [{ beat: 1, totalBeats: 2, bpm: 3, samplePosition: 4 }];
    const beatPromise = waitForEvent<{ id: number; clock: bigint; decks: typeof decks }>(client, 'beat');
    accepted.sendBeat(2, 999n, decks);

    expect(await beatPromise).toEqual({ id: 2, clock: 999n, decks });
  });

  it('works the same regardless of which side dialed — either side can ask for or send beats', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // This time the *accepted* (server-side) connection is the one asking.
    const startPromise = waitForEvent<void>(client, 'start');
    accepted.start();
    await startPromise;

    const decks = [{ beat: 5, totalBeats: 6, bpm: 7, samplePosition: 8 }];
    const beatPromise = waitForEvent<{ id: number; clock: bigint; decks: typeof decks }>(accepted, 'beat');
    client.sendBeat(2, 42n, decks);

    expect(await beatPromise).toEqual({ id: 2, clock: 42n, decks });
  });

  it('does not close the connection after a single exchange', async () => {
    const server = new BeatInfoServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<BeatInfoConnection>(server, 'connection');
    const client = await BeatInfoConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    client.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new BeatInfoServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'BeatInfo')).toEqual({ serviceName: 'BeatInfo', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new BeatInfoServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'BeatInfo')).toBe(false);
  });
});
