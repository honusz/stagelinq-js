import { describe, expect, it } from 'vitest';
import { ByteReader } from '../../../src/core/codec.js';
import { DeviceId } from '../../../src/core/device-id.js';
import {
  UnknownDirectoryMessageError,
  decodeDirectoryMessage,
  encodeDirectoryRequest,
  encodeServiceAnnouncement,
  encodeTimeAlivePing,
} from '../../../src/services/directory/codec.js';
import { FrameStream } from '../../../src/core/frame-stream.js';

// A real Directory response captured from an SC6000, containing the
// request-ack header followed by six coalesced ServiceAnnouncement
// entries — see the "Directory / service discovery" discussion for how
// this was captured and manually verified byte-for-byte.
const CAPTURED_RESPONSE_HEX =
  '000000024be141125ead4848a07db37ca8a7220e000000004be141125ead4848a07db37ca8a7220e0000001000530074006100740065' +
  '004d00610070af15000000004be141125ead4848a07db37ca8a7220e0000001200420072006f0061006400630061007300749c590000' +
  '00004be141125ead4848a07db37ca8a7220e0000000e00530079006e00630069006e00679195000000004be141125ead4848a07db37c' +
  'a8a7220e0000002600540069006d006500530079006e006300680072006f006e0069007a006100740069006f006eac95000000004be1' +
  '41125ead4848a07db37ca8a7220e0000001000420065006100740049006e0066006f8e37000000004be141125ead4848a07db37ca8a7' +
  '220e0000001800460069006c0065005400720061006e0073006600650072ac0d';

const CAPTURED_DEVICE_ID = DeviceId.fromBuffer(Buffer.from('4be141125ead4848a07db37ca8a7220e', 'hex').subarray(0, 16));

describe('decodeDirectoryMessage against a real captured response', () => {
  const buffer = Buffer.from(CAPTURED_RESPONSE_HEX, 'hex');

  it('decodes the leading request-ack header', () => {
    const reader = new ByteReader(buffer);
    const message = decodeDirectoryMessage(reader);
    expect(message).toEqual({ kind: 'request', deviceId: CAPTURED_DEVICE_ID });
  });

  it('decodes all six announcements with the right names and ports, consuming every byte', () => {
    const stream = new FrameStream(decodeDirectoryMessage);
    const messages = stream.push(buffer);

    expect(messages).toHaveLength(7); // 1 request-ack header + 6 announcements
    expect(stream.pendingBytes).toBe(0);

    const announcements = messages
      .filter((m) => m.kind === 'announcement')
      .map((m) => (m.kind === 'announcement' ? m.announcement : null));

    expect(announcements).toEqual([
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'StateMap', port: 44821 },
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'Broadcast', port: 40025 },
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'Syncing', port: 37269 },
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'TimeSynchronization', port: 44181 },
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'BeatInfo', port: 36407 },
      { deviceId: CAPTURED_DEVICE_ID, serviceName: 'FileTransfer', port: 44045 },
    ]);
  });

  it('still decodes correctly when the capture arrives split across many small reads', () => {
    const stream = new FrameStream(decodeDirectoryMessage);
    const collected = [];
    for (let i = 0; i < buffer.length; i += 7) {
      collected.push(...stream.push(buffer.subarray(i, i + 7)));
    }
    expect(collected).toHaveLength(7);
    expect(stream.pendingBytes).toBe(0);
  });
});

describe('encodeDirectoryRequest / encodeServiceAnnouncement round-trip', () => {
  it('round-trips a request frame', () => {
    const deviceId = DeviceId.random();
    const reader = new ByteReader(encodeDirectoryRequest(deviceId));
    expect(decodeDirectoryMessage(reader)).toEqual({ kind: 'request', deviceId });
  });

  it('round-trips a service announcement', () => {
    const announcement = { deviceId: DeviceId.random(), serviceName: 'StateMap', port: 12345 };
    const reader = new ByteReader(encodeServiceAnnouncement(announcement));
    expect(decodeDirectoryMessage(reader)).toEqual({ kind: 'announcement', announcement });
  });
});

// Captured on a Directory connection between a host (.10) and three
// peers: two SC6000s and an X1800 mixer, showing the TimeAlive keepalive
// (message type 0x01) multiplexed onto the same connection.
describe('decodeDirectoryMessage against captured TimeAlive traffic', () => {
  const ZERO_ID = DeviceId.fromBuffer(Buffer.alloc(16));

  it('decodes an unsolicited hello (sender id all-zero, value all-zero)', () => {
    const hex = '00000001ffffffff91064a1c9bba88b4be19a3d1000000000000000000000000000000000000000000000000';
    const message = decodeDirectoryMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'timeAlive',
      ping: {
        subjectId: DeviceId.fromUuid('ffffffff-9106-4a1c-9bba-88b4be19a3d1'),
        senderId: ZERO_ID,
        value: Buffer.alloc(8),
      },
    });
  });

  it('decodes a reply (subject echoed, sender is the replier, value all-zero)', () => {
    const hex = '00000001ffffffff91064a1c9bba88b4be19a3d13d3dbbdd0c9e496c9fced2518ed2412a0000000000000000';
    const message = decodeDirectoryMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'timeAlive',
      ping: {
        subjectId: DeviceId.fromUuid('ffffffff-9106-4a1c-9bba-88b4be19a3d1'),
        senderId: DeviceId.fromUuid('3d3dbbdd-0c9e-496c-9fce-d2518ed2412a'),
        value: Buffer.alloc(8),
      },
    });
  });

  it('decodes the mixer\'s periodic ping carrying a non-zero value', () => {
    const hex = '000000010000000000000000800000059501ab6f00000000000000000000000000000000fba4600800000000';
    const message = decodeDirectoryMessage(new ByteReader(Buffer.from(hex, 'hex')));
    expect(message).toEqual({
      kind: 'timeAlive',
      ping: {
        subjectId: DeviceId.fromUuid('00000000-0000-0000-8000-00059501ab6f'),
        senderId: ZERO_ID,
        value: Buffer.from('fba4600800000000', 'hex'),
      },
    });
  });
});

describe('encodeTimeAlivePing', () => {
  it('round-trips a ping', () => {
    const ping = { subjectId: DeviceId.random(), senderId: DeviceId.random(), value: Buffer.alloc(8, 0x42) };
    const reader = new ByteReader(encodeTimeAlivePing(ping));
    expect(decodeDirectoryMessage(reader)).toEqual({ kind: 'timeAlive', ping });
  });

  it('rejects a value that is not exactly 8 bytes', () => {
    const ping = { subjectId: DeviceId.random(), senderId: DeviceId.random(), value: Buffer.alloc(4) };
    expect(() => encodeTimeAlivePing(ping)).toThrow(RangeError);
  });
});

describe('decodeDirectoryMessage error handling', () => {
  it('throws UnknownDirectoryMessageError for an unrecognized message type', () => {
    const bogus = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x99]), Buffer.alloc(16)]);
    const reader = new ByteReader(bogus);
    expect(() => decodeDirectoryMessage(reader)).toThrow(UnknownDirectoryMessageError);
  });

  it('lets FrameStream propagate UnknownDirectoryMessageError rather than stalling', () => {
    const stream = new FrameStream(decodeDirectoryMessage);
    const bogus = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x99]), Buffer.alloc(16)]);
    expect(() => stream.push(bogus)).toThrow(UnknownDirectoryMessageError);
  });
});
