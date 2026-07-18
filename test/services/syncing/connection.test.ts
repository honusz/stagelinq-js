import { afterEach, describe, expect, it } from 'vitest';
import { SyncingConnection, SyncingServer } from '../../../src/services/syncing/connection.js';
import { decodeSyncingMessage, encodeSyncingConnect } from '../../../src/services/syncing/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { FrameConnection } from '../../../src/core/frame-connection.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('SyncingConnection / SyncingServer (real TCP over loopback)', () => {
  const servers: SyncingServer[] = [];
  const connections: SyncingConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('does not send or emit anything beyond the handshake on connect alone', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    let sawUpdate = false;
    let sawHandoffAck = false;
    let sawUnknown = false;
    accepted.on('update', () => {
      sawUpdate = true;
    });
    accepted.on('handoffAck', () => {
      sawHandoffAck = true;
    });
    accepted.on('unknown', () => {
      sawUnknown = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sawUpdate).toBe(false);
    expect(sawHandoffAck).toBe(false);
    expect(sawUnknown).toBe(false);
  });

  it("lets the accepting side learn the dialer's device id from the opening handshake", async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, dialerDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);
    expect(client.remoteDeviceId).toBeUndefined();
  });

  it('delivers an ordinary update sent via sendUpdate', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const updatePromise = waitForEvent<{ burstStart: boolean; clock: bigint; beat: number; bpm: number }>(accepted, 'update');
    client.sendUpdate(1000n, 4.5, 128);
    expect(await updatePromise).toEqual({ burstStart: false, clock: 1000n, beat: 4.5, bpm: 128 });
  });

  it('startBurst sends a burst-start update immediately followed by an ordinary one, matching the real observed handoff pair', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const updates: { burstStart: boolean; clock: bigint; beat: number; bpm: number }[] = [];
    const bothReceived = new Promise<void>((resolve) => {
      accepted.on('update', (update) => {
        updates.push(update);
        if (updates.length === 2) resolve();
      });
    });
    client.startBurst(42n, 0, 174);
    await bothReceived;

    expect(updates[0]).toEqual({ burstStart: true, clock: 42n, beat: 0, bpm: 174 });
    expect(updates[1]).toEqual({ burstStart: false, clock: 42n, beat: 0, bpm: 174 });
  });

  it('delivers a handoff acknowledgment sent via sendHandoffAck', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const handoffAckPromise = waitForEvent<void>(accepted, 'handoffAck');
    client.sendHandoffAck();
    await handoffAckPromise; // resolving at all is the assertion
  });

  it('works the same regardless of which side dialed — either side can send updates or a handoff ack', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const client = await SyncingConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // This time the *accepted* (server-side) connection is the one streaming.
    const updatePromise = waitForEvent<{ burstStart: boolean; clock: bigint; beat: number; bpm: number }>(client, 'update');
    accepted.sendUpdate(7n, 1, 120);
    expect(await updatePromise).toEqual({ burstStart: false, clock: 7n, beat: 1, bpm: 120 });
  });

  it('surfaces an unrecognized message via the unknown event instead of dropping or misparsing it', async () => {
    const server = new SyncingServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    // Goes around SyncingConnection.connect() to get at the raw
    // FrameConnection — needed here since sending a shape this library
    // doesn't recognize isn't something the public API offers a method
    // for (on purpose: there's no encodeSyncing* helper for it).
    const acceptedPromise = waitForEvent<SyncingConnection>(server, 'connection');
    const raw = await FrameConnection.connect('127.0.0.1', port, decodeSyncingMessage);
    raw.send(encodeSyncingConnect(DeviceId.random(), raw.localPort ?? 0));
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const unknownPromise = waitForEvent<{ type: number; body: Buffer }>(accepted, 'unknown');
    // A real captured type-7 frame (see codec.test.ts).
    raw.send(Buffer.from('0000000e0000000700000058d1977f290002', 'hex'));
    const unknown = await unknownPromise;

    expect(unknown.type).toBe(7);
    expect(unknown.body.toString('hex')).toBe('00000058d1977f290002');

    raw.destroy();
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new SyncingServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'Syncing')).toEqual({ serviceName: 'Syncing', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new SyncingServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'Syncing')).toBe(false);
  });
});
