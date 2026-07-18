import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'Syncing';

/** A Syncing frame as decoded off the wire. */
export type SyncingMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  | { kind: 'update'; burstStart: boolean; clock: bigint; beat: number; bpm: number }
  | { kind: 'handoffAck' }
  | { kind: 'unknown'; type: number; body: Buffer };

/**
 * The message whoever *dials* a Syncing connection sends first, before
 * anything else, identifying themselves — the same shape every other
 * service's connect handshake uses. See `docs/PROTOCOL.md`'s "Per-service
 * connect handshake" section. Only the dialing side sends this.
 */
export function encodeSyncingConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see docs/PROTOCOL.md ("Why this is duplicated in code")
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

function encodeUpdateBody(type: number, clock: bigint, beat: number, bpm: number): Buffer {
  return new ByteWriter().writeUInt32(type).writeUInt64(clock).writeFloat64(beat).writeFloat64(bpm).toBuffer();
}

/**
 * The regular tick sent by whichever peer currently owns the master clock
 * (confirmed against a real capture of two SC6000s, `beat`/`bpm` cross-
 * checked byte-for-byte against StateMap's `/Engine/DeckN/CurrentBPM` in
 * the same capture): a monotonic nanosecond `clock` (same role as
 * BeatInfo's/TimeSync's own clock fields — a correlation/ordering value,
 * not wall time), the master deck's current `beat` position, and its
 * `bpm`. Sent roughly 8 times/second — see `SyncingConnection`'s class doc
 * for the full master-handoff behavior this is part of.
 */
export function encodeSyncingUpdate(clock: bigint, beat: number, bpm: number): Buffer {
  const body = encodeUpdateBody(4, clock, beat, bpm);
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * Byte-identical to `encodeSyncingUpdate` except for its leading type
 * field. Confirmed sent exactly once per master handoff, immediately
 * followed (same values, same TCP segment in the observed capture) by an
 * ordinary `encodeSyncingUpdate` — reads as "here's the first tick of a
 * new burst," though nothing about *why* it's a distinct type rather than
 * just the first `update` has been confirmed. `SyncingConnection.startBurst`
 * sends this pair together, matching what was actually observed.
 */
export function encodeSyncingBurstStart(clock: bigint, beat: number, bpm: number): Buffer {
  const body = encodeUpdateBody(6, clock, beat, bpm);
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * A bare 4-byte-body message (just the type field, no other data).
 * Confirmed sent by whichever side was previously streaming updates, right
 * as it observes the peer starting its own burst (see
 * `encodeSyncingBurstStart`) — reads as a handoff acknowledgment, though
 * the exact contract (is a reply expected? required?) hasn't been
 * confirmed beyond "this is what real devices do."
 */
export function encodeSyncingHandoffAck(): Buffer {
  const body = new ByteWriter().writeUInt32(5).toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal length-prefixed message, without consuming
 * anything unless they are. Same content-based disambiguation as every
 * other service's own (see their doc comments for the full reasoning) —
 * kept local to this codec rather than shared, on purpose.
 */
function tryDecodeConnectHandshake(reader: ByteReader): SyncingMessage | null {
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
 * Decodes exactly one Syncing message from `reader`. Every ordinary
 * message is length-prefixed the same way StateMap's/BeatInfo's/TimeSync's
 * messages are, so after ruling out the connection handshake, this reads
 * that length, decodes the body from a bounded sub-reader, and branches on
 * the leading type field: `4`/`6` for an update (see
 * {@link encodeSyncingUpdate}/{@link encodeSyncingBurstStart}), `5` for a
 * handoff acknowledgment. A real capture also showed a fifth type (`7`,
 * 14-byte body) a handful of times, each one landing within ~150ms of a
 * `PlayState`/`SyncPlayState` transition in a parallel StateMap capture —
 * plausibly a discrete "play state changed" notification, but not
 * understood well enough to decode with confidence. Rather than guess,
 * this (and anything else unrecognized) decodes as `{ kind: 'unknown' }`
 * carrying the raw type and body, so callers can observe and log whatever
 * shows up on the wire instead of it being silently misparsed or dropped —
 * see `SyncingConnection`'s `unknown` event.
 */
export function decodeSyncingMessage(reader: ByteReader): SyncingMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const bodyLength = reader.readUInt32();
  const body = new ByteReader(reader.readBytes(bodyLength));
  const type = body.readUInt32();

  if (type === 4 || type === 6) {
    return { kind: 'update', burstStart: type === 6, clock: body.readUInt64(), beat: body.readFloat64(), bpm: body.readFloat64() };
  }
  if (type === 5) {
    return { kind: 'handoffAck' };
  }
  return { kind: 'unknown', type, body: body.readBytes(body.remaining) };
}
