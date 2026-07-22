import { afterEach, describe, expect, it } from 'vitest';
import { ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { FrameConnection, FrameServer } from '../../../src/core/frame-connection.js';
import { ServiceRegistry } from '../../../src/core/service-registry.js';
import { decodeFileTransferMessage, type FileTransferMessage } from '../../../src/services/filetransfer/codec.js';
import { FileTransferConnection, FileTransferServer } from '../../../src/services/filetransfer/connection.js';

function waitForEvent<T>(emitter: { once(event: string, listener: (arg: T) => void): unknown }, event: string): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}

/**
 * Builds a raw `fltx`-framed message directly — stands in for "the real
 * peer" in these tests. Several shapes here (FileStat, Listing,
 * EndOfListing, PageLockAck, PingAck, DeviceShutdown, DataUpdate,
 * PushChunkData) are only ever *received* by this library, never encoded
 * by it, so there's no library encoder to reach for; building the frame
 * by hand is the realistic way to simulate what a real device sends.
 */
function rawFrame(operationId: number, type: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const inner = new ByteWriter().writeAscii('fltx').writeUInt32(operationId).writeUInt32(type).writeBytes(body).toBuffer();
  return new ByteWriter().writeUInt32(inner.length).writeBytes(inner).toBuffer();
}

function fileStatBody(exists: boolean, fileSize: bigint): Buffer {
  return new ByteWriter()
    .writeUInt32(exists ? 1 : 0)
    .writeUInt16(0x7755)
    .writeBytes(Buffer.alloc(13))
    .writeBytes(Buffer.alloc(13))
    .writeBytes(Buffer.alloc(13))
    .writeUInt64(fileSize)
    .toBuffer();
}

function fileSizeBody(fileSize: number): Buffer {
  return new ByteWriter().writeUInt32(0).writeUInt32(fileSize).writeUInt32(1).toBuffer();
}

function chunkBody(byteOffset: bigint, data: Buffer): Buffer {
  return new ByteWriter().writeUInt64(byteOffset).writeUInt32(data.length).writeBytes(data).toBuffer();
}

function listingBody(names: string[], first: boolean, last: boolean, isDirectory: boolean): Buffer {
  const writer = new ByteWriter().writeUInt32(names.length);
  for (const name of names) writer.writeNetworkString(name);
  return writer.writeUInt8(first ? 1 : 0).writeUInt8(last ? 1 : 0).writeUInt8(isDirectory ? 1 : 0).toBuffer();
}

function endOfListingBody(success: boolean): Buffer {
  return new ByteWriter().writeUInt8(success ? 1 : 0).writeUInt32(0).writeUInt64(0x7fffffffffffffffn).toBuffer();
}

/** `[u64 count][count x (u64 startChunkIndex, u64 endChunkIndex)][u64 currentFileSize]` — see `docs/FILETRANSFER_FINDINGS.md`'s `DataUpdate` writeup. */
function dataUpdateBody(ranges: [bigint, bigint][], currentFileSize: bigint): Buffer {
  const writer = new ByteWriter().writeUInt64(BigInt(ranges.length));
  for (const [start, end] of ranges) writer.writeUInt64(start).writeUInt64(end);
  return writer.writeUInt64(currentFileSize).toBuffer();
}

