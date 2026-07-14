import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter } from '../../src/core/codec.js';

describe('ByteWriter / ByteReader round-trip', () => {
  it('round-trips uint8/uint16/uint32/int32', () => {
    const writer = new ByteWriter();
    writer.writeUInt8(0xff).writeUInt16(0xabcd).writeUInt32(0xdeadbeef).writeInt32(-42);

    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readUInt8()).toBe(0xff);
    expect(reader.readUInt16()).toBe(0xabcd);
    expect(reader.readUInt32()).toBe(0xdeadbeef);
    expect(reader.readInt32()).toBe(-42);
    expect(reader.hasRemaining()).toBe(false);
  });

  it('round-trips uint64 as bigint', () => {
    const value = 0x0123_4567_89ab_cdefn;
    const writer = new ByteWriter().writeUInt64(value);
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readUInt64()).toBe(value);
  });

  it('round-trips float64', () => {
    const writer = new ByteWriter().writeFloat64(128.5);
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readFloat64()).toBeCloseTo(128.5);
  });

  it('round-trips raw bytes', () => {
    const payload = Buffer.from([1, 2, 3, 4, 5]);
    const writer = new ByteWriter().writeBytes(payload);
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readBytes(5)).toEqual(payload);
  });

  it('round-trips a fixed-length ASCII tag', () => {
    const writer = new ByteWriter().writeAscii('airD');
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readAscii(4)).toBe('airD');
  });

  it('round-trips network strings as length-prefixed UTF-16BE', () => {
    const writer = new ByteWriter().writeNetworkString('primego');
    const buffer = writer.toBuffer();

    // 4-byte length prefix + 2 bytes per character, big-endian.
    expect(buffer.readUInt32BE(0)).toBe('primego'.length * 2);
    expect(buffer.readUInt16BE(4)).toBe('p'.charCodeAt(0));

    const reader = new ByteReader(buffer);
    expect(reader.readNetworkString()).toBe('primego');
  });

  it('round-trips an empty network string', () => {
    const writer = new ByteWriter().writeNetworkString('');
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readNetworkString()).toBe('');
  });

  it('round-trips multiple mixed fields in sequence', () => {
    const writer = new ByteWriter()
      .writeUInt32(2)
      .writeNetworkString('StateMap')
      .writeUInt16(4321);
    const reader = new ByteReader(writer.toBuffer());
    expect(reader.readUInt32()).toBe(2);
    expect(reader.readNetworkString()).toBe('StateMap');
    expect(reader.readUInt16()).toBe(4321);
  });

  it('exposes offset and remaining as it reads', () => {
    const reader = new ByteReader(new ByteWriter().writeUInt32(1).writeUInt32(2).toBuffer());
    expect(reader.offset).toBe(0);
    expect(reader.remaining).toBe(8);
    reader.readUInt32();
    expect(reader.offset).toBe(4);
    expect(reader.remaining).toBe(4);
  });

  it('throws a RangeError when reading past the end of the buffer', () => {
    const reader = new ByteReader(Buffer.alloc(2));
    expect(() => reader.readUInt32()).toThrow(RangeError);
  });

  it('throws a RangeError when a network string claims more bytes than are present', () => {
    const writer = new ByteWriter().writeUInt32(100);
    const reader = new ByteReader(writer.toBuffer());
    expect(() => reader.readNetworkString()).toThrow(RangeError);
  });
});
