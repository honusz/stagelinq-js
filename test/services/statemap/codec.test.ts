import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  InvalidStateMapMagicError,
  UnknownStateMapCommandError,
  decodeStateMapMessage,
  encodeStateMapConnect,
  encodeStateMapRequest,
  encodeStateMapResponse,
} from '../../../src/services/statemap/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// All hex fixtures below are lifted byte-for-byte from a real StateMap
// capture between two players ("player-player-statemap-sample.pcapng") —
// see the codec's doc comments for how the framing was derived from it.

describe('decodeStateMapMessage against real captured traffic', () => {
  it('decodes a request (subscribe) message, ignoring its trailing minIntervalMs field — this real capture used 0xFFFFFFFF, since confirmed to be an invalid interval a real device silently drops rather than something this decoder needs to validate (see docs/PROTOCOL.md, "StateMap: minimum update interval")', () => {
    const hex =
      '0000004a736d6161000007d20000003a002f0045006e00670069006e0065002f004400650063006b0031002f0054007200610063006b002f0054007200610063006b004e0061006d0065ffffffff';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'request', name: '/Engine/Deck1/Track/TrackName' });
  });

  it('decodes a response carrying a boolean-shaped value', () => {
    const hex =
      '0000006e736d6161000000000000002e002f0045006e00670069006e0065002f004400650063006b0031002f0050006c006100790053007400610074006500000030007b0022007300740061007400650022003a00660061006c00730065002c002200740079007000650022003a0031007d';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'response',
      name: '/Engine/Deck1/PlayState',
      json: '{"state":false,"type":1}',
    });
  });

  it('decodes a response carrying a string-shaped value', () => {
    const hex =
      '00000074736d61610000000000000038002f0045006e00670069006e0065002f004400650063006b0031002f0054007200610063006b002f0053006f006e0067004e0061006d00650000002c007b00220073007400720069006e00670022003a00220022002c002200740079007000650022003a0038007d';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'response',
      name: '/Engine/Deck1/Track/SongName',
      json: '{"string":"","type":8}',
    });
  });

  it('decodes a response carrying a number-shaped value with a long fractional part', () => {
    const hex =
      '0000008a736d61610000000000000030002f0045006e00670069006e0065002f004400650063006b0032002f00430075007200720065006e007400420050004d0000004a007b002200740079007000650022003a0030002c002200760061006c007500650022003a003100320030002e00390039003900300038003400340037003200360035003600320035007d';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'response',
      name: '/Engine/Deck2/CurrentBPM',
      json: '{"type":0,"value":120.99908447265625}',
    });
  });

  it('decodes a Push (0x7d1) command the same as a Response — real mixer traffic pushes unsolicited state updates this way', () => {
    // Same bytes as the boolean-response fixture above, with the command
    // field changed from Response (0x00000000) to Push (0x000007d1) — a
    // real capture from an X1800-style mixer sent this for states nobody
    // had subscribed to, distinct from the ordinary Request/Response pair.
    const hex =
      '0000006e736d6161000007d10000002e002f0045006e00670069006e0065002f004400650063006b0031002f0050006c006100790053007400610074006500000030007b0022007300740061007400650022003a00660061006c00730065002c002200740079007000650022003a0031007d';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'response',
      name: '/Engine/Deck1/PlayState',
      json: '{"state":false,"type":1}',
    });
  });

  it('decodes three coalesced responses arriving in a single TCP segment, consuming every byte', () => {
    const hex =
      '0000006e736d6161000000000000002e002f0045006e00670069006e0065002f004400650063006b0031002f0050006c006100790053007400610074006500000030007b0022007300740061007400650022003a00660061006c00730065002c002200740079007000650022003a0031007d00000074736d61610000000000000026002f0045006e00670069006e0065002f004400650063006b0031002f0043006f006c006f00720000003e007b00220063006f006c006f00720022003a00220023006600660032006200380034006500660022002c002200740079007000650022003a00310036007d00000078736d6161000000000000003c002f0045006e00670069006e0065002f004400650063006b0031002f0054007200610063006b002f00430075007200720065006e0074004b006500790000002c007b00220073007400720069006e00670022003a00220022002c002200740079007000650022003a0038007d';
    const buffer = Buffer.from(hex, 'hex');
    const stream = new FrameStream(decodeStateMapMessage);
    const messages = stream.push(buffer);

    expect(messages).toHaveLength(3);
    expect(stream.pendingBytes).toBe(0);
    expect(messages).toEqual([
      { kind: 'response', name: '/Engine/Deck1/PlayState', json: '{"state":false,"type":1}' },
      { kind: 'response', name: '/Engine/Deck1/Color', json: '{"color":"#ff2b84ef","type":16}' },
      { kind: 'response', name: '/Engine/Deck1/Track/CurrentKey', json: '{"string":"","type":8}' },
    ]);
  });

  it('still decodes correctly when a message arrives split across many small reads', () => {
    const hex =
      '00000074736d61610000000000000038002f0045006e00670069006e0065002f004400650063006b0031002f0054007200610063006b002f0053006f006e0067004e0061006d00650000002c007b00220073007400720069006e00670022003a00220022002c002200740079007000650022003a0038007d';
    const buffer = Buffer.from(hex, 'hex');
    const stream = new FrameStream(decodeStateMapMessage);
    const collected = [];
    for (let i = 0; i < buffer.length; i += 7) {
      collected.push(...stream.push(buffer.subarray(i, i + 7)));
    }
    expect(collected).toHaveLength(1);
    expect(stream.pendingBytes).toBe(0);
  });
});

