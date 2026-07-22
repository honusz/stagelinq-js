import {
  decodeFileTransferMessage,
  encodeEndOfListing,
  encodeFileTransferConnect,
  encodeListing,
  encodePageLock,
  encodePing,
  encodePushChunkData,
  encodePushComplete,
  encodeRequestChunkRange,
  encodeRequestFileSize,
  encodeRequestList,
  encodeRequestStat,
  encodeTransferComplete,
  encodeUnknown0x7d3,
  encodeUnknown0x8,
  type FileTransferMessage,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const FILETRANSFER_SERVICE_NAME = 'FileTransfer';

/** Result of {@link FileTransferConnection.requestStat} — see the `fileStat` case in `FileTransferMessage` for what's confirmed vs. still a guess. */
export interface FileStatResult {
  exists: boolean;
  permissions: number;
  unknownBlocks: [Buffer, Buffer, Buffer];
  fileSize: bigint;
}

/** Result of {@link FileTransferConnection.requestList}. */
export interface ListResult {
  entries: { name: string; isDirectory: boolean }[];
  success: boolean;
}

/** Result of {@link FileTransferConnection.requestChunk}. */
export interface ChunkResult {
  byteOffset: bigint;
  data: Buffer;
}

interface FileTransferConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** The type-8 exchange every real connection performs right after connecting — see `encodeUnknown0x8`'s doc comment. This connection already auto-replies to it; this event is purely observational. */
  unknown0x8: [{ operationId: number; value: string }];
  /** A `Listing` arrived — fires for every message, including intermediate ones before `last`. Most callers want `requestList` instead; this is here for watching listing traffic that wasn't necessarily requested via this connection (e.g. this library being dialed by a peer that treats it as a source — not something this library implements the server side of yet). */
  listing: [{ operationId: number; entries: { name: string; isDirectory: boolean }[]; first: boolean; last: boolean }];
  endOfListing: [{ operationId: number; success: boolean }];
  /** See the `unknown0x7d3` case in `FileTransferMessage` — purpose still a guess. */
  unknown0x7d3: [{ operationId: number }];
  /** A peer asked *us* to stat/list/read something — this library doesn't implement the listing/source role yet (see docs/FILETRANSFER_FINDINGS.md), so these just surface raw rather than being silently dropped. */
  requestStat: [{ operationId: number; path: string }];
  requestFileSize: [{ operationId: number; path: string }];
  requestList: [{ operationId: number; path: string }];
  requestChunkRange: [{ operationId: number; startChunkIndex: bigint; endChunkIndex: bigint }];
  transferComplete: [{ operationId: number }];
  /** A peer pushing its own changes back to us — see the `pushChunkData` case in `FileTransferMessage`. This library never sends these on its own initiative; receiving one just means a peer treats us as a source it doesn't own the disk for. */
  pushChunkData: [{ operationId: number; byteOffset: bigint; data: Buffer }];
  pushComplete: [{ operationId: number }];
  /** RESOLVED: the sender's own lock state, `1` = unlocked (ready for updates), `0` = locked. See the `pageLock` case in `FileTransferMessage` and `examples/filetransfer-watch.ts` for the confirmed lock-gated update flow. */
  pageLock: [{ operationId: number; value: number }];
  pageLockAck: [{ operationId: number; value: number }];
  ping: [{ operationId: number }];
  pingAck: [{ operationId: number }];
  /** Real, decoded content (chunk ranges + current file size) — announces available updates, but only worth *acting* on once you've sent `sendPageLock(operationId, 1)` (unlocked). See the `dataUpdate` case in `FileTransferMessage`. */
  dataUpdate: [{ operationId: number; ranges: { startChunkIndex: bigint; endChunkIndex: bigint }[]; currentFileSize: bigint }];
  /** The backing resource for `operationId` just disappeared (e.g. a USB drive was ejected). Any pending `requestStat`/`requestFileSize`/`requestList`/`requestChunk` call for the same `operationId` rejects at the same time this fires. */
  deviceShutdown: [{ operationId: number }];
  /** A message this library doesn't recognize at all arrived — see `decodeFileTransferMessage`'s doc comment. */
  unknown: [{ operationId: number; type: number; body: Buffer }];
  close: [];
  error: [Error];
}

interface PendingRequest {
  resolve: (message: FileTransferMessage) => void;
  reject: (error: Error) => void;
}

