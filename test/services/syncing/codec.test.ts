import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  decodeSyncingMessage,
  encodeSyncingBurstStart,
  encodeSyncingConnect,
  encodeSyncingHandoffAck,
  encodeSyncingUpdate,
} from '../../../src/services/syncing/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// All hex fixtures below are lifted byte-for-byte from
// "fw5_0_3-player-player-Syncing_w_Statemap.pcapng": a 314-second capture
// of two SC6000 players, deliberately captured alongside StateMap traffic
// on the same session so the two could be correlated — that correlation
// (matching `DeckIsMaster`/`CurrentBPM` transitions against Syncing burst
// starts) is what confirmed the field meanings asserted below.

describe('decodeSyncingMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('1e6c417ab6744c87b4aafb7ad2298976', 'hex'));

  it('decodes a real captured handshake as a connect message', () => {
    const hex = '000000001e6c417ab6744c87b4aafb7ad22989760000000e00530079006e00630069006e006796f1';
    const message = decodeSyncingMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0x96f1 });
  });

  it('round-trips a handshake we encode ourselves', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeSyncingConnect(deviceId, 54321));
    expect(decodeSyncingMessage(reader)).toEqual({ kind: 'connect', deviceId, port: 54321 });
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
      result = decodeSyncingMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });
});

describe('decodeSyncingMessage: update', () => {
  it('decodes a real captured burst-start update (type 6)', () => {
    const hex = '0000001c000000060000003e63871c48400582bca6ea24004061e8eb80000000';
    const message = decodeSyncingMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message.kind).toBe('update');
    if (message.kind !== 'update') throw new Error('unreachable');
    expect(message.burstStart).toBe(true);
    expect(message.clock).toBe(267957771336n);
    expect(message.beat).toBeCloseTo(2.688836387653737, 9);
    expect(message.bpm).toBeCloseTo(143.27874755859375, 9);
  });

  it('decodes a real captured ordinary update (type 4), bpm matching the same capture\'s StateMap CurrentBPM exactly', () => {
    const hex = '0000001c000000040000003e6acac89d4007d6c6c9797c004061e8eb80000000';
    const message = decodeSyncingMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message.kind).toBe('update');
    if (message.kind !== 'update') throw new Error('unreachable');
    expect(message.burstStart).toBe(false);
    expect(message.clock).toBe(268079646877n);
    expect(message.beat).toBeCloseTo(2.9798713436316575, 9);
    expect(message.bpm).toBeCloseTo(143.27874755859375, 9);
  });

  it('round-trips an ordinary update we encode ourselves', () => {
    const reader = new ByteReader(encodeSyncingUpdate(123456789n, 3.5, 128));
    expect(decodeSyncingMessage(reader)).toEqual({ kind: 'update', burstStart: false, clock: 123456789n, beat: 3.5, bpm: 128 });
  });

  it('round-trips a burst-start update we encode ourselves', () => {
    const reader = new ByteReader(encodeSyncingBurstStart(1n, 0, 174));
    expect(decodeSyncingMessage(reader)).toEqual({ kind: 'update', burstStart: true, clock: 1n, beat: 0, bpm: 174 });
  });
});

describe('decodeSyncingMessage: handoffAck', () => {
  it('decodes a real captured handoff acknowledgment', () => {
    const hex = '0000000400000005';
    const message = decodeSyncingMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'handoffAck' });
  });

  it('round-trips a handoff acknowledgment we encode ourselves', () => {
    const reader = new ByteReader(encodeSyncingHandoffAck());
    expect(decodeSyncingMessage(reader)).toEqual({ kind: 'handoffAck' });
  });
});

describe('decodeSyncingMessage: unknown message types', () => {
  it('decodes a real captured type-7 message as unknown rather than guessing its shape', () => {
    const hex = '0000000e0000000700000058d1977f290002';
    const message = decodeSyncingMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message.kind).toBe('unknown');
    if (message.kind !== 'unknown') throw new Error('unreachable');
    expect(message.type).toBe(7);
    expect(message.body.toString('hex')).toBe('00000058d1977f290002');
  });

  it('decodes an arbitrary unrecognized type the same way, preserving the raw body', () => {
    const body = new ByteWriter().writeUInt32(99).writeBytes(Buffer.from([0xde, 0xad, 0xbe, 0xef])).toBuffer();
    const frame = new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
    const message = decodeSyncingMessage(new ByteReader(frame));
    expect(message).toEqual({ kind: 'unknown', type: 99, body: Buffer.from([0xde, 0xad, 0xbe, 0xef]) });
  });
});

describe('decodeSyncingMessage via FrameStream', () => {
  it('decodes a handshake immediately followed by a burst-start pair, coalesced in one push', () => {
    const handshakeHex = '000000001e6c417ab6744c87b4aafb7ad22989760000000e00530079006e00630069006e006796f1';
    const burstStartHex = '0000001c000000060000003e63871c48400582bca6ea24004061e8eb80000000';
    const updateHex = '0000001c000000040000003e63871c48400582bca6ea24004061e8eb80000000';
    const buffer = Buffer.concat([
      Buffer.from(handshakeHex, 'hex'),
      Buffer.from(burstStartHex, 'hex'),
      Buffer.from(updateHex, 'hex'),
    ]);

    const stream = new FrameStream(decodeSyncingMessage);
    const messages = stream.push(buffer);

    expect(stream.pendingBytes).toBe(0);
    expect(messages).toHaveLength(3);
    expect(messages[0]?.kind).toBe('connect');
    expect(messages[1]).toMatchObject({ kind: 'update', burstStart: true });
    expect(messages[2]).toMatchObject({ kind: 'update', burstStart: false });
  });

  it('still decodes correctly when an update arrives split across many small reads', () => {
    const hex = '0000001c000000040000003e6acac89d4007d6c6c9797c004061e8eb80000000';
    const buffer = Buffer.from(hex, 'hex');
    const stream = new FrameStream(decodeSyncingMessage);
    const collected = [];
    for (let i = 0; i < buffer.length; i += 5) {
      collected.push(...stream.push(buffer.subarray(i, i + 5)));
    }
    expect(collected).toHaveLength(1);
    expect(stream.pendingBytes).toBe(0);
  });
});
