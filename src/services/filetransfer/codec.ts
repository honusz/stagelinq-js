import { ByteReader, ByteWriter } from '../../core/codec.js';
import { DeviceId } from '../../core/device-id.js';

/** Same name this codec expects to see in the connection-opening handshake — see {@link tryDecodeConnectHandshake}. */
const SERVICE_NAME = 'FileTransfer';

/** The ASCII magic every non-handshake FileTransfer frame starts its body with, right after the outer length prefix. */
const MAGIC = 'fltx';

/**
 * A FileTransfer frame as decoded off the wire. Field names and the
 * evidence behind each shape are documented in detail in
 * `docs/FILETRANSFER_FINDINGS.md` — this is deliberately a *much* bigger
 * union than any other service here, because FileTransfer multiplexes many
 * logical operations (browsing, stat, reading, writing, keepalives) over
 * one connection, distinguished by `operationId` rather than by having a
 * dedicated connection per concern.
 *
 * A message's `operationId` scopes it to one logical operation (a single
 * browse, a single file read, a single long-lived "watch" handle) — it is
 * *not* a per-message sequence number, and per the findings doc, either
 * peer can send any message type on a shared operationId; "Request" vs.
 * "Response" naming is a convenience for humans, not a wire rule.
 *
 * Several message kinds here have a fully confirmed byte shape but no
 * confirmed *meaning* yet (`pageLock`, `ping`/`pingAck`, `dataUpdate`,
 * `pushChunkData`/`pushComplete`, `unknown0x8`, `unknown0x7d3`) — decoded
 * into their own named shapes anyway (rather than dumped into the generic
 * `unknown` fallback) since the byte layout itself isn't in question, only
 * what a caller should *do* about it. `FileTransferConnection` surfaces
 * these as plain events and invents no behavior around them — same stance
 * as every other service in this library. Only a type code this library
 * has never seen documented at all (in particular `TimeCode = 0x0`, which
 * per the findings doc has zero wire evidence across four captures and is
 * plausibly a stale/copy-pasted enum entry) falls through to `unknown`.
 */
export type FileTransferMessage =
  | { kind: 'connect'; deviceId: DeviceId; port: number }
  /** Shape confirmed (a network string, "2" from the dialer / "1" in reply) across every capture seen; purpose still unconfirmed — see the findings doc. */
  | { kind: 'unknown0x8'; operationId: number; value: string }
  | { kind: 'requestStat'; operationId: number; path: string }
  /**
   * `permissions` and the three `unknownBlocks` are opaque — decoding
   * attempts (by two independent people, against real hardware) have
   * failed twice; see the findings doc before trying again. `fileSize` is
   * the one field solidly confirmed end to end (matches `FileSize`'s own
   * field numerically in every capture).
   */
  | {
      kind: 'fileStat';
      operationId: number;
      exists: boolean;
      permissions: number;
      unknownBlocks: [Buffer, Buffer, Buffer];
      fileSize: bigint;
    }
  | { kind: 'requestFileSize'; operationId: number; path: string }
  | { kind: 'fileSize'; operationId: number; fileSize: number }
  | { kind: 'requestList'; operationId: number; path: string }
  /** One `Listing` may be one of several messages for the same `operationId` — see `first`/`last`. */
  | {
      kind: 'listing';
      operationId: number;
      entries: { name: string; isDirectory: boolean }[];
      first: boolean;
      last: boolean;
    }
  /** Required after every `Listing` — a real player retries `RequestList` forever if this is omitted. See the findings doc. */
  | { kind: 'endOfListing'; operationId: number; success: boolean }
  /** Only ever observed following an empty (`count=0`) `Listing` + `EndOfListing` — purpose still a guess ("acknowledge an empty listing"). */
  | { kind: 'unknown0x7d3'; operationId: number }
  /** Every real request seen has `startChunkIndex === endChunkIndex` (one chunk per round trip), despite the range-looking shape. */
  | { kind: 'requestChunkRange'; operationId: number; startChunkIndex: bigint; endChunkIndex: bigint }
  /**
   * `byteOffset = chunkIndex * chunkSize`, but `chunkSize` itself isn't a
   * protocol constant — it's varied by firmware (4096 vs. 65536 observed).
   * Don't assume a fixed chunk size; derive it from `data.length` on the
   * first response instead. See the findings doc.
   */
  | { kind: 'fileTransferChunk'; operationId: number; byteOffset: bigint; data: Buffer }
  | { kind: 'transferComplete'; operationId: number }
  /** Same wire shape as `fileTransferChunk`, but request-coded and sent by a consumer writing its own changes back to a source it doesn't own the disk for. See the findings doc — this direction is still the least-confirmed part of the protocol. */
  | { kind: 'pushChunkData'; operationId: number; byteOffset: bigint; data: Buffer }
  | { kind: 'pushComplete'; operationId: number }
  /** Request-coded; `value` toggles rapidly (observed 0/1 pairs, sub-millisecond gaps) clustered around chunk fetches. Purpose still a guess — see the findings doc. */
  | { kind: 'pageLock'; operationId: number; value: number }
  | { kind: 'pageLockAck'; operationId: number; value: number }
  /** 8-byte zero body; answered by `pingAck`. Looks like a per-operation liveness/keepalive, not confirmed. */
  | { kind: 'ping'; operationId: number }
  | { kind: 'pingAck'; operationId: number }
  /** Body observed at 32+ bytes, meaning still unresolved (two contradictory theories — "file grew" vs. "N items outstanding" — see the findings doc), so this is exposed raw rather than partially decoded. */
  | { kind: 'dataUpdate'; operationId: number; body: Buffer }
  /** Sent once per still-open operationId when the backing device disappears (e.g. a USB drive ejected). No body. */
  | { kind: 'deviceShutdown'; operationId: number }
  | { kind: 'unknown'; operationId: number; type: number; body: Buffer };

