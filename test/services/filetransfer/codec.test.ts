import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import { FrameStream } from '../../../src/core/frame-stream.js';
import {
  decodeFileTransferMessage,
  encodeFileTransferConnect,
  encodePageLock,
  encodePing,
  encodePushChunkData,
  encodePushComplete,
  encodeRequestChunkRange,
  encodeRequestFileSize,
  encodeRequestList,
  encodeRequestStat,
  encodeTransferComplete,
  encodeUnknown0x7d3,
  encodeUnknown0x8,
} from '../../../src/services/filetransfer/codec.js';

// Real hex fixtures below are lifted byte-for-byte from
// "fw_old-TimeCode-Player-single_transfer.pcapng" — a single, clean
// whole-file fetch of an Engine Library `m.db` (operationId 0x68 = 104
// throughout), the capture that resolved the FileStat/FileSize byte layout
// and confirmed TransferComplete's shape. See docs/FILETRANSFER_FINDINGS.md
// for the full derivation and cross-references against an independent
// implementation (icedream/go-stagelinq#8).

describe('decodeFileTransferMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('1e6c417ab6744c87b4aafb7ad2298976', 'hex'));

  it('round-trips a handshake we encode ourselves', () => {
    const reader = new ByteReader(encodeFileTransferConnect(CAPTURED_DEVICE_ID, 0x8457));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0x8457 });
  });

  it('does not mistake a same-shaped message for a different service as its own handshake', () => {
    // Same disambiguation every other service's codec tests check in the other direction.
    const bogus = new ByteWriter()
      .writeUInt32(0)
      .writeBytes(DeviceId.random().toBuffer())
      .writeNetworkString('BeatInfo')
      .writeUInt16(1)
      .toBuffer();

    let result: unknown;
    try {
      result = decodeFileTransferMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });
});

describe('decodeFileTransferMessage: real captured frames', () => {
  it('decodes a real captured RequestStat', () => {
    const hex =
      '00000074666c747800000068000007d100000064002f0045006e00670069006e0065005f004200450054004100200028005500530042002000310029002f0045006e00670069006e00650020004c006900620072006100720079002f004400610074006100620061007300650032002f006d002e00640062';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'requestStat',
      operationId: 0x68,
      path: '/Engine_BETA (USB 1)/Engine Library/Database2/m.db',
    });
  });

  it('decodes a real captured FileStat response', () => {
    const hex =
      '00000041666c74780000006800000001010000007755000000000025881004d320120000000000002588de02cd7f920000000000002588e004ff05b0000000000002ddb000';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'fileStat',
      operationId: 0x68,
      exists: true,
      permissions: 0x7755,
      unknownBlocks: [
        Buffer.from('000000000025881004d3201200', 'hex'),
        Buffer.from('00000000002588de02cd7f9200', 'hex'),
        Buffer.from('00000000002588e004ff05b000', 'hex'),
      ],
      fileSize: 48082944n,
    });
  });

  it('decodes a real captured RequestFileSize (path + trailing reserved u32)', () => {
    const hex =
      '00000078666c747800000068000007d400000064002f0045006e00670069006e0065005f004200450054004100200028005500530042002000310029002f0045006e00670069006e00650020004c006900620072006100720079002f004400610074006100620061007300650032002f006d002e0064006200000000';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'requestFileSize',
      operationId: 0x68,
      path: '/Engine_BETA (USB 1)/Engine Library/Database2/m.db',
    });
  });

  it('decodes a real captured FileSize response, matching FileStat\'s size numerically', () => {
    const hex = '00000018666c747800000068000000040000000002ddb00000000001';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'fileSize', operationId: 0x68, fileSize: 48082944 });
  });

  it('decodes a real captured RequestChunkRange (single-chunk request)', () => {
    const hex = '00000024666c747800000068000007d5000000000000000100000000000018580000000000001858';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'requestChunkRange', operationId: 0x68, startChunkIndex: 6232n, endChunkIndex: 6232n });
  });

  it('decodes a real captured TransferComplete (empty body, last frame of the whole session)', () => {
    const hex = '0000000c666c747800000068000007d6';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'transferComplete', operationId: 0x68 });
  });
});