interface PendingListing {
  entries: { name: string; isDirectory: boolean }[];
  /** Set once a `Listing` message with `last === true` has arrived — see `handleListingFrame`'s doc comment for why this, not `EndOfListing`'s arrival, is what actually signals "no more entries coming." */
  sawFinalListing: boolean;
  /** `undefined` until `EndOfListing` arrives (in either order relative to `Listing`) — see `handleListingFrame`. */
  endOfListingSuccess: boolean | undefined;
  resolve: (result: ListResult) => void;
  reject: (error: Error) => void;
}

/**
 * One live FileTransfer exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted.
 *
 * Unlike every other service in this library, FileTransfer multiplexes
 * many independent logical operations (a directory browse, a file read, a
 * long-lived "watch" handle) over one connection, distinguished by a
 * numeric `operationId` that the *caller* controls — see
 * `docs/FILETRANSFER_FINDINGS.md`'s "Wire framing" section. This class
 * does not allocate or reuse `operationId`s on your behalf beyond handing
 * out fresh ones via {@link allocateOperationId}: real captures show a
 * single logical file operation (stat → size → every chunk read →
 * `TransferComplete`) reusing *one* `operationId` throughout, and a
 * "watch" (re-reading a chunk later to check for changes) reusing the
 * *original* read's `operationId` rather than minting a new one — both are
 * real protocol behavior, not incidental, so this class leaves it to the
 * caller to thread the right `operationId` through a related sequence of
 * calls rather than hiding that detail.
 *
 * Three mechanical exchanges are handled automatically, the same way this
 * library already treats `TimeAlive`'s echoed value or every other
 * service's connect handshake — real, required-looking wire behavior with
 * no confirmed semantic meaning, performed without being understood:
 * - The type-8 exchange right after connecting (`unknown0x8` — this side
 *   sends it if it dialed, and auto-replies whenever one arrives).
 * - The empty-body acknowledgment after an empty `Listing` (`unknown0x7d3`
 *   — sent automatically by `requestList` when it completes with zero
 *   entries), matching what every real capture with an empty listing shows.
 * - Answering a peer's own `RequestList` (a peer asking *us* what we have
 *   to offer) with an empty, well-formed `Listing` + `EndOfListing` —
 *   this library doesn't implement being a real source with real entries
 *   to list (see `FileTransferServer`'s class doc), but per the findings
 *   doc a real player retries `RequestList` forever if it never gets a
 *   `Listing`/`EndOfListing` pair back at all, so "we have nothing" is
 *   the one honest, correctly-shaped answer available — leaving an
 *   incoming `RequestList` unanswered isn't a neutral choice, it actively
 *   causes that retry loop.
 *
 * Everything else is a plain primitive: `requestStat`/`requestFileSize`/
 * `requestList`/`requestChunk` each return a `Promise` for their one
 * confirmed response, correlated by `operationId`; anything that can
 * legitimately arrive unsolicited (`ping`, `pageLock`, `dataUpdate`,
 * `pushChunkData`, a peer's own `requestStat`/`requestList`/...) is just an
 * event. This class doesn't decide when to re-read a file or when to push
 * changes back — that stays the caller's call, since it requires knowing
 * *which* chunks a caller actually cares about (see `sendPageLock`'s doc
 * comment for the confirmed lock-gated update flow this enables —
 * `examples/filetransfer-watch.ts` implements it end to end).
 */