/**
 * The message whoever *dials* a FileTransfer connection sends first, before
 * anything else, identifying themselves — the same shape every other
 * service's connect handshake uses. See `docs/PROTOCOL.md`'s "Per-service
 * connect handshake" section. Only the dialing side sends this; unlike
 * every other service here, FileTransfer follows it with one more
 * mechanical exchange (`encodeUnknown0x8`) before any real operation
 * begins — see `FileTransferConnection.connect`.
 */
export function encodeFileTransferConnect(deviceId: DeviceId, port: number): Buffer {
  return new ByteWriter()
    .writeUInt32(0) // MessageType.ServiceAnnouncement, duplicated here rather than importing Directory's — see docs/PROTOCOL.md ("Why this is duplicated in code")
    .writeBytes(deviceId.toBuffer())
    .writeNetworkString(SERVICE_NAME)
    .writeUInt16(port)
    .toBuffer();
}

/** Wraps `body` in FileTransfer's outer frame: `[u32 outerLen]['fltx'][operationId][type][body]`. */
function encodeFrame(operationId: number, type: number, body: Buffer): Buffer {
  const inner = new ByteWriter().writeAscii(MAGIC).writeUInt32(operationId).writeUInt32(type).writeBytes(body).toBuffer();
  return new ByteWriter().writeUInt32(inner.length).writeBytes(inner).toBuffer();
}

/**
 * The type-8 exchange observed immediately after every real connect
 * handshake, in both directions, across every capture seen (old firmware
 * and fw5.0.3 alike): the dialer sends this with `value = "2"`, the
 * acceptor replies with `value = "1"`. Shape is solid; purpose is not —
 * see the findings doc. `FileTransferConnection` performs this exchange
 * mechanically (send after connect, auto-reply on receipt) without
 * treating either value as meaningful, the same way `TimeAlive`'s value
 * gets echoed without this library understanding what it's for.
 */
export function encodeUnknown0x8(operationId: number, value: string): Buffer {
  const body = new ByteWriter().writeNetworkString(value).toBuffer();
  return encodeFrame(operationId, 0x8, body);
}

export function encodeRequestStat(operationId: number, path: string): Buffer {
  const body = new ByteWriter().writeNetworkString(path).toBuffer();
  return encodeFrame(operationId, 0x7d1, body);
}

/** Per the findings doc, real requests append a trailing `u32 = 0` after the path whose meaning isn't known yet — included here to match the wire exactly. */
export function encodeRequestFileSize(operationId: number, path: string): Buffer {
  const body = new ByteWriter().writeNetworkString(path).writeUInt32(0).toBuffer();
  return encodeFrame(operationId, 0x7d4, body);
}

