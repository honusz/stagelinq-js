/**
 * Low-level binary reader for StageLinq's wire format.
 *
 * StageLinq frames are big-endian throughout: fixed-width integers are
 * network byte order, and strings are length-prefixed (byte length, not
 * character count) UTF-16BE.
 */
export class ByteReader {
  private readonly buffer: Buffer;
  private cursor = 0;

  constructor(buffer: Buffer | Uint8Array) {
    this.buffer = Buffer.from(buffer);
  }

  /** Current read position, in bytes from the start of the buffer. */
  get offset(): number {
    return this.cursor;
  }

  /** Number of unread bytes remaining. */
  get remaining(): number {
    return this.buffer.length - this.cursor;
  }

  hasRemaining(): boolean {
    return this.remaining > 0;
  }

  private need(n: number): void {
    if (this.remaining < n) {
      throw new RangeError(
        `ByteReader: attempted to read ${n} byte(s) at offset ${this.cursor}, only ${this.remaining} remain`,
      );
    }
  }

  readUInt8(): number {
    this.need(1);
    const value = this.buffer.readUInt8(this.cursor);
    this.cursor += 1;
    return value;
  }

  readUInt16(): number {
    this.need(2);
    const value = this.buffer.readUInt16BE(this.cursor);
    this.cursor += 2;
    return value;
  }

  readUInt32(): number {
    this.need(4);
    const value = this.buffer.readUInt32BE(this.cursor);
    this.cursor += 4;
    return value;
  }

  readInt32(): number {
    this.need(4);
    const value = this.buffer.readInt32BE(this.cursor);
    this.cursor += 4;
    return value;
  }

  readUInt64(): bigint {
    this.need(8);
    const value = this.buffer.readBigUInt64BE(this.cursor);
    this.cursor += 8;
    return value;
  }

  readFloat64(): number {
    this.need(8);
    const value = this.buffer.readDoubleBE(this.cursor);
    this.cursor += 8;
    return value;
  }

  /** Reads and returns a copy of the next `length` bytes. */
  readBytes(length: number): Buffer {
    this.need(length);
    const value = Buffer.from(this.buffer.subarray(this.cursor, this.cursor + length));
    this.cursor += length;
    return value;
  }

  /**
   * Returns a copy of the next `length` bytes without advancing the
   * cursor. Meant for a decoder that needs to look ahead to disambiguate
   * two message shapes before committing to either read — e.g. a leading
   * zero alone isn't proof of anything in particular; whatever's actually
   * further in may need inspecting first.
   */
  peekBytes(length: number): Buffer {
    this.need(length);
    return Buffer.from(this.buffer.subarray(this.cursor, this.cursor + length));
  }

  /** Reads a fixed-length ASCII tag (e.g. the "airD" discovery magic). */
  readAscii(length: number): string {
    return this.readBytes(length).toString('ascii');
  }

  /**
   * Reads a StageLinq network string: a uint32 byte length, followed by
   * that many bytes of UTF-16BE-encoded text.
   */
  readNetworkString(): string {
    const byteLength = this.readUInt32();
    if (byteLength === 0) return '';
    const bytes = this.readBytes(byteLength);
    return bytes.swap16().toString('utf16le');
  }
}

/**
 * Growable binary writer producing StageLinq wire-format frames. Mirrors
 * {@link ByteReader}'s primitives.
 */
export class ByteWriter {
  private readonly chunks: Buffer[] = [];

  writeUInt8(value: number): this {
    const buf = Buffer.alloc(1);
    buf.writeUInt8(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeUInt16(value: number): this {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeUInt32(value: number): this {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeInt32(value: number): this {
    const buf = Buffer.alloc(4);
    buf.writeInt32BE(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeUInt64(value: bigint): this {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeFloat64(value: number): this {
    const buf = Buffer.alloc(8);
    buf.writeDoubleBE(value, 0);
    this.chunks.push(buf);
    return this;
  }

  writeBytes(value: Buffer | Uint8Array): this {
    this.chunks.push(Buffer.from(value));
    return this;
  }

  writeAscii(value: string): this {
    this.chunks.push(Buffer.from(value, 'ascii'));
    return this;
  }

  /** Writes a StageLinq network string: uint32 byte length + UTF-16BE bytes. */
  writeNetworkString(value: string): this {
    const utf16be = Buffer.from(value, 'utf16le').swap16();
    this.writeUInt32(utf16be.length);
    this.chunks.push(utf16be);
    return this;
  }

  /** Total number of bytes written so far. */
  get length(): number {
    return this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}
