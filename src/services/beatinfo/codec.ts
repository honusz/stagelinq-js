import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'BeatInfo';

/** One deck's beat-clock snapshot in a single `beat` message. */
export interface BeatInfoDeck {
  /** Current position within the track, in beats — a running counter that increases in real time at `bpm / 60` per second while playing, and holds still otherwise. */
  readonly beat: number;
  /** Total beats in the loaded track (a fixed value derived from track length and tempo, not a live counter — stays constant across messages while the same track is loaded). */
  readonly totalBeats: number;
  /** Deck's current tempo, in beats per minute. */
  readonly bpm: number;
  /** Playback position, in samples. */
  readonly samplePosition: number;
}

/** A BeatInfo frame as decoded off the wire. */
export type BeatInfoMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  | { kind: 'start' }
  | { kind: 'beat'; id: number; clock: bigint; decks: readonly BeatInfoDeck[] };

/**
 * The message whoever *dials* a BeatInfo connection sends first, before
 * anything else, identifying themselves. Byte-for-byte identical to
 * Directory's `ServiceAnnouncement` shape and to StateMap's own connect
 * handshake (`MessageType.ServiceAnnouncement` + deviceId + network-string
 * service name + a uint16) — see `statemap/codec.ts` for the full history
 * of how this shape was reverse-engineered. Only the dialing side sends
 * this.
 */
export function encodeBeatInfoConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see architecture note in statemap/connection.ts
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

/**
 * Tells the peer to start streaming `beat` messages to us. A real capture
 * shows this sent once, by whichever side wants the data (the accepting
 * side, in that capture — but which side dials is a transport question
 * only, same lesson as StateMap: role isn't tied to who dialed). No stop
 * message has been observed; this library doesn't invent one.
 */
export function encodeBeatInfoStart(): Buffer {
  const body = new ByteWriter().writeUInt32(0).toBuffer();
  return new ByteWriter().writeUInt32(body.length).writeBytes(body).toBuffer();
}

/**
 * Encodes a beat-clock snapshot for `decks` — the other half of `start`,
 * for a peer that owns real deck state and wants to push it. Wire shape
 * (confirmed against a real capture, see codec.test.ts): length prefix,
 * then `id` (constant `2` in every message observed, meaning
 * unconfirmed), the clock, deck count, then beat/totalBeats/bpm for each
 * deck in order, then samplePosition for each deck in order (a second
 * pass, not interleaved with the first).
 */
export function encodeBeatInfoMessage(id: number, clock: bigint, decks: readonly BeatInfoDeck[]): Buffer {
  const body = new ByteWriter().writeUInt32(id).writeUInt64(clock).writeUInt32(decks.length);
  for (const deck of decks) {
    body.writeFloat64(deck.beat).writeFloat64(deck.totalBeats).writeFloat64(deck.bpm);
  }
  for (const deck of decks) {
    body.writeFloat64(deck.samplePosition);
  }
  const bodyBuffer = body.toBuffer();
  return new ByteWriter().writeUInt32(bodyBuffer.length).writeBytes(bodyBuffer).toBuffer();
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal length-prefixed message, without consuming
 * anything unless they are. Same content-based disambiguation as
 * StateMap's own (see its doc comment for the full FileTransfer-collision
 * reasoning) — kept local to this codec rather than shared, on purpose.
 */
function tryDecodeConnectHandshake(reader: ByteReader): BeatInfoMessage | null {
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
 * Decodes exactly one BeatInfo message from `reader`. Every ordinary
 * message (the `start` trigger and every `beat` update alike) is
 * length-prefixed the same way StateMap's messages are, so after ruling
 * out the connection handshake, this reads that length and decodes the
 * body from a bounded sub-reader — a length of exactly 4 (a single zeroed
 * uint32 body) is the `start` trigger; anything else is a `beat` message.
 */
export function decodeBeatInfoMessage(reader: ByteReader): BeatInfoMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const bodyLength = reader.readUInt32();
  const body = new ByteReader(reader.readBytes(bodyLength));

  if (bodyLength === 4) {
    body.readUInt32(); // observed as 0 in every capture; not otherwise interpreted
    return { kind: 'start' };
  }

  const id = body.readUInt32();
  const clock = body.readUInt64();
  const deckCount = body.readUInt32();

  const partial: { beat: number; totalBeats: number; bpm: number }[] = [];
  for (let i = 0; i < deckCount; i++) {
    partial.push({ beat: body.readFloat64(), totalBeats: body.readFloat64(), bpm: body.readFloat64() });
  }
  const decks: BeatInfoDeck[] = partial.map((deck) => ({ ...deck, samplePosition: body.readFloat64() }));

  return { kind: 'beat', id, clock, decks };
}