/** An empty `path` lists the root (top-level sources); a non-empty one lists that path's children. */
export function encodeRequestList(operationId: number, path: string): Buffer {
  const body = new ByteWriter().writeNetworkString(path).toBuffer();
  return encodeFrame(operationId, 0x7d2, body);
}

/** Only ever observed as an empty-body message following an empty `Listing` + `EndOfListing` — see the findings doc. */
export function encodeUnknown0x7d3(operationId: number): Buffer {
  return encodeFrame(operationId, 0x7d3, Buffer.alloc(0));
}

/**
 * Every real request seen uses `startChunkIndex === endChunkIndex` — one
 * chunk per round trip, despite the range-looking shape. The leading
 * `const = 1` field's meaning isn't confirmed either, but every real
 * request carries it, so it's hardcoded here rather than exposed as a
 * parameter.
 */
export function encodeRequestChunkRange(operationId: number, startChunkIndex: bigint, endChunkIndex: bigint): Buffer {
  const body = new ByteWriter().writeUInt64(1n).writeUInt64(startChunkIndex).writeUInt64(endChunkIndex).toBuffer();
  return encodeFrame(operationId, 0x7d5, body);
}

export function encodeTransferComplete(operationId: number): Buffer {
  return encodeFrame(operationId, 0x7d6, Buffer.alloc(0));
}

/**
 * Same wire shape as a `FileTransferChunk` response, but request-coded —
 * see the findings doc's writeup of the still-open push/write-back flow.
 * Included for completeness; no example in this library sends it yet
 * (the retry/ack behavior around it isn't understood well enough to build
 * on with confidence — see the findings doc's "least settled flow" note).
 */
export function encodePushChunkData(operationId: number, byteOffset: bigint, data: Buffer): Buffer {
  const body = new ByteWriter().writeUInt64(byteOffset).writeUInt32(data.length).writeBytes(data).toBuffer();
  return encodeFrame(operationId, 0x7d7, body);
}

export function encodePushComplete(operationId: number): Buffer {
  return encodeFrame(operationId, 0x7d8, Buffer.alloc(0));
}

/** Purpose unconfirmed (current best guess: per-page lock/unlock) — see the findings doc. Exposed for manual experimentation, not sent automatically by anything in this library. */
export function encodePageLock(operationId: number, value: number): Buffer {
  const body = new ByteWriter().writeUInt32(value).toBuffer();
  return encodeFrame(operationId, 0x7d9, body);
}

/** 8-byte zero body, per every real example seen. */
export function encodePing(operationId: number): Buffer {
  const body = new ByteWriter().writeUInt64(0n).toBuffer();
  return encodeFrame(operationId, 0x7da, body);
}

/**
 * Checks whether the next bytes are the connection-opening handshake
 * rather than a normal `fltx`-framed message, without consuming anything
 * unless they are. Same content-based disambiguation as every other
 * service's own (see their doc comments for the full reasoning) — kept
 * local to this codec rather than shared, on purpose.
 */