describe('decodeFileTransferMessage: FileTransferChunk', () => {
  it('decodes a chunk response, deriving byteOffset = chunkIndex * chunkSize (not a fixed constant)', () => {
    // Small synthetic body — real chunk payloads run into tens of KB and
    // aren't practical to embed as a literal fixture, but the shape
    // (`[u64 byteOffset][u32 byteLength][raw bytes]`) is exactly what's
    // confirmed in docs/FILETRANSFER_FINDINGS.md against real captures.
    const data = Buffer.from('hello chunk');
    const body = new ByteWriter().writeUInt64(65536n).writeUInt32(data.length).writeBytes(data).toBuffer();
    const frame = new ByteWriter().writeAscii('fltx').writeUInt32(42).writeUInt32(0x5).writeBytes(body).toBuffer();
    const outer = new ByteWriter().writeUInt32(frame.length).writeBytes(frame).toBuffer();

    const message = decodeFileTransferMessage(new ByteReader(outer));
    expect(message).toEqual({ kind: 'fileTransferChunk', operationId: 42, byteOffset: 65536n, data });
  });
});

describe('decodeFileTransferMessage: round-trips for messages this library sends', () => {
  it('round-trips RequestList with a non-empty path', () => {
    const reader = new ByteReader(encodeRequestList(7, '/Music (USB 1)'));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'requestList', operationId: 7, path: '/Music (USB 1)' });
  });

  it('round-trips RequestList with an empty path (list the root)', () => {
    const reader = new ByteReader(encodeRequestList(7, ''));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'requestList', operationId: 7, path: '' });
  });

  it('round-trips RequestFileSize', () => {
    const reader = new ByteReader(encodeRequestFileSize(3, '/m.db'));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'requestFileSize', operationId: 3, path: '/m.db' });
  });

  it('round-trips RequestStat', () => {
    const reader = new ByteReader(encodeRequestStat(3, '/m.db'));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'requestStat', operationId: 3, path: '/m.db' });
  });

  it('round-trips RequestChunkRange', () => {
    const reader = new ByteReader(encodeRequestChunkRange(9, 0n, 0n));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'requestChunkRange', operationId: 9, startChunkIndex: 0n, endChunkIndex: 0n });
  });

  it('round-trips TransferComplete', () => {
    const reader = new ByteReader(encodeTransferComplete(9));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'transferComplete', operationId: 9 });
  });

  it('round-trips Unknown0x7d3 (empty body)', () => {
    const reader = new ByteReader(encodeUnknown0x7d3(11));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'unknown0x7d3', operationId: 11 });
  });

  it('round-trips Unknown0x8', () => {
    const reader = new ByteReader(encodeUnknown0x8(0, '2'));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'unknown0x8', operationId: 0, value: '2' });
  });

  it('decodes a real captured Unknown0x8 from an OfflineAnalyzer with no source attached, without crashing (Node_SL-fltx-no_source_reply.pcapng)', () => {
    // Body is 4 raw bytes (0xFFFFFFFF), not the usual `[u32 length][UTF-16BE
    // text]` shape — see decodeUnknown0x8Value's doc comment. Naively
    // calling readNetworkString here reads those 4 bytes as a byte-length
    // prefix (4294967295) and throws — which, live, tore down the whole
    // connection (FrameConnection destroys the socket on any decode
    // error) and stranded a pending requestList forever.
    const hex = '00000010666c74780000000000000008ffffffff';
    const message = decodeFileTransferMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'unknown0x8', operationId: 0, value: '<raw 4 byte(s): ffffffff>' });
  });

  it('round-trips PushChunkData', () => {
    const data = Buffer.from('some pushed bytes');
    const reader = new ByteReader(encodePushChunkData(50, 4096n, data));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'pushChunkData', operationId: 50, byteOffset: 4096n, data });
  });

  it('round-trips PushComplete', () => {
    const reader = new ByteReader(encodePushComplete(50));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'pushComplete', operationId: 50 });
  });

  it('round-trips PageLock', () => {
    const reader = new ByteReader(encodePageLock(146, 1));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'pageLock', operationId: 146, value: 1 });
  });

  it('round-trips Ping', () => {
    const reader = new ByteReader(encodePing(140));
    expect(decodeFileTransferMessage(reader)).toEqual({ kind: 'ping', operationId: 140 });
  });
});