export class FileTransferConnection extends TypedEventEmitter<FileTransferConnectionEvents> {
  private readonly connection: FrameConnection<FileTransferMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;
  private nextOperationId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly pendingListings = new Map<number, PendingListing>();

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<FileTransferMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => this.handleFrame(message));
    this.connection.on('close', () => {
      this.failAllPending(new Error('FileTransfer: connection closed while an operation was still pending'));
      this.emit('close');
    });
    this.connection.on('error', (error) => {
      this.failAllPending(error);
      this.emit('error', error);
    });
  }

  get remoteAddress(): string | undefined {
    return this.connection.remoteAddress;
  }

  /** Same rules as `SyncingConnection.remoteDeviceId` — see its doc comment. */
  get remoteDeviceId(): DeviceId | undefined {
    return this.knownRemoteDeviceId;
  }

  /**
   * Hands out the next never-before-used `operationId` on this connection.
   * Plain incrementing counter starting at 1 — real captures don't suggest
   * any particular numbering scheme matters, only that an `operationId`
   * stays constant for the life of one logical operation (see the class
   * doc). `0` is deliberately never handed out: the findings doc notes
   * older firmware sending a single `DeviceShutdown` with `operationId = 0`
   * as a possible "all open operations" broadcast, so it may not be a safe
   * value to use for a real operation.
   */
  allocateOperationId(): number {
    return this.nextOperationId++;
  }

  /** Requests a path's metadata. See the `fileStat` case in `FileTransferMessage` for which fields are actually confirmed. */
  requestStat(operationId: number, path: string): Promise<FileStatResult> {
    const result = this.awaitOperation(operationId, 'fileStat');
    this.connection.send(encodeRequestStat(operationId, path));
    return result.then((message) => {
      if (message.kind !== 'fileStat') throw new Error('unreachable');
      return { exists: message.exists, permissions: message.permissions, unknownBlocks: message.unknownBlocks, fileSize: message.fileSize };
    });
  }

  /** Lightweight existence/size check — see `encodeRequestFileSize`'s doc comment for how it differs from `requestStat`. */
  requestFileSize(operationId: number, path: string): Promise<{ fileSize: number }> {
    const result = this.awaitOperation(operationId, 'fileSize');
    this.connection.send(encodeRequestFileSize(operationId, path));
    return result.then((message) => {
      if (message.kind !== 'fileSize') throw new Error('unreachable');
      return { fileSize: message.fileSize };
    });
  }

  /**
   * Lists a path's children (an empty `path` lists the root). Aggregates
   * every `Listing` message for `operationId` until one arrives with
   * `last === true`, and separately waits for `EndOfListing` — resolving
   * once *both* have been seen, regardless of which order they arrive in.
   * See `handleListingFrame`'s doc comment for why the ordering tolerance
   * is necessary (confirmed directly against a real single-level
   * `RequestList`, not just a theoretical concern). If the listing comes
   * back empty, this also sends the `unknown0x7d3` acknowledgment
   * automatically, mirroring every real capture with an empty listing
   * (see `encodeUnknown0x7d3`'s doc comment).
   */
  requestList(operationId: number, path: string): Promise<ListResult> {
    const result = new Promise<ListResult>((resolve, reject) => {
      this.pendingListings.set(operationId, { entries: [], sawFinalListing: false, endOfListingSuccess: undefined, resolve, reject });
    });
    this.connection.send(encodeRequestList(operationId, path));
    return result;
  }

  /**
   * Reads one chunk by index. `chunkSize` is not a protocol constant (see
   * `docs/FILETRANSFER_FINDINGS.md` — it's varied by firmware); derive it
   * from `data.length` on the response rather than assuming a fixed value.
   * To download a whole file: call this with increasing `chunkIndex`
   * starting at `0n`, accumulating `data`, until the total bytes collected
   * reach the size learned from `requestStat`/`requestFileSize` — do not
   * assume chunk requests need to be sequential in general (real captures
   * show wildly non-sequential access), just that downloading a file start
   * to finish naturally is.
   */
  requestChunk(operationId: number, chunkIndex: bigint): Promise<ChunkResult> {
    const result = this.awaitOperation(operationId, 'fileTransferChunk');
    this.connection.send(encodeRequestChunkRange(operationId, chunkIndex, chunkIndex));
    return result.then((message) => {
      if (message.kind !== 'fileTransferChunk') throw new Error('unreachable');
      return { byteOffset: message.byteOffset, data: message.data };
    });
  }

  /** Signals this side is done with `operationId` — sent once, at the end of a read, per every real capture seen. */
  sendTransferComplete(operationId: number): void {
    this.connection.send(encodeTransferComplete(operationId));
  }

  /** Pushes our own changes back to a source we don't own the disk for. See the `pushChunkData` case in `FileTransferMessage` — this is the least-confirmed part of the protocol; nothing in this library decides *when* to call this. */
  sendPushChunkData(operationId: number, byteOffset: bigint, data: Buffer): void {
    this.connection.send(encodePushChunkData(operationId, byteOffset, data));
  }

  sendPushComplete(operationId: number): void {
    this.connection.send(encodePushComplete(operationId));
  }

  /**
   * Announces this side's own lock state for `operationId` — RESOLVED (see
   * `encodePageLock`'s doc comment): `value = 1` means "unlocked, ready
   * for updates", `0` means "locked" (e.g. a local reader has the file
   * open). This is the actual trigger for fetching a `DataUpdate`-announced
   * range — not `DataUpdate`'s arrival on its own. See
   * `examples/filetransfer-watch.ts` for the confirmed flow: download the
   * whole file once, call `sendPageLock(operationId, 1)`, then on each
   * `dataUpdate` event, fetch its `ranges` via `requestChunk` and write
   * them into the local copy at the reported `byteOffset`. Not sent
   * automatically by anything in this class — a caller has to decide when
   * it's actually safe to call this (see the example for one way to
   * demonstrate the "locked" side too).
   */
  sendPageLock(operationId: number, value: number): void {
    this.connection.send(encodePageLock(operationId, value));
  }

  /** 8-byte zero body, per every real example seen — not answered automatically; watch the `pingAck` event. */
  sendPing(operationId: number): void {
    this.connection.send(encodePing(operationId));
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's FileTransfer port and wraps the connection.
   * Sends the connection-opening handshake identifying `ourDeviceId`
   * (required on the dialing side — an accepting side never sends one
   * back), then the type-8 exchange every real dialer performs right
   * after (see `encodeUnknown0x8`'s doc comment). That second exchange is
   * fire-and-forget: this doesn't wait for the peer's reply before
   * resolving, since its purpose (and whether every real peer even sends
   * one back) isn't confirmed — watch the `unknown0x8` event if you need
   * to observe it.
   *
   * `remoteDeviceId` is optional, but worth passing whenever the caller
   * already knows it — see `SyncingConnection.connect`'s doc comment for
   * why (same reasoning applies here).
   */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    remoteDeviceId?: DeviceId,
  ): Promise<FileTransferConnection> {
    const raw = await FrameConnection.connect(host, port, decodeFileTransferMessage);
    raw.send(encodeFileTransferConnect(ourDeviceId, raw.localPort ?? 0));
    raw.send(encodeUnknown0x8(0, '2'));
    return new FileTransferConnection(raw, remoteDeviceId);
  }

  private awaitOperation(operationId: number, expectedKind: FileTransferMessage['kind']): Promise<FileTransferMessage> {
    return new Promise<FileTransferMessage>((resolve, reject) => {
      this.pending.set(operationId, { resolve, reject });
    }).then((message) => {
      if (message.kind !== expectedKind) {
        throw new Error(`FileTransfer: expected a ${expectedKind} response for operationId ${operationId}, got ${message.kind}`);
      }
      return message;
    });
  }

  private failOperation(operationId: number, error: Error): void {
    this.pending.get(operationId)?.reject(error);
    this.pending.delete(operationId);
    this.pendingListings.get(operationId)?.reject(error);
    this.pendingListings.delete(operationId);
  }

  /**
   * Rejects every still-outstanding `requestStat`/`requestFileSize`/
   * `requestList`/`requestChunk` call on this connection, for whatever
   * operationId each happens to be on. Without this, a connection that
   * closes or errors while something is awaited (a real disconnect, or a
   * decode failure elsewhere that tears the socket down — see
   * `FrameConnection`'s class doc) leaves that caller's promise pending
   * forever: nothing else was ever going to settle it, since no more
   * frames will ever arrive. Found live via a real OfflineAnalyzer with no
   * source attached (see `decodeUnknown0x8Value`'s doc comment) — before
   * this, that scenario didn't just fail to resolve, it hung indefinitely.
   */
  private failAllPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const pendingListing of this.pendingListings.values()) pendingListing.reject(error);
    this.pendingListings.clear();
  }

  private handleFrame(message: FileTransferMessage): void {
    if (message.kind === 'connect') {
      this.knownRemoteDeviceId = message.deviceId;
      this.emit('connect', message.deviceId);
      return;
    }

    if (message.kind === 'unknown0x8') {
      // Mechanical mimicry of the observed acceptor-replies pattern — see encodeUnknown0x8's doc comment. Done regardless of whether we dialed or were dialed: both roles have been seen replying to this on real hardware.
      this.connection.send(encodeUnknown0x8(message.operationId, '1'));
      this.emit('unknown0x8', { operationId: message.operationId, value: message.value });
      return;
    }

    if (message.kind === 'deviceShutdown') {
      this.failOperation(message.operationId, new Error(`FileTransfer: operationId ${message.operationId} was torn down (DeviceShutdown)`));
      this.emit('deviceShutdown', { operationId: message.operationId });
      return;
    }

    if (message.kind === 'listing' || message.kind === 'endOfListing') {
      this.handleListingFrame(message);
      return;
    }

    // Only these three kinds are ever awaited via `awaitOperation` (see its
    // call sites) — restricting the `pending` lookup to just them means an
    // unrelated message sharing the same operationId (e.g. `pageLockAck`
    // arriving while a `requestChunk` is in flight, which real hardware
    // does: `sendPageLock` and `requestChunk` both legitimately run
    // concurrently on one long-lived watch operationId — see
    // `sendPageLock`'s doc comment) can never steal the slot a genuinely
    // different in-flight request is waiting on. Found live: without this
    // guard, a `PageLockAck` arriving before the real `fileTransferChunk`
    // response caused `requestChunk`'s promise to resolve with the wrong
    // message and throw, silently dropping the real chunk response that
    // arrived moments later (nothing was left pending to claim it).
    if (message.kind === 'fileStat' || message.kind === 'fileSize' || message.kind === 'fileTransferChunk') {
      const pending = this.pending.get(message.operationId);
      if (pending) {
        this.pending.delete(message.operationId);
        pending.resolve(message);
        return;
      }
    }

    this.emitPlainEvent(message);
  }

  /**
   * `EndOfListing` does NOT reliably arrive after the `Listing` message(s)
   * it terminates — confirmed directly against a real single-level
   * `RequestList` (see `docs/FILETRANSFER_FINDINGS.md`'s "EndOfListing"
   * writeup): the device sent a successful `EndOfListing` for an
   * operationId *before* sending the one real `Listing` entry
   * ("Engine Library") for that same operationId. An earlier version of
   * this method treated `EndOfListing`'s arrival as the trigger to resolve
   * and delete the pending request — against that real ordering, it
   * resolved with zero entries (and wrongly sent `unknown0x7d3`, as if the
   * listing were genuinely empty) before the real data even showed up,
   * which silently discarded it when it arrived a moment later. That's
   * exactly the "browsing a subfolder shows empty" bug this fixes.
   *
   * The fix: don't treat either message's arrival, alone, as authoritative.
   * A `Listing` message already carries its own completeness signal
   * (`last`), independent of `EndOfListing`'s position on the wire — so
   * this waits for *both* "a `Listing` with `last === true` has been seen"
   * and "`EndOfListing` has been seen" before resolving, regardless of
   * which happens first. The one exception: a failing `EndOfListing`
   * (`success: false`, e.g. a nonexistent path or a vanished device) is
   * treated as immediately authoritative — there's no real capture
   * evidence of a failure being followed by real entries, and waiting
   * forever for a `last` `Listing` that will never come would just hang.
   */
  private handleListingFrame(message: Extract<FileTransferMessage, { kind: 'listing' | 'endOfListing' }>): void {
    const pendingListing = this.pendingListings.get(message.operationId);

    if (message.kind === 'listing') {
      this.emit('listing', { operationId: message.operationId, entries: message.entries, first: message.first, last: message.last });
      if (!pendingListing) return;
      pendingListing.entries.push(...message.entries);
      if (message.last) pendingListing.sawFinalListing = true;
      this.maybeFinishListing(message.operationId, pendingListing);
      return;
    }

    this.emit('endOfListing', { operationId: message.operationId, success: message.success });
    if (!pendingListing) return;
    pendingListing.endOfListingSuccess = message.success;
    if (!message.success) {
      this.finishListing(message.operationId, pendingListing);
      return;
    }
    this.maybeFinishListing(message.operationId, pendingListing);
  }

  private maybeFinishListing(operationId: number, pendingListing: PendingListing): void {
    if (pendingListing.sawFinalListing && pendingListing.endOfListingSuccess !== undefined) {
      this.finishListing(operationId, pendingListing);
    }
  }

  private finishListing(operationId: number, pendingListing: PendingListing): void {
    this.pendingListings.delete(operationId);
    const success = pendingListing.endOfListingSuccess ?? false;
    if (pendingListing.entries.length === 0 && success) {
      // Mechanical mimicry — see encodeUnknown0x7d3's doc comment.
      this.connection.send(encodeUnknown0x7d3(operationId));
    }
    pendingListing.resolve({ entries: pendingListing.entries, success });
  }

  /** Anything that isn't correlated to a pending request/listing just gets surfaced as an event — see the class doc. */
  private emitPlainEvent(message: FileTransferMessage): void {
    switch (message.kind) {
      case 'unknown0x7d3':
        this.emit('unknown0x7d3', { operationId: message.operationId });
        return;
      case 'requestStat':
        this.emit('requestStat', { operationId: message.operationId, path: message.path });
        return;
      case 'requestFileSize':
        this.emit('requestFileSize', { operationId: message.operationId, path: message.path });
        return;
      case 'requestList':
        this.emit('requestList', { operationId: message.operationId, path: message.path });
        // Mechanical mimicry of a correct source implementation — see the
        // class doc's third bullet. This library has nothing real to
        // list, but a well-formed "empty" answer is required to avoid the
        // documented retry-forever loop; it's not optional silence.
        this.connection.send(encodeListing(message.operationId, [], { first: true, last: true, isDirectory: false }));
        this.connection.send(encodeEndOfListing(message.operationId, true));
        return;
      case 'requestChunkRange':
        this.emit('requestChunkRange', {
          operationId: message.operationId,
          startChunkIndex: message.startChunkIndex,
          endChunkIndex: message.endChunkIndex,
        });
        return;
      case 'transferComplete':
        this.emit('transferComplete', { operationId: message.operationId });
        return;
      case 'pushChunkData':
        this.emit('pushChunkData', { operationId: message.operationId, byteOffset: message.byteOffset, data: message.data });
        return;
      case 'pushComplete':
        this.emit('pushComplete', { operationId: message.operationId });
        return;
      case 'pageLock':
        this.emit('pageLock', { operationId: message.operationId, value: message.value });
        return;
      case 'pageLockAck':
        this.emit('pageLockAck', { operationId: message.operationId, value: message.value });
        return;
      case 'ping':
        this.emit('ping', { operationId: message.operationId });
        return;
      case 'pingAck':
        this.emit('pingAck', { operationId: message.operationId });
        return;
      case 'dataUpdate':
        this.emit('dataUpdate', { operationId: message.operationId, ranges: message.ranges, currentFileSize: message.currentFileSize });
        return;
      case 'unknown':
        this.emit('unknown', { operationId: message.operationId, type: message.type, body: message.body });
        return;
      // fileStat/fileSize/fileTransferChunk arriving with nothing pending
      // means a response showed up for an operationId nobody's awaiting
      // (a stray retransmit, or a caller that stopped listening) — nothing
      // useful to do with it, so it's dropped rather than given its own
      // rarely-meaningful event.
      default:
        return;
    }
  }
}

