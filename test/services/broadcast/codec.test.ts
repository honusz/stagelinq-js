import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeBroadcastMessage,
  encodeBroadcastConnect,
  encodeBroadcastUpdate,
} from '../../../src/services/broadcast/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// All hex fixtures below are lifted byte-for-byte from two real captures of
// two SC6000 players — "fw5_0_3-player-player-Broadcast.pcapng" (current
// firmware) and "fw_old-player-player-Broadcast.pcapng" (an older one,
// which happens to also show a single message split across three separate
// TCP segments — see the FrameStream reassembly test below).

describe('decodeBroadcastMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('1e6c417ab6744c87b4aafb7ad2298976', 'hex'));

  it('decodes a real captured handshake as a connect message', () => {
    const hex = '000000001e6c417ab6744c87b4aafb7ad22989760000001200420072006f0061006400630061007300748457';
    const message = decodeBroadcastMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0x8457 });
  });

  it('round-trips a handshake we encode ourselves', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeBroadcastConnect(deviceId, 54321));
    expect(decodeBroadcastMessage(reader)).toEqual({ kind: 'connect', deviceId, port: 54321 });
  });

  it('does not mistake a same-shaped message for a different service as its own handshake', () => {
    // Real BeatInfo traffic uses the exact same handshake shape with a
    // different service name — a good stand-in for "starts like a
    // handshake, isn't ours", same disambiguation BeatInfo's own codec
    // tests check in the other direction.
    const bogus = new ByteWriter()
      .writeUInt32(0)
      .writeBytes(DeviceId.random().toBuffer())
      .writeNetworkString('BeatInfo')
      .writeUInt16(1)
      .toBuffer();

    let result: unknown;
    try {
      result = decodeBroadcastMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });
});

describe('decodeBroadcastMessage: update', () => {
  it('decodes a real captured track-changed update', () => {
    const hex =
      '0000005f7b22656e67696e652e747261636b2e6368616e676564223a7b22646174616261736555756964223a2238366266333430342d626566362d343135642d623432652d636666396366316263643239222c22747261636b4964223a223132227d7d';
    const message = decodeBroadcastMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'update',
      key: 'engine.track.changed',
      value: { databaseUuid: '86bf3404-bef6-415d-b42e-cff9cf1bcd29', trackId: '12' },
    });
  });

  it('decodes a real captured historylist.trackplayed update (a different key/value shape)', () => {
    const hex =
      '000000807b22656e67696e652e686973746f72796c6973742e747261636b706c61796564223a7b22646174616261736555756964223a2238366266333430342d626566362d343135642d623432652d636666396366316263643239222c226c6973744964223a2237222c2273657373696f6e4964223a2232303633313636353436227d7d';
    const message = decodeBroadcastMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'update',
      key: 'engine.historylist.trackplayed',
      value: { databaseUuid: '86bf3404-bef6-415d-b42e-cff9cf1bcd29', listId: '7', sessionId: '2063166546' },
    });
  });

  it('round-trips an update we encode ourselves', () => {
    const reader = new ByteReader(encodeBroadcastUpdate('engine.track.changed', { trackId: '42' }));
    expect(decodeBroadcastMessage(reader)).toEqual({ kind: 'update', key: 'engine.track.changed', value: { trackId: '42' } });
  });

  it('preserves a dotted key as a single flat key, not a nested path', () => {
    const reader = new ByteReader(encodeBroadcastUpdate('a.b.c', 1));
    const message = decodeBroadcastMessage(reader);
    expect(message).toEqual({ kind: 'update', key: 'a.b.c', value: 1 });
  });
});

describe('decodeBroadcastMessage: malformed bodies', () => {
  it('throws a genuine error (not a RangeError) for a body that is not a JSON object', () => {
    const body = Buffer.from('"just a string"', 'utf8');
    const frame = new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
    expect(() => decodeBroadcastMessage(new ByteReader(frame))).toThrow(/expected the JSON body to decode to an object/i);
  });

  it('throws a genuine error for an object with more than one top-level key', () => {
    const body = Buffer.from(JSON.stringify({ a: 1, b: 2 }), 'utf8');
    const frame = new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
    expect(() => decodeBroadcastMessage(new ByteReader(frame))).toThrow(/expected exactly one top-level key/i);
  });
});

describe('decodeBroadcastMessage via FrameStream', () => {
  it('decodes a handshake immediately followed by an update, coalesced in one push', () => {
    const handshakeHex =
      '000000001e6c417ab6744c87b4aafb7ad22989760000001200420072006f0061006400630061007300748457';
    const updateHex =
      '0000005f7b22656e67696e652e747261636b2e6368616e676564223a7b22646174616261736555756964223a2238366266333430342d626566362d343135642d623432652d636666396366316263643239222c22747261636b4964223a223132227d7d';
    const buffer = Buffer.concat([Buffer.from(handshakeHex, 'hex'), Buffer.from(updateHex, 'hex')]);

    const stream = new FrameStream(decodeBroadcastMessage);
    const messages = stream.push(buffer);

    expect(stream.pendingBytes).toBe(0);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.kind).toBe('connect');
    expect(messages[1]?.kind).toBe('update');
  });

  it('reassembles a real update that arrived split across three separate TCP segments', () => {
    // Real capture: a single 96-byte-body update arrived as 36 + 36 + 28
    // bytes across three TCP segments, not aligned to the frame boundary.
    const segment1 = '000000607b22656e67696e652e747261636b2e6368616e676564223a7b22646174616261';
    const segment2 = '736555756964223a2238663135333734352d626131332d346565642d396532362d336264';
    const segment3 = '653565376237346664222c22747261636b4964223a22363137227d7d';

    const stream = new FrameStream(decodeBroadcastMessage);
    expect(stream.push(Buffer.from(segment1, 'hex'))).toHaveLength(0);
    expect(stream.push(Buffer.from(segment2, 'hex'))).toHaveLength(0);
    const messages = stream.push(Buffer.from(segment3, 'hex'));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({
      kind: 'update',
      key: 'engine.track.changed',
      value: { databaseUuid: '8f153745-ba13-4eed-9e26-3bde5e7b74fd', trackId: '617' },
    });
    expect(stream.pendingBytes).toBe(0);
  });
});
