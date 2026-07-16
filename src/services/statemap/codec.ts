import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** 4-byte ASCII magic that opens every StateMap message body. */
const STATEMAP_MAGIC = 'smaa';

/**
 * The 4-byte field right after the magic. Constant across every message
 * observed in captures: `Request` on a "give me this state" (or "here's a
 * state I'm interested in") message, `Response` on the answer (or an
 * unprompted push of a state we own). Nothing beyond that is confirmed, so
 * this is treated as a fixed discriminator rather than given further
 * meaning.
 */
const StateMapCommand = {
  Request: 0x000007d2,
  Response: 0x00000000,
  Push: 0x000007d1, // observed in a capture, but not confirmed to be distinct from Response
} as const;

/**
 * Sentinel written in the value's length slot of a `Response` meaning
 * "rejected" — the peer doesn't have this state.
 */
const NO_VALUE = 0xffffffff;

/**
 * Trailing 4-byte field on a `Request`, in the same slot `NO_VALUE`
 * occupies on a `Response`. A request never carries a value, so this slot
 * is always present but has nothing to encode — except it turns out the
 * value written here isn't inert: a real device silently dropped requests
 * sent with `NO_VALUE` (0xFFFFFFFF) here, and only responded once this was
 * `0x00000000` instead, matching what a known-working StageLinq
 * implementation actually sends. Kept as its own constant (rather than
 * reusing `NO_VALUE`) since the two now have confirmed, different meanings
 * despite sharing a slot.
 */
const SUBSCRIBE = 0x00000000;

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'StateMap';

/** A StateMap frame as decoded off the wire. */
export type StateMapMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  | { kind: 'request'; name: string }
  | { kind: 'response'; name: string; json: string | null };

/**
 * The message whoever *dials* a StateMap connection sends first, before
 * anything else, identifying themselves. Byte-for-byte identical to
 * Directory's own `ServiceAnnouncement` shape (`MessageType.
 * ServiceAnnouncement` + deviceId + network-string service name + a
 * uint16) — not StateMap's usual length-prefixed `"smaa"` framing at all.
 * Only the dialing side sends this; an accepting side has no need to (it
 * already knows what service it's running), which is exactly why this
 * lives in `encode`/`tryDecodeConnectHandshake` rather than in the normal
 * request/response path.
 *
 * `port` is real observed data (a captured player sent its own connecting
 * socket's ephemeral port here, and so did a captured BeatInfo connection
 * from the same peer) but doesn't appear to mean anything a receiver acts
 * on — there's no listening port to meaningfully report on the dialing
 * side. This mirrors that observed behavior rather than asserting meaning
 * for it.
 */
export function encodeStateMapConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see architecture note in connection.ts
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

