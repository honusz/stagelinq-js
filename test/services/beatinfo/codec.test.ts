import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeBeatInfoMessage,
  encodeBeatInfoConnect,
  encodeBeatInfoMessage,
  encodeBeatInfoStart,
} from '../../../src/services/beatinfo/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// All hex fixtures below are lifted byte-for-byte from a real BeatInfo
// capture ("BeatInfo-Capture-Example.pcapng"): a player dialing into
// software's BeatInfo port, being told to start, then streaming real
// beat-clock updates for two decks (one playing, one idle).

describe('decodeBeatInfoMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('4be141125ead4848a07db37ca8a7220e', 'hex'));

  it('decodes a real captured handshake as a connect message', () => {
    const hex = '000000004be141125ead4848a07db37ca8a7220e0000001000420065006100740049006e0066006f8a65';
    const message = decodeBeatInfoMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0x8a65 });
  });

  it('round-trips a handshake we encode ourselves', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeBeatInfoConnect(deviceId, 54321));
    expect(decodeBeatInfoMessage(reader)).toEqual({ kind: 'connect', deviceId, port: 54321 });
  });

  it('does not mistake a same-shaped message for a different service as its own handshake', () => {
    // Real StateMap traffic uses the exact same handshake shape with a
    // different service name — a good stand-in for "starts like a
    // handshake, isn't ours", same disambiguation StateMap's own codec
    // tests check in the other direction.
    const bogus = new ByteWriter()
      .writeUInt32(0)
      .writeBytes(DeviceId.random().toBuffer())
      .writeNetworkString('StateMap')
      .writeUInt16(1)
      .toBuffer();

    let result: unknown;
    try {
      result = decodeBeatInfoMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });
});

describe('decodeBeatInfoMessage: start', () => {
  it('decodes the real captured start command', () => {
    const hex = '0000000400000000';
    const message = decodeBeatInfoMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'start' });
  });

  it('round-trips a start command we encode ourselves', () => {
    const reader = new ByteReader(encodeBeatInfoStart());
    expect(decodeBeatInfoMessage(reader)).toEqual({ kind: 'start' });
  });
});

describe('decodeBeatInfoMessage: beat', () => {
  it('decodes a real captured beat message for two decks, one playing and one idle', () => {
    const hex =
      '000000500000000200000028fc5b39eb00000002402eb53699887ae1408c35a6eb415ad8405f8e516d99999700000000000000000000000000000000405e89ba280000014113ff4467cc55d20000000000000000';
    const message = decodeBeatInfoMessage(new ByteReader(Buffer.from(hex, 'hex')));

    expect(message.kind).toBe('beat');
    if (message.kind !== 'beat') throw new Error('unreachable');
    expect(message.id).toBe(2);
    expect(message.clock).toBe(176032528875n);
    expect(message.decks).toHaveLength(2);
    expect(message.decks[0]?.beat).toBeCloseTo(15.353932187948375, 9);
    expect(message.decks[0]?.totalBeats).toBeCloseTo(902.7065034013604, 9);
    expect(message.decks[0]?.bpm).toBeCloseTo(126.22371997833248, 9);
    expect(message.decks[0]?.samplePosition).toBeCloseTo(327633.10136541456, 5);
    // Deck 2 is idle in this capture: no accumulated beats, but still has a loaded tempo.
    expect(message.decks[1]).toEqual({
      beat: 0,
      totalBeats: 0,
      bpm: 122.15198707580568,
      samplePosition: 0,
    });
  });

  it('round-trips a beat message we encode ourselves, for an arbitrary deck count', () => {
    const decks = [
      { beat: 3.5, totalBeats: 128, bpm: 128, samplePosition: 44100 },
      { beat: 0, totalBeats: 0, bpm: 120, samplePosition: 0 },
      { beat: 12.25, totalBeats: 512, bpm: 174, samplePosition: 987654 },
      { beat: 1, totalBeats: 64, bpm: 90, samplePosition: 22050 },
    ];
    const reader = new ByteReader(encodeBeatInfoMessage(2, 123456789012345n, decks));
    expect(decodeBeatInfoMessage(reader)).toEqual({ kind: 'beat', id: 2, clock: 123456789012345n, decks });
  });

  it('round-trips a beat message with zero decks', () => {
    const reader = new ByteReader(encodeBeatInfoMessage(2, 1n, []));
    expect(decodeBeatInfoMessage(reader)).toEqual({ kind: 'beat', id: 2, clock: 1n, decks: [] });
  });
});

describe('decodeBeatInfoMessage via FrameStream', () => {
  it('decodes a handshake immediately followed by a start command and a beat message, coalesced in one push', () => {
    const handshakeHex = '000000004be141125ead4848a07db37ca8a7220e0000001000420065006100740049006e0066006f8a65';
    const startHex = '0000000400000000';
    const beatHex =
      '000000500000000200000028fc5b39eb00000002402eb53699887ae1408c35a6eb415ad8405f8e516d99999700000000000000000000000000000000405e89ba280000014113ff4467cc55d20000000000000000';
    const buffer = Buffer.concat([Buffer.from(handshakeHex, 'hex'), Buffer.from(startHex, 'hex'), Buffer.from(beatHex, 'hex')]);

    const stream = new FrameStream(decodeBeatInfoMessage);
    const messages = stream.push(buffer);

    expect(stream.pendingBytes).toBe(0);
    expect(messages).toHaveLength(3);
    expect(messages[0]?.kind).toBe('connect');
    expect(messages[1]).toEqual({ kind: 'start' });
    expect(messages[2]?.kind).toBe('beat');
  });

  it('still decodes correctly when a beat message arrives split across many small reads', () => {
    const beatHex =
      '000000500000000200000028fc5b39eb00000002402eb53699887ae1408c35a6eb415ad8405f8e516d99999700000000000000000000000000000000405e89ba280000014113ff4467cc55d20000000000000000';
    const buffer = Buffer.from(beatHex, 'hex');
    const stream = new FrameStream(decodeBeatInfoMessage);
    const collected = [];
    for (let i = 0; i < buffer.length; i += 7) {
      collected.push(...stream.push(buffer.subarray(i, i + 7)));
    }
    expect(collected).toHaveLength(1);
    expect(stream.pendingBytes).toBe(0);
  });
});
