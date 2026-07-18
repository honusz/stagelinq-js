import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'TimeSynchronization';

/** A TimeSync frame as decoded off the wire. */
export type TimeSyncMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  | { kind: 'ping'; clock: bigint }
  | { kind: 'pong'; echoedClock: bigint; epoch: bigint };

/**
 * The message whoever *dials* a TimeSync connection sends first, before
 * anything else, identifying themselves — the same shape Directory's
 * `ServiceAnnouncement` and every other service's connect handshake use.
 * See `docs/PROTOCOL.md`'s "Per-service connect handshake" section for the
 * shared shape and field meanings. Only the dialing side sends this.
 */
export function encodeTimeSyncConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see docs/PROTOCOL.md ("Why this is duplicated in code")
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

/**
 * A ping carrying the sender's own clock reading. Confirmed against two
 * real captures of two SC6000 players synced to TimeCode software — one a
 * few seconds long, one spanning 95 seconds across both players — sent
 * roughly 8 times/second by whichever side wants a sync reference, and
 * always answered with a matching `pong` (see {@link encodeTimeSyncPong}).
 * `clock` increases by almost exactly its own send interval each time
 * (~125,000,000 units per ~125ms gap), so it reads as a nanosecond-
 * resolution *monotonic* clock (e.g. uptime) rather than wall-clock time —
 * unlike `epoch` below, its absolute value carries no meaning on its own,
 * only its progression and its use as a correlation token in the reply.
 */
export function encodeTimeSyncPing(clock: bigint): Buffer {
  const body = new ByteWriter().writeUInt32(1).writeUInt64(clock).toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * The reply to a `ping`: echoes `echoedClock` back unchanged — the same
 * echo-the-correlation-token convention TimeAlive uses on Directory
 * connections, see `docs/PROTOCOL.md` — and adds the replier's own
 * `epoch`. Confirmed, across two captures of TimeCode software acting as
 * the ponger, to be genuine nanoseconds since the Unix epoch (millisecond
 * precision — the low 6 digits are always zero), tracking real wall-clock
 * time to within about a millisecond with no drift or correction event
 * observed. **Not yet confirmed for real player hardware acting as the
 * ponger** — a live test dialing an actual SC6000 showed its `epoch`
 * tracking the *inbound ping's* `clock` value instead, not real wall-clock
 * time; see `docs/PROTOCOL.md`'s "TimeSync ping/pong" section and the
 * backlog. What (if anything) the receiving side is expected to do with
 * `epoch` — adjust a local clock, just display it, ignore it — hasn't been
 * observed and isn't implemented here; see this service's
 * `TimeSyncConnection` class doc.
 */
export function encodeTimeSyncPong(echoedClock: bigint, epoch: bigint): Buffer {
  const body = new ByteWriter().writeUInt32(2).writeUInt64(echoedClock).writeUInt64(epoch).toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal length-prefixed message, without consuming
 * anything unless they are. Same content-based disambiguation as
 * StateMap's and BeatInfo's own (see their doc comments for the full
 * reasoning) — kept local to this codec rather than shared, on purpose.
 */
function tryDecodeConnectHandshake(reader: ByteReader): TimeSyncMessage | null {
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
 * Decodes exactly one TimeSync message from `reader`. Every ordinary
 * message (`ping` and `pong` alike) is length-prefixed the same way
 * StateMap's and BeatInfo's messages are, so after ruling out the
 * connection handshake, this reads that length, decodes the body from a
 * bounded sub-reader, and branches on the leading type field observed in
 * every captured message (`1` for a ping, `2` for a pong) — no other value
 * has been seen in either capture.
 */
export function decodeTimeSyncMessage(reader: ByteReader): TimeSyncMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const bodyLength = reader.readUInt32();
  const body = new ByteReader(reader.readBytes(bodyLength));
  const type = body.readUInt32();

  if (type === 1) {
    return { kind: 'ping', clock: body.readUInt64() };
  }
  if (type === 2) {
    return { kind: 'pong', echoedClock: body.readUInt64(), epoch: body.readUInt64() };
  }
  throw new Error(`TimeSync: unrecognized message type ${type}`);
}
