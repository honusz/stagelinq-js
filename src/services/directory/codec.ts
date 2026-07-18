import { ByteReader, ByteWriter } from '../../core/codec.js';
import { MessageType } from '../../core/constants.js';
import { DeviceId } from '../../core/device-id.js';
import type { RegisteredService } from '../../core/service-registry.js';

/**
 * Directory is the service every StageLinq connection bootstraps through:
 * the port advertised in a Discovery frame is Directory's port, and
 * Directory's whole job is answering "what else do you offer" with a
 * `ServiceAnnouncement` per available service (StateMap, FileTransfer,
 * BeatInfo, ...). Structurally it's a service like any other — it just
 * happens to be the one every connection bootstraps through — so it lives
 * under `src/services/directory/` rather than `core`, same as the rest.
 */

/** One entry in a Directory service list: a {@link RegisteredService} attributed to whoever announced it. */
export interface DirectoryServiceAnnouncement extends RegisteredService {
  deviceId: DeviceId;
}

/**
 * A keepalive multiplexed onto an open Directory connection (not a
 * separate service — see {@link MessageType.TimeAlive}, and
 * `docs/PROTOCOL.md`'s "TimeAlive keepalive" section for the full
 * derivation of the fields below).
 *
 * `subjectId` is the device this message is "about": on an unsolicited
 * ping it's the sender introducing itself (and `senderId` is the
 * all-zero id, since the sender doesn't know who it's talking to yet);
 * on a reply it's the *peer's* id echoed back, with `senderId` set to
 * the replier's own id. `value` is kept as raw bytes rather than
 * interpreted as a specific number — real traffic suggests it may be a
 * little-endian counter (endianness inconsistent with the rest of this
 * protocol), and a reply must echo it back unchanged rather than zero it.
 */
export interface TimeAlivePing {
  subjectId: DeviceId;
  senderId: DeviceId;
  value: Buffer;
}

/** A Directory frame as decoded off the wire. */
export type DirectoryMessage =
  | { kind: 'request'; deviceId: DeviceId }
  | { kind: 'announcement'; announcement: DirectoryServiceAnnouncement }
  | { kind: 'timeAlive'; ping: TimeAlivePing };

/**
 * A bare self-introduction: "here's my deviceId." There's no separate
 * "ask" message in this protocol — see `docs/PROTOCOL.md`'s "There is no
 * request/response pair" section for the full derivation. In short: this
 * exact frame shape is sent either proactively (whoever dials, before
 * they have anything to reply with) or reactively (whoever's dialed,
 * as the lead-in to their own reply — see `encodeServiceAnnouncement`,
 * sent right after with zero or more entries). Decoded as `kind:
 * 'request'` because on the receiving end, seeing it arrive unprompted is
 * indistinguishable from "a peer wants my list" — but it's really just
 * self-introduction, performed by whoever moves first.
 */
export function encodeDirectoryRequest(deviceId: DeviceId): Buffer {
  return new ByteWriter().writeUInt32(MessageType.ServicesRequest).writeBytes(deviceId.toBuffer()).toBuffer();
}

/**
 * One `ServiceAnnouncement` entry: one service being reported. Sent zero
 * or more times right after a self-introduction frame ({@link
 * encodeDirectoryRequest}) — see that doc comment, or `docs/PROTOCOL.md`,
 * for why there's no separately-shaped "reply" message.
 */
export function encodeServiceAnnouncement(announcement: DirectoryServiceAnnouncement): Buffer {
  return new ByteWriter()
    .writeUInt32(MessageType.ServiceAnnouncement)
    .writeBytes(announcement.deviceId.toBuffer())
    .writeNetworkString(announcement.serviceName)
    .writeUInt16(announcement.port)
    .toBuffer();
}

/** A TimeAlive ping or reply. `value` must be exactly 8 bytes. */
export function encodeTimeAlivePing(ping: TimeAlivePing): Buffer {
  if (ping.value.length !== 8) {
    throw new RangeError(`TimeAlive value must be exactly 8 bytes, got ${ping.value.length}`);
  }
  return new ByteWriter()
    .writeUInt32(MessageType.TimeAlive)
    .writeBytes(ping.subjectId.toBuffer())
    .writeBytes(ping.senderId.toBuffer())
    .writeBytes(ping.value)
    .toBuffer();
}

/** Thrown when a Directory frame's leading message type isn't recognized. */
export class UnknownDirectoryMessageError extends Error {
  readonly messageType: number;

  constructor(messageType: number) {
    super(`Unknown Directory message type: 0x${messageType.toString(16).padStart(8, '0')}`);
    this.messageType = messageType;
  }
}

/**
 * Decodes exactly one Directory frame from `reader`.
 *
 * Meant to be used as a {@link FrameDecoder} with `FrameStream`: on
 * incomplete data, the underlying `ByteReader` throws `RangeError`, which
 * `FrameStream` treats as "wait for more bytes." A well-formed-but-
 * unrecognized message type throws `UnknownDirectoryMessageError` instead,
 * which is a real protocol error and propagates immediately rather than
 * stalling forever waiting for bytes that will never make it valid.
 */
export function decodeDirectoryMessage(reader: ByteReader): DirectoryMessage {
  const messageType = reader.readUInt32();
  const deviceId = DeviceId.fromBuffer(reader.readBytes(16));

  switch (messageType) {
    case MessageType.ServicesRequest:
      return { kind: 'request', deviceId };
    case MessageType.ServiceAnnouncement: {
      const serviceName = reader.readNetworkString();
      const port = reader.readUInt16();
      return { kind: 'announcement', announcement: { deviceId, serviceName, port } };
    }
    case MessageType.TimeAlive: {
      const senderId = DeviceId.fromBuffer(reader.readBytes(16));
      const value = reader.readBytes(8);
      return { kind: 'timeAlive', ping: { subjectId: deviceId, senderId, value } };
    }
    default:
      throw new UnknownDirectoryMessageError(messageType);
  }
}
