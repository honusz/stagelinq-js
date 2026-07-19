import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'Broadcast';

/** A Broadcast frame as decoded off the wire. */
export type BroadcastMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  | { kind: 'update'; key: string; value: unknown };

/**
 * The message whoever *dials* a Broadcast connection sends first, before
 * anything else, identifying themselves — the same shape every other
 * service's connect handshake uses. See `docs/PROTOCOL.md`'s "Per-service
 * connect handshake" section. Only the dialing side sends this.
 */
export function encodeBroadcastConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see docs/PROTOCOL.md ("Why this is duplicated in code")
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

/**
 * Confirmed against two real captures of two SC6000 players (one on an
 * older firmware, one on 5.0.3): after the connect handshake, either side
 * pushes an `update` whenever its own database changes, at whatever
 * moment that happens — no request/reply, no fixed interval, both
 * directions on the same connection. Unlike every other service in this
 * library, there's no `smaa`-style magic or separate binary fields: the
 * whole length-prefixed body is plain UTF-8 JSON text, always a single
 * top-level key/value pair. Real keys observed: `engine.track.changed`,
 * `engine.historylist.added`, `engine.historylist.trackplayed`,
 * `engine.performanceData.changed` — each paired with a small object
 * (`databaseUuid`, `trackId`, `listId`, `sessionId`, ...). This library
 * doesn't interpret any of it beyond splitting `key` from `value`; what
 * these events mean is the consuming application's job.
 *
 * The one wrinkle: `key` is a literal string containing dots
 * (`"engine.track.changed"`), not a nested path — `JSON.parse` on the raw
 * body handles this fine (it's a perfectly ordinary object key), but a
 * dot-path helper (lodash's `_.get`, etc.) applied to the parsed object
 * would misread it as three levels of nesting instead of one flat key.
 * Splitting `key`/`value` here, rather than handing back the raw parsed
 * object, sidesteps that trap for callers.
 */
export function encodeBroadcastUpdate(key: string, value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify({ [key]: value }), 'utf8');
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal length-prefixed message, without consuming
 * anything unless they are. Same content-based disambiguation as every
 * other service's own (see their doc comments for the full reasoning) —
 * kept local to this codec rather than shared, on purpose.
 */
function tryDecodeConnectHandshake(reader: ByteReader): BroadcastMessage | null {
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
 * Decodes exactly one Broadcast message from `reader`. After ruling out
 * the connection handshake, everything else is a length-prefixed UTF-8
 * JSON object — see {@link encodeBroadcastUpdate}'s doc comment for the
 * confirmed shape and the dotted-key caveat. A body that isn't valid JSON,
 * or whose top level isn't an object with exactly one key, is treated as a
 * genuine protocol violation (throws a plain `Error`, not a `RangeError`)
 * rather than silently guessed at — every real message observed so far
 * has had exactly one key, so this isn't expected to trigger in practice.
 */
export function decodeBroadcastMessage(reader: ByteReader): BroadcastMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const bodyLength = reader.readUInt32();
  const bodyBytes = reader.readBytes(bodyLength);
  const parsed: unknown = JSON.parse(bodyBytes.toString('utf8'));

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Broadcast: expected the JSON body to decode to an object');
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 1) {
    throw new Error(`Broadcast: expected exactly one top-level key, got ${keys.length}`);
  }
  const key = keys[0]!;
  return { kind: 'update', key, value: (parsed as Record<string, unknown>)[key] };
}