describe('FileTransferConnection / FileTransferServer (real TCP over loopback)', () => {
  const wrappedConnections: FileTransferConnection[] = [];
  const rawConnections: FrameConnection<FileTransferMessage>[] = [];
  const servers: FileTransferServer[] = [];
  const rawServers: FrameServer<FileTransferMessage>[] = [];

  afterEach(async () => {
    for (const connection of wrappedConnections) connection.close();
    wrappedConnections.length = 0;
    for (const connection of rawConnections) connection.close();
    rawConnections.length = 0;
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
    await Promise.all(rawServers.map((server) => server.close()));
    rawServers.length = 0;
  });

  it("lets the accepting side learn the dialer's device id from the opening handshake", async () => {
    const server = new FileTransferServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const dialerDeviceId = DeviceId.random();
    const acceptedPromise = waitForEvent<FileTransferConnection>(server, 'connection');
    const client = await FileTransferConnection.connect('127.0.0.1', port, dialerDeviceId);
    wrappedConnections.push(client);
    const accepted = await acceptedPromise;
    wrappedConnections.push(accepted);

    const learnedDeviceId = await waitForEvent<DeviceId>(accepted, 'connect');
    expect(learnedDeviceId.equals(dialerDeviceId)).toBe(true);
    expect(accepted.remoteDeviceId?.equals(dialerDeviceId)).toBe(true);
  });

  it("auto-replies to a peer's unknown0x8 exchange, mirroring the acceptor-replies pattern observed on real hardware", async () => {
    const server = new FileTransferServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FileTransferConnection>(server, 'connection');
    const rawClient = await FrameConnection.connect('127.0.0.1', port, decodeFileTransferMessage);
    rawConnections.push(rawClient);
    rawClient.send(new ByteWriter().writeUInt32(0).writeBytes(DeviceId.random().toBuffer()).writeNetworkString('FileTransfer').writeUInt16(0).toBuffer());
    wrappedConnections.push(await acceptedPromise);

    const replyPromise = waitForEvent<FileTransferMessage>(rawClient, 'frame');
    rawClient.send(rawFrame(0, 0x8, new ByteWriter().writeNetworkString('2').toBuffer()));
    expect(await replyPromise).toEqual({ kind: 'unknown0x8', operationId: 0, value: '1' });
  });

  it('requestStat resolves once the peer answers with a real-shaped FileStat', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestStat') {
        acceptedRaw.send(rawFrame(message.operationId, 0x1, fileStatBody(true, 48082944n)));
      }
    });

    const result = await client.requestStat(0x68, '/Engine_BETA (USB 1)/Engine Library/Database2/m.db');
    expect(result.exists).toBe(true);
    expect(result.permissions).toBe(0x7755);
    expect(result.fileSize).toBe(48082944n);
    expect(result.unknownBlocks).toHaveLength(3);
  });

  it('requestFileSize resolves once the peer answers', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestFileSize') {
        acceptedRaw.send(rawFrame(message.operationId, 0x4, fileSizeBody(48082944)));
      }
    });

    const result = await client.requestFileSize(0x68, '/m.db');
    expect(result.fileSize).toBe(48082944);
  });

  it('requestChunk resolves with byteOffset and data', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    const data = Buffer.alloc(65536, 0x42);
    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestChunkRange') {
        const byteOffset = message.startChunkIndex * 65536n;
        acceptedRaw.send(rawFrame(message.operationId, 0x5, chunkBody(byteOffset, data)));
      }
    });

    const result = await client.requestChunk(0x68, 6232n);
    expect(result.byteOffset).toBe(6232n * 65536n);
    expect(result.data).toEqual(data);
  });

  it("requestChunk still resolves correctly when a PageLockAck for the same operationId arrives first (real bug: sendPageLock + requestChunk both run concurrently on one watch operationId)", async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    const data = Buffer.alloc(65536, 0x99);
    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'pageLock') {
        // Reply to the lock announcement first, on the SAME operationId
        // the caller is about to requestChunk on — this is exactly what a
        // real device does (PageLockAck often beats the real chunk
        // response back). Before the fix, this stole the pending slot
        // requestChunk's awaitOperation had just registered.
        acceptedRaw.send(rawFrame(message.operationId, 0x7, new ByteWriter().writeUInt8(1).writeUInt32(message.value).toBuffer()));
      }
      if (message.kind === 'requestChunkRange') {
        acceptedRaw.send(rawFrame(message.operationId, 0x5, chunkBody(0n, data)));
      }
    });

    const pageLockAckPromise = waitForEvent<{ operationId: number; value: number }>(client, 'pageLockAck');
    client.sendPageLock(2, 1);
    const result = await client.requestChunk(2, 0n);

    expect(await pageLockAckPromise).toEqual({ operationId: 2, value: 1 });
    expect(result).toEqual({ byteOffset: 0n, data });
  });

  it('does not crash or hang when a peer answers Unknown0x8 with a malformed body (real OfflineAnalyzer-with-no-source behavior — see decodeUnknown0x8Value)', async () => {
    // Live bug: an OfflineAnalyzer with no source attached answers the
    // connect-time Unknown0x8 exchange with 4 raw bytes (0xFFFFFFFF)
    // instead of a real network string. Decoding that naively threw,
    // which tore the whole socket down (see FrameConnection's class doc)
    // and stranded the requestList below forever — this confirms the fix
    // holds end to end, not just at the codec layer.
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'unknown0x8') {
        acceptedRaw.send(rawFrame(message.operationId, 0x8, Buffer.from('ffffffff', 'hex')));
      }
      if (message.kind === 'requestList') {
        acceptedRaw.send(rawFrame(message.operationId, 0x3, listingBody([], true, true, true)));
        acceptedRaw.send(rawFrame(message.operationId, 0x2, endOfListingBody(true)));
      }
    });

    const result = await client.requestList(1, '');
    expect(result).toEqual({ success: true, entries: [] });
  });

  it('rejects pending operations when the connection is destroyed unexpectedly, instead of hanging forever', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    const pending = client.requestStat(5, '/never-answered');
    acceptedRaw.destroy(); // peer disappears mid-request; no response is ever coming

    await expect(pending).rejects.toThrow();
  });

  it('requestList aggregates multiple Listing messages and resolves once EndOfListing arrives', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestList') {
        acceptedRaw.send(rawFrame(message.operationId, 0x3, listingBody(['A'], true, false, true)));
        acceptedRaw.send(rawFrame(message.operationId, 0x3, listingBody(['B'], false, true, true)));
        acceptedRaw.send(rawFrame(message.operationId, 0x2, endOfListingBody(true)));
      }
    });

    const result = await client.requestList(1, '');
    expect(result.success).toBe(true);
    expect(result.entries).toEqual([
      { name: 'A', isDirectory: true },
      { name: 'B', isDirectory: true },
    ]);
  });

  it('requestList still resolves with the real entries when EndOfListing arrives BEFORE the Listing it terminates (real capture: fltx-listrequest.pcapng)', async () => {
    // Real bytes from a live RequestList("/HONUSZ (USB 1)") against an
    // SC6000: the device sent a successful EndOfListing for this
    // operationId, THEN the one real Listing entry ("Engine Library") —
    // reversed from the "normal" order every synthetic test above uses.
    // This is exactly the bug the user hit: browsing a real subfolder
    // showed "(empty)" even though the capture proves the device did send
    // real data, just out of order. See handleListingFrame's doc comment.
    const endOfListingFrame = Buffer.from('00000019666c74780000000200000002010000770000000000ffffffff', 'hex');
    const listingFrame = Buffer.from(
      '00000033666c74780000000200000003000000010000001c0045006e00670069006e00650020004c006900620072006100720079010101',
      'hex',
    );

    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestList' && message.operationId === 2) {
        acceptedRaw.send(endOfListingFrame); // EndOfListing arrives FIRST, per the real capture
        acceptedRaw.send(listingFrame); // ...then the real Listing data
      }
    });

    const result = await client.requestList(2, '/HONUSZ (USB 1)');
    expect(result.success).toBe(true);
    expect(result.entries).toEqual([{ name: 'Engine Library', isDirectory: true }]);
  });

  it('a failing EndOfListing resolves immediately without waiting for a Listing that will never come', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestList') {
        acceptedRaw.send(rawFrame(message.operationId, 0x2, endOfListingBody(false)));
      }
    });

    const result = await client.requestList(3, '/gone');
    expect(result).toEqual({ success: false, entries: [] });
  });

  it('sends the unknown0x7d3 acknowledgment automatically after an empty, successful listing', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    const unknown0x7d3Promise = new Promise<void>((resolve) => {
      acceptedRaw.on('frame', (message) => {
        if (message.kind === 'requestList') {
          acceptedRaw.send(rawFrame(message.operationId, 0x3, listingBody([], true, true, true)));
          acceptedRaw.send(rawFrame(message.operationId, 0x2, endOfListingBody(true)));
        }
        if (message.kind === 'unknown0x7d3') resolve();
      });
    });

    const result = await client.requestList(1, '/empty');
    expect(result.entries).toEqual([]);
    await unknown0x7d3Promise;
  });

  it('rejects a pending request when DeviceShutdown arrives for the same operationId', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    acceptedRaw.on('frame', (message) => {
      if (message.kind === 'requestStat') {
        acceptedRaw.send(rawFrame(message.operationId, 0x9));
      }
    });

    await expect(client.requestStat(36, '/gone')).rejects.toThrow(/DeviceShutdown/);
  });

  it('surfaces unsolicited messages (ping, pageLock, dataUpdate, pushChunkData, unknown) as plain events', async () => {
    const rawServer = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    rawServers.push(rawServer);
    const port = await rawServer.listen(0);
    const acceptedPromise = waitForEvent<FrameConnection<FileTransferMessage>>(rawServer, 'connection');

    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    const acceptedRaw = await acceptedPromise;
    rawConnections.push(acceptedRaw);

    const pingPromise = waitForEvent<{ operationId: number }>(client, 'ping');
    const pageLockPromise = waitForEvent<{ operationId: number; value: number }>(client, 'pageLock');
    const dataUpdatePromise = waitForEvent<{ operationId: number; ranges: { startChunkIndex: bigint; endChunkIndex: bigint }[]; currentFileSize: bigint }>(
      client,
      'dataUpdate',
    );
    const pushChunkDataPromise = waitForEvent<{ operationId: number; byteOffset: bigint; data: Buffer }>(client, 'pushChunkData');
    const unknownPromise = waitForEvent<{ operationId: number; type: number; body: Buffer }>(client, 'unknown');

    acceptedRaw.send(rawFrame(140, 0x7da, new ByteWriter().writeUInt64(0n).toBuffer()));
    acceptedRaw.send(rawFrame(146, 0x7d9, new ByteWriter().writeUInt32(1).toBuffer()));
    acceptedRaw.send(rawFrame(146, 0x6, dataUpdateBody([[0n, 0n]], 1_531_904n)));
    acceptedRaw.send(rawFrame(50, 0x7d7, chunkBody(0n, Buffer.from('pushed'))));
    acceptedRaw.send(rawFrame(1, 0x0, Buffer.from('bogus')));

    expect(await pingPromise).toEqual({ operationId: 140 });
    expect(await pageLockPromise).toEqual({ operationId: 146, value: 1 });
    expect(await dataUpdatePromise).toEqual({
      operationId: 146,
      ranges: [{ startChunkIndex: 0n, endChunkIndex: 0n }],
      currentFileSize: 1_531_904n,
    });
    expect(await pushChunkDataPromise).toEqual({ operationId: 50, byteOffset: 0n, data: Buffer.from('pushed') });
    expect(await unknownPromise).toEqual({ operationId: 1, type: 0x0, body: Buffer.from('bogus') });
  });

  it('auto-answers a peer\'s RequestList with an empty, well-formed Listing + EndOfListing (this library has no real source role — see the class doc)', async () => {
    const server = new FileTransferServer(DeviceId.random());
    servers.push(server);
    const port = await server.listen(0);

    const acceptedPromise = waitForEvent<FileTransferConnection>(server, 'connection');
    const client = await FileTransferConnection.connect('127.0.0.1', port, DeviceId.random());
    wrappedConnections.push(client);
    wrappedConnections.push(await acceptedPromise);

    // The accepted side is a real FileTransferConnection, so it auto-replies
    // to our RequestList the same way it would for any other peer — this
    // confirms the "we have nothing" answer really is wired end to end,
    // not just constructible in isolation.
    const result = await client.requestList(1, '');
    expect(result).toEqual({ success: true, entries: [] });
  });

  it('registers itself as a service on listen, at its own bound port', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new FileTransferServer(ourDeviceId, registry);
    servers.push(server);
    const port = await server.listen(0);

    expect(registry.get(ourDeviceId, 'FileTransfer')).toEqual({ serviceName: 'FileTransfer', port });
  });

  it('unregisters itself on close', async () => {
    const ourDeviceId = DeviceId.random();
    const registry = new ServiceRegistry();
    const server = new FileTransferServer(ourDeviceId, registry);
    await server.listen(0);
    await server.close();

    expect(registry.has(ourDeviceId, 'FileTransfer')).toBe(false);
  });
});