function tryDecodeConnectHandshake(reader: ByteReader): FileTransferMessage | null {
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

/** Decodes a `Listing` response body: `[u32 count][{u32 nameLen, UTF-16BE name}...][first][last][directory]`. */
function decodeListingBody(operationId: number, body: ByteReader): FileTransferMessage {
  const count = body.readUInt32();
  const entries: { name: string; isDirectory: boolean }[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({ name: body.readNetworkString(), isDirectory: false }); // isDirectory filled in below, once we know the trailing flag
  }
  const first = body.readUInt8() !== 0;
  const last = body.readUInt8() !== 0;
  const isDirectory = body.readUInt8() !== 0;
  return {
    kind: 'listing',
    operationId,
    entries: entries.map((entry) => ({ ...entry, isDirectory })),
    first,
    last,
  };
}

/** Decodes a `FileStat` response body — see the `fileStat` case in {@link FileTransferMessage} for what is and isn't confirmed. */
function decodeFileStatBody(operationId: number, body: ByteReader): FileTransferMessage {
  const exists = body.readUInt32() !== 0;
  const permissions = body.readUInt16();
  const unknownBlocks: [Buffer, Buffer, Buffer] = [body.readBytes(13), body.readBytes(13), body.readBytes(13)];
  const fileSize = body.readUInt64();
  return { kind: 'fileStat', operationId, exists, permissions, unknownBlocks, fileSize };
}

/** Decodes a `FileTransferChunk`/`PushChunkData` body — both share `[u64 byteOffset][u32 byteLength][raw bytes]`. */
function decodeChunkBody(body: ByteReader): { byteOffset: bigint; data: Buffer } {
  const byteOffset = body.readUInt64();
  const byteLength = body.readUInt32();
  const data = body.readBytes(byteLength);
  return { byteOffset, data };
}

/**
 * Decodes exactly one FileTransfer message from `reader`. After ruling out
 * the connection handshake, every other frame shares the same outer
 * envelope (`[u32 outerLen]['fltx'][operationId][type][body]` — see
 * `docs/FILETRANSFER_FINDINGS.md`'s "Wire framing" section), so this reads
 * that envelope once and branches on `type`. See {@link FileTransferMessage}
 * for what's confirmed vs. still a guess for each shape; a `type` this
 * library has no confirmed shape for at all (in particular `0x0`,
 * carried over from an original enum reference with zero wire evidence —
 * see the findings doc) falls through to the generic `unknown` case, same
 * as every other service here.
 */
export function decodeFileTransferMessage(reader: ByteReader): FileTransferMessage {
  const handshake = tryDecodeConnectHandshake(reader);
  if (handshake) return handshake;

  const outerLength = reader.readUInt32();
  const inner = new ByteReader(reader.readBytes(outerLength));
  const magic = inner.readAscii(4);
  if (magic !== MAGIC) {
    throw new Error(`FileTransfer: expected '${MAGIC}' magic, got ${JSON.stringify(magic)}`);
  }
  const operationId = inner.readUInt32();
  const type = inner.readUInt32();
  const body = new ByteReader(inner.readBytes(inner.remaining));

  switch (type) {
    case 0x1:
      return decodeFileStatBody(operationId, body);
    case 0x2: {
      const success = body.readUInt8() !== 0;
      body.readUInt32(); // reserved, always seen as 0
      body.readUInt64(); // sentinel, always seen as 0x7fffffffffffffff — see the findings doc's "127.255.255.255?" aside
      return { kind: 'endOfListing', operationId, success };
    }
    case 0x3:
      return decodeListingBody(operationId, body);
    case 0x4: {
      body.readUInt32(); // reserved, always seen as 0
      const fileSize = body.readUInt32();
      body.readUInt32(); // reserved, always seen as 1
      return { kind: 'fileSize', operationId, fileSize };
    }
    case 0x5: {
      const { byteOffset, data } = decodeChunkBody(body);
      return { kind: 'fileTransferChunk', operationId, byteOffset, data };
    }
    case 0x6:
      return { kind: 'dataUpdate', operationId, body: body.readBytes(body.remaining) };
    case 0x7: {
      body.readUInt8(); // flag, always seen as 1
      const value = body.readUInt32();
      return { kind: 'pageLockAck', operationId, value };
    }
    case 0x8:
      return { kind: 'unknown0x8', operationId, value: body.readNetworkString() };
    case 0x9:
      return { kind: 'deviceShutdown', operationId };
    case 0xa:
      return { kind: 'pingAck', operationId };
    case 0x7d1:
      return { kind: 'requestStat', operationId, path: body.readNetworkString() };
    case 0x7d2:
      return { kind: 'requestList', operationId, path: body.readNetworkString() };
    case 0x7d3:
      return { kind: 'unknown0x7d3', operationId };
    case 0x7d4:
      return { kind: 'requestFileSize', operationId, path: body.readNetworkString() };
    case 0x7d5: {
      body.readUInt64(); // const, always seen as 1
      const startChunkIndex = body.readUInt64();
      const endChunkIndex = body.readUInt64();
      return { kind: 'requestChunkRange', operationId, startChunkIndex, endChunkIndex };
    }
    case 0x7d6:
      return { kind: 'transferComplete', operationId };
    case 0x7d7: {
      const { byteOffset, data } = decodeChunkBody(body);
      return { kind: 'pushChunkData', operationId, byteOffset, data };
    }
    case 0x7d8:
      return { kind: 'pushComplete', operationId };
    case 0x7d9:
      return { kind: 'pageLock', operationId, value: body.readUInt32() };
    case 0x7da:
      return { kind: 'ping', operationId };
    default:
      return { kind: 'unknown', operationId, type, body: body.readBytes(body.remaining) };
  }
}
