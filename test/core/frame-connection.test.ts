import { afterEach, describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../src/core/codec.js';
import { FrameConnection, FrameServer } from '../../src/core/frame-connection.js';

function encodeTestFrame(value: string): Buffer {
  return new ByteWriter().writeNetworkString(value).toBuffer();
}

function decodeTestFrame(reader: ByteReader): string {
  return reader.readNetworkString();
}

class ProtocolViolation extends Error {}

function waitForEvent<T>(emitter: { once(event: string, listener: (arg: T) => void): unknown }, event: string): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

describe('FrameConnection / FrameServer (real TCP over loopback)', () => {
  const servers: FrameServer<unknown>[] = [];
  const connections: FrameConnection<unknown>[] = [];

  afterEach(async () => {
    for (const connection of connections) connection.destroy();
    connections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it('delivers a frame sent from client to server', async () => {
    const server = new FrameServer(decodeTestFrame);
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FrameConnection<string>>(server, 'connection');
    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);

    const accepted = await acceptedPromise;
    connections.push(accepted as FrameConnection<unknown>);

    const framePromise = waitForEvent<string>(accepted, 'frame');
    client.send(encodeTestFrame('hello from client'));
    expect(await framePromise).toBe('hello from client');
  });

  it('delivers a frame sent from server back to client', async () => {
    const server = new FrameServer(decodeTestFrame);
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FrameConnection<string>>(server, 'connection');
    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);
    const accepted = await acceptedPromise;
    connections.push(accepted as FrameConnection<unknown>);

    const framePromise = waitForEvent<string>(client, 'frame');
    accepted.send(encodeTestFrame('hello from server'));
    expect(await framePromise).toBe('hello from server');
  });

  it('delivers many frames sent back to back, regardless of how TCP chunks them', async () => {
    const server = new FrameServer(decodeTestFrame);
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FrameConnection<string>>(server, 'connection');
    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);
    const accepted = await acceptedPromise;
    connections.push(accepted as FrameConnection<unknown>);

    const values = Array.from({ length: 50 }, (_, i) => `frame-${i}`);
    const received: string[] = [];
    const done = new Promise<void>((resolve) => {
      accepted.on('frame', (value) => {
        received.push(value);
        if (received.length === values.length) resolve();
      });
    });

    for (const value of values) client.send(encodeTestFrame(value));
    await done;
    expect(received).toEqual(values);
  });

  it('emits an error and tears the connection down on a genuine protocol violation', async () => {
    const server = new FrameServer<string>((reader) => {
      const marker = reader.readUInt8();
      if (marker !== 1) throw new ProtocolViolation('bad marker');
      return reader.readNetworkString();
    });
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FrameConnection<string>>(server, 'connection');
    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);
    const accepted = await acceptedPromise;
    connections.push(accepted as FrameConnection<unknown>);

    const errorPromise = waitForEvent<Error>(accepted, 'error');
    const closePromise = waitForEvent<void>(accepted, 'close');
    client.send(Buffer.concat([Buffer.from([0xff]), Buffer.alloc(4)]));

    const error = await errorPromise;
    expect(error).toBeInstanceOf(ProtocolViolation);
    await closePromise;
  });

  it('close() resolves promptly even with a connection still open, instead of waiting forever for the peer to disconnect', async () => {
    const server = new FrameServer(decodeTestFrame);
    // Not pushed to `servers` — this test closes it itself, deliberately
    // without closing `client` first (the scenario that used to hang:
    // plain net.Server.close() waits for every accepted connection to end
    // on its own, which a peer that's gone unreachable never does).
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FrameConnection<string>>(server, 'connection');
    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);
    await acceptedPromise; // accepted connection is intentionally left open, untracked, un-destroyed

    await server.close(); // must resolve without an explicit timeout/workaround
  });

  it('exposes the remote address/port and supports an ephemeral listen port', async () => {
    const server = new FrameServer(decodeTestFrame);
    servers.push(server);
    const port = await server.listen(0);
    expect(port).toBeGreaterThan(0);

    const client = await FrameConnection.connect('127.0.0.1', port, decodeTestFrame);
    connections.push(client as FrameConnection<unknown>);
    expect(client.remoteAddress).toBe('127.0.0.1');
    expect(client.remotePort).toBe(port);
  });
});
