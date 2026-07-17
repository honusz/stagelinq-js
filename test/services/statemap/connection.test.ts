import { afterEach, describe, expect, it } from 'vitest';
import { StateMapConnection, StateMapServer } from '../../../src/services/statemap/connection.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';

function waitForEvent<T>(
  emitter: { once(event: string, listener: (arg: T) => void): unknown },
  event: string,
): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('StateMapConnection / StateMapServer (real TCP over loopback)', () => {
  const servers: StateMapServer[] = [];
  const connections: StateMapConnection[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.close();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('does not request anything automatically on connect, unlike Directory', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    let sawRequest = false;
    accepted.on('request', () => {
      sawRequest = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sawRequest).toBe(false);
  });

  it('lets the accepting side learn the dialer\'s device id from the opening handshake', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, dialerDeviceId);
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);

    // There's no handshake coming back the other way — the dialer already
    // knows its own id, and real captures never show one.
    expect(client.remoteDeviceId).toBeUndefined();
  });

  it('populates remoteDeviceId immediately on the dialing side when the caller already knows it', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const knownPeerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random(), knownPeerDeviceId);
    connections.push(client);
    connections.push(await acceptedPromise);

    expect(client.remoteDeviceId?.equals(knownPeerDeviceId)).toBe(true);
  });

  it('lets a client request a state and the server answer it', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const requestPromise = waitForEvent<string>(accepted, 'request');
    const responsePromise = waitForEvent<{ name: string; json: string | null }>(client, 'response');

    client.request('/Engine/Deck1/Play');
    const requestedName = await requestPromise;
    expect(requestedName).toBe('/Engine/Deck1/Play');

    accepted.respond('/Engine/Deck1/Play', '{"state":true,"type":1}');
    const response = await responsePromise;
    expect(response).toEqual({ name: '/Engine/Deck1/Play', json: '{"state":true,"type":1}' });
  });

  it('lets the answering side reject a state it does not have', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const responsePromise = waitForEvent<{ name: string; json: string | null }>(client, 'response');
    client.request('/Engine/Deck9/Play');
    const requestedName = await waitForEvent<string>(accepted, 'request');
    accepted.reject(requestedName);

    expect(await responsePromise).toEqual({ name: '/Engine/Deck9/Play', json: null });
  });

  it('requestAll sends one request per name', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    const names = ['/Engine/Deck1/Play', '/Engine/Deck2/Play', '/Engine/Deck3/Play'];
    const seen: string[] = [];
    const allSeen = new Promise<void>((resolve) => {
      accepted.on('request', (name) => {
        seen.push(name);
        if (seen.length === names.length) resolve();
      });
    });

    client.requestAll(names);
    await allSeen;

    expect(seen.sort()).toEqual([...names].sort());
  });

  it('behaves identically regardless of which side dialed — either side can request or respond', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    const accepted = await acceptedPromise;
    connections.push(accepted);

    // This time the *accepted* (server-side) connection is the one asking.
    const requestPromise = waitForEvent<string>(client, 'request');
    const responsePromise = waitForEvent<{ name: string; json: string | null }>(accepted, 'response');

    accepted.request('/GUI/Decks/Deck/ActiveDeck');
    expect(await requestPromise).toBe('/GUI/Decks/Deck/ActiveDeck');

    client.respond('/GUI/Decks/Deck/ActiveDeck', '{"string":"1","type":8}');
    expect(await responsePromise).toEqual({ name: '/GUI/Decks/Deck/ActiveDeck', json: '{"string":"1","type":8}' });
  });

  it('does not close the connection after a single exchange', async () => {
    const server = new StateMapServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<StateMapConnection>(server, 'connection');
    const client = await StateMapConnection.connect('127.0.0.1', port, DeviceId.random());
    connections.push(client);
    connections.push(await acceptedPromise);

    let closed = false;
    client.on('close', () => {
      closed = true;
    });
    client.request('/Engine/Deck1/Play');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(false);
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new StateMapServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'StateMap')).toEqual({ serviceName: 'StateMap', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new StateMapServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'StateMap')).toBe(false);
  });
});