// Captured separately ("statemap-connection.pcapng" and
// "connect_and_services_request-larger.pcapng"): the message a dialer
// sends immediately after opening a StateMap connection, before anything
// else — byte-identical to Directory's own ServiceAnnouncement shape
// (MessageType.ServiceAnnouncement + deviceId + network-string service
// name + uint16), not StateMap's usual length-prefixed "smaa" framing.
describe('decodeStateMapMessage: connection-opening handshake', () => {
  const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('4be141125ead4848a07db37ca8a7220e', 'hex'));

  it('decodes a real captured handshake as a connect message', () => {
    const hex = '000000004be141125ead4848a07db37ca8a7220e0000001000530074006100740065004d00610070c40b';
    const message = decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({ kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0xc40b });
  });

  it('does not recognize a real captured BeatInfo handshake as its own connect message', () => {
    // Confirms the *shape* generalizes across services (this is a real
    // BeatInfo connection from the same peer, same as the StateMap one
    // above except for the service name and port) — but this decoder is
    // StateMap's own, so a handshake for a different service correctly
    // isn't mistaken for one of ours. It's not a valid "smaa" frame either
    // (there's no such frame with a real length of 0), so it throws
    // rather than silently misparsing.
    const hex = '000000004be141125ead4848a07db37ca8a7220e0000001000420065006100740049006e0066006fcf95';
    expect(() => decodeStateMapMessage(new ByteReader(Buffer.from(hex, 'hex')))).toThrow(RangeError);
  });

  it('round-trips a handshake we encode ourselves', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeStateMapConnect(deviceId, 12345));
    expect(decodeStateMapMessage(reader)).toEqual({ kind: 'connect', deviceId, port: 12345 });
  });

  it('does not mistake a same-shaped message for a different service as our own handshake', () => {
    // Real FileTransfer chunk data can legitimately start with four zero
    // bytes too — a leading zero alone must not be enough to commit to
    // the "this is a handshake" interpretation. A message announcing some
    // other service name is a good stand-in for "starts like a handshake,
    // isn't one."
    const bogus = new ByteWriter()
      .writeUInt32(0)
      .writeBytes(DeviceId.random().toBuffer())
      .writeNetworkString('BeatInfo')
      .writeUInt16(1)
      .toBuffer();

    // Not recognized as a connect handshake, so it falls through to the
    // normal length-prefixed path, where it isn't valid either (there's
    // nothing that looks like a real "smaa" body inside it) — the
    // important thing is it doesn't come back mislabeled as 'connect'.
    let result: unknown;
    try {
      result = decodeStateMapMessage(new ByteReader(bogus));
    } catch (error) {
      result = error;
    }
    expect(result).not.toMatchObject({ kind: 'connect' });
  });

  it('lets FrameStream decode a real handshake immediately followed by a normal response, coalesced in one push', () => {
    const handshakeHex = '000000004be141125ead4848a07db37ca8a7220e0000001000530074006100740065004d00610070c40b';
    const responseHex =
      '0000006e736d6161000000000000002e002f0045006e00670069006e0065002f004400650063006b0031002f0050006c006100790053007400610074006500000030007b0022007300740061007400650022003a00660061006c00730065002c002200740079007000650022003a0031007d';
    const buffer = Buffer.concat([Buffer.from(handshakeHex, 'hex'), Buffer.from(responseHex, 'hex')]);

    const stream = new FrameStream(decodeStateMapMessage);
    const messages = stream.push(buffer);

    expect(stream.pendingBytes).toBe(0);
    expect(messages).toEqual([
      { kind: 'connect', deviceId: CAPTURED_DEVICE_ID, port: 0xc40b },
      { kind: 'response', name: '/Engine/Deck1/PlayState', json: '{"state":false,"type":1}' },
    ]);
  });
});