describe('decodeFileTransferMessage: shapes this library only ever receives, never sends', () => {
  function frame(operationId: number, type: number, body: Buffer): Buffer {
    const inner = new ByteWriter().writeAscii('fltx').writeUInt32(operationId).writeUInt32(type).writeBytes(body).toBuffer();
    return new ByteWriter().writeUInt32(inner.length).writeBytes(inner).toBuffer();
  }

  it('decodes a Listing response, fanning the trailing directory flag out across every entry', () => {
    const body = new ByteWriter()
      .writeUInt32(2)
      .writeNetworkString('IcedreamSSD (USB 1)')
      .writeNetworkString('ANARCHYUSB (USB 1)')
      .writeUInt8(1) // first
      .writeUInt8(1) // last
      .writeUInt8(1) // directory
      .toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(1, 0x3, body)));
    expect(message).toEqual({
      kind: 'listing',
      operationId: 1,
      entries: [
        { name: 'IcedreamSSD (USB 1)', isDirectory: true },
        { name: 'ANARCHYUSB (USB 1)', isDirectory: true },
      ],
      first: true,
      last: true,
    });
  });

  it('decodes an empty Listing (count = 0)', () => {
    const body = new ByteWriter().writeUInt32(0).writeUInt8(1).writeUInt8(1).writeUInt8(1).toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(1, 0x3, body)));
    expect(message).toEqual({ kind: 'listing', operationId: 1, entries: [], first: true, last: true });
  });

  it('decodes a successful EndOfListing', () => {
    const body = new ByteWriter().writeUInt8(1).writeUInt32(0).writeUInt64(0x7fffffffffffffffn).toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(1, 0x2, body)));
    expect(message).toEqual({ kind: 'endOfListing', operationId: 1, success: true });
  });

  it('decodes a failed EndOfListing (path not found / device gone)', () => {
    const body = new ByteWriter().writeUInt8(0).writeUInt32(0).writeUInt64(0x7fffffffffffffffn).toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(1, 0x2, body)));
    expect(message).toEqual({ kind: 'endOfListing', operationId: 1, success: false });
  });

  it('decodes PageLockAck', () => {
    const body = new ByteWriter().writeUInt8(1).writeUInt32(0).toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(146, 0x7, body)));
    expect(message).toEqual({ kind: 'pageLockAck', operationId: 146, value: 0 });
  });

  it('decodes PingAck', () => {
    const body = new ByteWriter().writeUInt8(1).writeUInt64(0n).toBuffer();
    const message = decodeFileTransferMessage(new ByteReader(frame(140, 0xa, body)));
    expect(message).toEqual({ kind: 'pingAck', operationId: 140 });
  });

  it('decodes DeviceShutdown (empty body)', () => {
    const message = decodeFileTransferMessage(new ByteReader(frame(36, 0x9, Buffer.alloc(0))));
    expect(message).toEqual({ kind: 'deviceShutdown', operationId: 36 });
  });

  /**
   * Builds a `DataUpdate` body: `[u64 count][count x (u64 startChunkIndex,
   * u64 endChunkIndex)][u64 currentFileSize]` — see the `dataUpdate` case
   * in `FileTransferMessage` for the evidence behind this shape.
   */
  function dataUpdateBody(ranges: [bigint, bigint][], currentFileSize: bigint): Buffer {
    const writer = new ByteWriter().writeUInt64(BigInt(ranges.length));
    for (const [start, end] of ranges) writer.writeUInt64(start).writeUInt64(end);
    return writer.writeUInt64(currentFileSize).toBuffer();
  }

  it('decodes DataUpdate with a single range — real values from fw5_0_3-player-player_remote_source-source-plays.pcapng (operationId 50, hm.db), see the findings doc', () => {
    const body = dataUpdateBody([[0n, 1n]], 188_416n);
    const message = decodeFileTransferMessage(new ByteReader(frame(50, 0x6, body)));
    expect(message).toEqual({
      kind: 'dataUpdate',
      operationId: 50,
      ranges: [{ startChunkIndex: 0n, endChunkIndex: 1n }],
      currentFileSize: 188_416n,
    });
  });

  it('decodes DataUpdate with two ranges — real values from the same capture (operationId 36, m.db header + PerformanceData leaf pages)', () => {
    const body = dataUpdateBody(
      [
        [0n, 0n],
        [18n, 18n],
      ],
      1_531_904n,
    );
    const message = decodeFileTransferMessage(new ByteReader(frame(36, 0x6, body)));
    expect(message).toEqual({
      kind: 'dataUpdate',
      operationId: 36,
      ranges: [
        { startChunkIndex: 0n, endChunkIndex: 0n },
        { startChunkIndex: 18n, endChunkIndex: 18n },
      ],
      currentFileSize: 1_531_904n,
    });
  });

  it('decodes DataUpdate with three ranges — real values from the same capture (a single announcement naming (0,1),(16,19),(21,22), all of which were requested ~10s later)', () => {
    const body = dataUpdateBody(
      [
        [0n, 1n],
        [16n, 19n],
        [21n, 22n],
      ],
      1_531_904n,
    );
    const message = decodeFileTransferMessage(new ByteReader(frame(36, 0x6, body)));
    expect(message).toEqual({
      kind: 'dataUpdate',
      operationId: 36,
      ranges: [
        { startChunkIndex: 0n, endChunkIndex: 1n },
        { startChunkIndex: 16n, endChunkIndex: 19n },
        { startChunkIndex: 21n, endChunkIndex: 22n },
      ],
      currentFileSize: 1_531_904n,
    });
  });

  it('decodes DataUpdate with zero ranges (operationId 148\'s stalled push-loop retry — count=1 range (0,0), size=0, per the findings doc)', () => {
    const body = dataUpdateBody([[0n, 0n]], 0n);
    const message = decodeFileTransferMessage(new ByteReader(frame(148, 0x6, body)));
    expect(message).toEqual({
      kind: 'dataUpdate',
      operationId: 148,
      ranges: [{ startChunkIndex: 0n, endChunkIndex: 0n }],
      currentFileSize: 0n,
    });
  });

  it('decodes an unrecognized type as the generic unknown fallback (e.g. TimeCode = 0x0, which has zero wire evidence in any capture — see the findings doc)', () => {
    const body = Buffer.from('whatever');
    const message = decodeFileTransferMessage(new ByteReader(frame(1, 0x0, body)));
    expect(message).toEqual({ kind: 'unknown', operationId: 1, type: 0x0, body });
  });
});

describe('decodeFileTransferMessage via FrameStream', () => {
  it('reassembles a chunk response split across multiple TCP segments, same as every other service', () => {
    const data = Buffer.alloc(200, 0x42);
    const body = new ByteWriter().writeUInt64(0n).writeUInt32(data.length).writeBytes(data).toBuffer();
    const inner = new ByteWriter().writeAscii('fltx').writeUInt32(1).writeUInt32(0x5).writeBytes(body).toBuffer();
    const full = new ByteWriter().writeUInt32(inner.length).writeBytes(inner).toBuffer();

    const stream = new FrameStream(decodeFileTransferMessage);
    const splitPoint = 50;
    expect(stream.push(full.subarray(0, splitPoint))).toHaveLength(0);
    const messages = stream.push(full.subarray(splitPoint));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({ kind: 'fileTransferChunk', operationId: 1, byteOffset: 0n, data });
    expect(stream.pendingBytes).toBe(0);
  });
});
