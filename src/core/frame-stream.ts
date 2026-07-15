import { ByteReader } from './codec.js';

/**
 * Reads exactly one frame from `reader`. Implementations should just read
 * normally and let `ByteReader`'s built-in bounds checking do the work: if
 * the buffered bytes run out mid-frame, `ByteReader` throws a `RangeError`,
 * which `FrameStream` treats as "not a complete frame yet — wait for more
 * data" rather than a real error. Throw anything else (a custom error
 * type) to signal a genuine protocol violation instead of a merely
 * incomplete read; `FrameStream` lets those propagate.
 */
export type FrameDecoder<T> = (reader: ByteReader) => T;

/**
 * Turns a byte stream (TCP) into discrete frames.
 *
 * StageLinq TCP services don't send one frame per socket write — a single
 * `data` event can contain several frames back to back (observed directly:
 * a Directory response with its request-ack header and six
 * `ServiceAnnouncement` entries all arrived in one TCP segment), and
 * conversely a single frame (a StateMap value, a FileTransfer chunk) can
 * be split across several `data` events. `FrameStream` accumulates
 * incoming chunks and repeatedly tries to decode one frame off the front
 * of the buffer, stopping cleanly when what's left isn't a complete frame
 * yet.
 */
export class FrameStream<T> {
  private buffer = Buffer.alloc(0);

  constructor(private readonly decode: FrameDecoder<T>) {}

  /** Number of buffered bytes not yet consumed as a complete frame. */
  get pendingBytes(): number {
    return this.buffer.length;
  }

  /**
   * Feeds newly received bytes in and returns every complete frame that
   * can now be decoded (including any left over from previous calls).
   */
  push(chunk: Buffer): T[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);

    const frames: T[] = [];
    for (;;) {
      const reader = new ByteReader(this.buffer);
      let frame: T;
      try {
        frame = this.decode(reader);
      } catch (error) {
        if (error instanceof RangeError) break; // incomplete frame; wait for more data
        throw error;
      }
      frames.push(frame);
      this.buffer = this.buffer.subarray(reader.offset);
    }
    return frames;
  }
}
