import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeTimeSyncMessage,
  encodeTimeSyncConnect,
  encodeTimeSyncPing,
  encodeTimeSyncPong,
} from '../../../src/services/timesync/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// All hex fixtures below are lifted byte-for-byte from two real captures of
// two SC6000 players synced to TimeCode software
// ("Timesync-Timecode-2x_SC600.pcapng" and its 95-second-longer sibling): a
// player dialing into TimeCode's TimeSync port, then exchanging ping/pong
// pairs roughly 8 times/second for the rest of the capture.

describe('decodeTimeSyncMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('1e6c417ab6744c87b4aafb7ad2298976', 'hex'));

  it('decodes a real captured handshake as a connect message', () => {
    const hex =
      '000000001e6c417ab6744c87b4aafb7ad22989760000002600540069006d006500530079006e006300680072006f006e0069007a006100740069006f006ed497';
    const message = decodeTimeSyncMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0xd497 });
  });

  it('round-trips a handshake we encode ourselves', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeTimeSyncConnect(deviceId, 54321));
    expect(decodeTimeSyncMessage(reader)).toEqual({ kind: 'connect', deviceId, port: 54321 });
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
      result = decodeTimeSyncMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });
});

describe('decodeTimeSyncMessage: ping', () => {
  it('decodes a real captured ping', () => {
    const hex = '0000000c000000010000c699f2d5d8a0';
    const message = decodeTimeSyncMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'ping', clock: 218364506396832n });
  });

  it('round-trips a ping we encode ourselves', () => {
    const reader = new ByteReader(encodeTimeSyncPing(123456789012345n));
    expect(decodeTimeSyncMessage(reader)).toEqual({ kind: 'ping', clock: 123456789012345n });
  });
});

describe('decodeTimeSyncMessage: pong', () => {
  it('decodes a real captured pong, echoing the preceding ping\'s clock value', () => {
    const hex = '00000014000000020000c699f2d5d8a0171faaae80f5d9c0';
    const message = decodeTimeSyncMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'pong', echoedClock: 218364506396832n, epoch: 1666238053615000000n });
  });

  it('round-trips a pong we encode ourselves', () => {
    const reader = new ByteReader(encodeTimeSyncPong(111n, 222n));
    expect(decodeTimeSyncMessage(reader)).toEqual({ kind: 'pong', echoedClock: 111n, epoch: 222n });
  });
});

describe('decodeTimeSyncMessage: unrecognized message type', () => {
  it('throws a genuine (non-RangeError) error rather than silently misparsing', () => {
    const body = new ByteWriter().writeUInt32(99).writeUInt64(1n).toBuffer();
    const frame = new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
    expect(() => decodeTimeSyncMessage(new ByteReader(frame))).toThrow(/unrecognized message type/i);
  });
});

describe('decodeTimeSyncMessage via FrameStream', () => {
  it('decodes a handshake immediately followed by a ping and a pong, coalesced in one push', () => {
    const handshakeHex =
      '000000001e6c417ab6744c87b4aafb7ad22989760000002600540069006d006500530079006e006300680072006f006e0069007a006100740069006f006ed497';
    const pingHex = '0000000c000000010000c699f2d5d8a0';
    const pongHex = '00000014000000020000c699f2d5d8a0171faaae80f5d9c0';
    const buffer = Buffer.concat([Buffer.from(handshakeHex, 'hex'), Buffer.from(pingHex, 'hex'), Buffer.from(pongHex, 'hex')]);

    const stream = new FrameStream(decodeTimeSyncMessage);
    const messages = stream.push(buffer);

    expect(stream.pendingBytes).toBe(0);
    expect(messages).toHaveLength(3);
    expect(messages[0]?.kind).toBe('connect');
    expect(messages[1]).toEqual({ kind: 'ping', clock: 218364506396832n });
    expect(messages[2]).toEqual({ kind: 'pong', echoedClock: 218364506396832n, epoch: 1666238053615000000n });
  });

  it('still decodes correctly when a pong arrives split across many small reads', () => {
    const pongHex = '00000014000000020000c699f2d5d8a0171faaae80f5d9c0';
    const buffer = Buffer.from(pongHex, 'hex');
    const stream = new FrameStream(decodeTimeSyncMessage);
    const collected = [];
    for (let i = 0; i < buffer.length; i += 5) {
      collected.push(...stream.push(buffer.subarray(i, i + 5)));
    }
    expect(collected).toHaveLength(1);
    expect(stream.pendingBytes).toBe(0);
  });
});