interface FileTransferServerEvents extends EventMap {
  connection: [FileTransferConnection];
  error: [Error];
}

/**
 * Accepts incoming FileTransfer connections and wraps each one — the
 * responder half needed for peers that expect to be the one dialing out.
 * Purely transport: this library does not implement being a real
 * *source* with actual files/directories to offer — `RequestStat` and
 * `RequestChunkRange` from a peer go unanswered beyond being surfaced as
 * events (`requestStat`, `requestChunkRange`, ...). The one exception is
 * `RequestList`, which every accepted `FileTransferConnection` answers
 * automatically with an empty, correctly-shaped `Listing`/`EndOfListing`
 * pair — see `FileTransferConnection`'s class doc for why that one case
 * gets real (if minimal) behavior rather than just an event: an
 * unanswered `RequestList` causes a real player to retry forever, per
 * `docs/FILETRANSFER_FINDINGS.md`. Growing this into a real source (with
 * actual entries, `RequestStat`/`RequestChunkRange` answers, and the
 * per-path `operationId` reuse a real server needs to handle — see the
 * findings doc) is still future work.
 */
export class FileTransferServer extends TypedEventEmitter<FileTransferServerEvents> {
  private readonly server: FrameServer<FileTransferMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<FileTransferMessage>(decodeFileTransferMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new FileTransferConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /** Starts listening and resolves with the bound port (pass 0 for an OS-assigned ephemeral port). Registers FileTransfer in the shared registry under that port, same as every other `*Server.listen` here. */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: FILETRANSFER_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, FILETRANSFER_SERVICE_NAME);
    return this.server.close();
  }
}