/** Requests a peer's current value for `name` (also how you register interest in it). */
export function encodeStateMapRequest(name: string): Buffer {
  const body = new ByteWriter()
    .writeAscii(STATEMAP_MAGIC)
    .writeUInt32(StateMapCommand.Request)
    .writeNetworkString(name)
    .writeUInt32(SUBSCRIBE) // confirmed against a known-working capture — NO_VALUE (0xFFFFFFFF) here appears to be silently ignored/rejected by real devices
    .toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/** Answers a request (or pushes an update) for `name`. `json === null` means "I don't have this state." */
export function encodeStateMapResponse(name: string, json: string | null): Buffer {
  const bodyWriter = new ByteWriter().writeAscii(STATEMAP_MAGIC).writeUInt32(StateMapCommand.Response).writeNetworkString(name);
  if (json === null) {
    bodyWriter.writeUInt32(NO_VALUE);
  } else {
    bodyWriter.writeNetworkString(json);
  }
  const body = bodyWriter.toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/** Thrown when a StateMap message body doesn't open with the expected magic. */
export class InvalidStateMapMagicError extends Error {
  readonly magic: string;

  constructor(magic: string) {
    super(`Invalid StateMap magic: expected "smaa", got ${JSON.stringify(magic)}`);
    this.magic = magic;
  }
}

/** Thrown when a StateMap message's command field isn't recognized. */
export class UnknownStateMapCommandError extends Error {
  readonly command: number;

  constructor(command: number) {
    super(`Unknown StateMap command: 0x${command.toString(16).padStart(8, '0')}`);
    this.command = command;
  }
}

/** Reads the value slot: either the `NO_VALUE` sentinel (→ `null`) or a length-prefixed UTF-16BE string. */
function readValueOrNull(reader: ByteReader): string | null {
  const byteLength = reader.readUInt32();
  if (byteLength === NO_VALUE) return null;
  if (byteLength === 0) return '';
  return reader.readBytes(byteLength).swap16().toString('utf16le');
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal, length-prefixed `"smaa"` message, without
 * consuming anything unless they are.
 *
 * The handshake's leading 4 bytes are `MessageType.ServiceAnnouncement`
 * (0x00000000), which collides with something a `"smaa"` frame's real
 * length prefix can never legitimately be — every StateMap message has a
 * body of at least a dozen-plus bytes. But a leading zero isn't unique to
 * this handshake in general: elsewhere in this protocol (FileTransfer, in
 * particular) a large chunk of file data can legitimately start with four
 * zero bytes too, so this doesn't stop at "starts with zero" — it only
 * commits once the bytes where a service name would sit actually spell
 * out *this* service's own name. Everything is read via `peekBytes` until
 * that's confirmed, so a false alarm leaves the reader exactly where it
 * started and normal decoding proceeds untouched.
 */
function tryDecodeConnectHandshake(reader: ByteReader): StateMapMessage | null {
  if (reader.peekBytes(4).readUInt32BE(0) !== 0) return null;

  const expectedNameLength = SERVICE_NAME.length * 2;
  const nameLength = reader.peekBytes(4 + 16 + 4).readUInt32BE(20);
  if (nameLength !== expectedNameLength) return null;

  const nameBytes = reader.peekBytes(4 + 16 + 4 + nameLength).subarray(24);
  if (nameBytes.swap16().toString('utf16le') !== SERVICE_NAME) return null;

  // Confirmed — now actually consume it.
  reader.readUInt32(); // MessageType.ServiceAnnouncement
  const deviceId = DeviceId.fromBuffer(reader.readBytes(16));
  reader.readUInt32(); // name length, already known
  reader.readBytes(nameLength); // name, already known
  const port = reader.readUInt16();
  return { kind: 'connect', deviceId, port };
}

/**
 * Decodes exactly one StateMap message from `reader`.
 *
 * Every ordinary StateMap message is explicitly length-prefixed (the
 * first 4 bytes are the byte length of everything that follows), so
 * after ruling out the connection-opening handshake, this reads that
 * length, then reads exactly that many bytes into a bounded sub-reader
 * before decoding the body from it. That read throws `RangeError` — same
 * "wait for more data" signal `FrameStream` already expects — if the full
 * body hasn't arrived yet, and any bytes inside the body this decoder
 * doesn't care about are simply left unread once the bounded sub-reader
 * goes out of scope, rather than needing to be skipped by hand.
 */
export function decodeStateMapMessage(reader: ByteReader): StateMapMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const bodyLength = reader.readUInt32();
  const body = new ByteReader(reader.readBytes(bodyLength));

  const magic = body.readAscii(4);
  if (magic !== STATEMAP_MAGIC) {
    throw new InvalidStateMapMagicError(magic);
  }

  const command = body.readUInt32();
  const name = body.readNetworkString();

  switch (command) {
    case StateMapCommand.Request:
      return { kind: 'request', name };
    case StateMapCommand.Response:
      return { kind: 'response', name, json: readValueOrNull(body) };
    case StateMapCommand.Push: //TODO: confirm this is actually distinct from Response, and if so, whether it has a different meaning or is just a synonym
      return { kind: 'response', name, json: readValueOrNull(body) };
    default:
      throw new UnknownStateMapCommandError(command);
  }
}
