import { ByteReader, ByteWriter } from './codec.js';
import { MessageType } from './constants.js';
import { DeviceId } from './device-id.js';

/**
 * Directory is the service every StageLinq connection bootstraps through:
 * the port advertised in a Discovery frame is Directory's port, and
 * Directory's whole job is answering "what else do you offer" with a
 * `ServiceAnnouncement` per available service (StateMap, FileTransfer,
 * BeatInfo, ...). It lives in `core` rather than `src/services/` because,
 * unlike those, it isn't optional: core's connection/role-negotiation
 * logic depends on it to bootstrap any connection at all.
 */

/** One entry in a Directory service list. */
export interface DirectoryServiceAnnouncement {
  deviceId: DeviceId;
  serviceName: string;
  port: number;
}

/** A Directory frame as decoded off the wire — either half of the exchange. */
export type DirectoryMessage =
  | { kind: 'request'; deviceId: DeviceId }
  | { kind: 'announcement'; announcement: DirectoryServiceAnnouncement };

/** The opening frame a Directory client sends to request a peer's service list. */
export function encodeDirectoryRequest(deviceId: DeviceId): Buffer {
  return new ByteWriter().writeUInt32(MessageType.ServicesRequest).writeBytes(deviceId.toBuffer()).toBuffer();
}

/** One `ServiceAnnouncement` entry, as sent by a Directory responder. */
export function encodeServiceAnnouncement(announcement: DirectoryServiceAnnouncement): Buffer {
  return new ByteWriter()
    .writeUInt32(MessageType.ServiceAnnouncement)
    .writeBytes(announcement.deviceId.toBuffer())
    .writeNetworkString(announcement.serviceName)
    .writeUInt16(announcement.port)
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
    default:
      throw new UnknownDirectoryMessageError(messageType);
  }
}