describe('encodeStateMapRequest / encodeStateMapResponse round-trip', () => {
  it('round-trips a request', () => {
    const reader = new ByteReader(encodeStateMapRequest('/Engine/Deck1/Play'));
    expect(decodeStateMapMessage(reader)).toEqual({ kind: 'request', name: '/Engine/Deck1/Play' });
  });

  it('defaults minIntervalMs to 0 — no minimum, push on every change, matching prior unconditional behavior', () => {
    const buffer = encodeStateMapRequest('/Engine/Deck1/Play');
    expect(buffer.readUInt32BE(buffer.length - 4)).toBe(0);
  });

  it('encodes an explicit minIntervalMs into the request\'s trailing field — confirmed against real hardware to throttle push frequency (see docs/PROTOCOL.md, "StateMap: minimum update interval")', () => {
    const buffer = encodeStateMapRequest('/Engine/Deck1/Play', 1000);
    expect(buffer.readUInt32BE(buffer.length - 4)).toBe(1000);
    // decodeStateMapMessage doesn't expose this field for a request (only
    // the encoder writes it, nothing currently reads it back) — still
    // decodes normally regardless of what's in that slot.
    expect(decodeStateMapMessage(new ByteReader(buffer))).toEqual({ kind: 'request', name: '/Engine/Deck1/Play' });
  });

  it('round-trips a response with a value', () => {
    const json = '{"state":true,"type":1}';
    const reader = new ByteReader(encodeStateMapResponse('/Engine/Deck1/Play', json));
    expect(decodeStateMapMessage(reader)).toEqual({ kind: 'response', name: '/Engine/Deck1/Play', json });
  });

  it('round-trips a rejected response (json: null) — not something seen in a capture, but a real wire case', () => {
    const reader = new ByteReader(encodeStateMapResponse('/Engine/Deck5/Play', null));
    expect(decodeStateMapMessage(reader)).toEqual({ kind: 'response', name: '/Engine/Deck5/Play', json: null });
  });

  it('round-trips a response with an empty-string value, distinct from a rejected one', () => {
    const reader = new ByteReader(encodeStateMapResponse('/Engine/Deck1/Track/SongName', ''));
    expect(decodeStateMapMessage(reader)).toEqual({
      kind: 'response',
      name: '/Engine/Deck1/Track/SongName',
      json: '',
    });
  });
});

describe('decodeStateMapMessage error handling', () => {
  it('throws InvalidStateMapMagicError when the magic is wrong', () => {
    const bogus = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x04]), Buffer.from('xxxx', 'ascii')]);
    expect(() => decodeStateMapMessage(new ByteReader(bogus))).toThrow(InvalidStateMapMagicError);
  });

  it('throws UnknownStateMapCommandError for an unrecognized command', () => {
    const body = Buffer.concat([
      Buffer.from('smaa', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x99]), // bogus command
      Buffer.from([0x00, 0x00, 0x00, 0x00]), // empty name
      Buffer.from([0xff, 0xff, 0xff, 0xff]),
    ]);
    const framed = Buffer.concat([Buffer.alloc(4), body]);
    framed.writeUInt32BE(body.length, 0);
    expect(() => decodeStateMapMessage(new ByteReader(framed))).toThrow(UnknownStateMapCommandError);
  });

  it('lets FrameStream propagate a real protocol error rather than stalling', () => {
    const bogus = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x04]), Buffer.from('xxxx', 'ascii')]);
    const stream = new FrameStream(decodeStateMapMessage);
    expect(() => stream.push(bogus)).toThrow(InvalidStateMapMagicError);
  });
});
