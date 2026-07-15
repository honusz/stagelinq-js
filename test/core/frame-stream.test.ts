import { describe, expect, it } from 'vitest';
import { ByteWriter } from '../../src/core/codec.js';
import { FrameStream } from '../../src/core/frame-stream.js';

/** A minimal test frame: one length-prefixed string, nothing more. */
function encodeTestFrame(value: string): Buffer {
  return new ByteWriter().writeNetworkString(value).toBuffer();
}

function makeStream(): FrameStream<string> {
  return new FrameStream((reader) => reader.readNetworkString());
}

class ProtocolViolation extends Error {}

describe('FrameStream', () => {
  it('decodes a single frame delivered in one push', () => {
    const stream = makeStream();
    expect(stream.push(encodeTestFrame('hello'))).toEqual(['hello']);
    expect(stream.pendingBytes).toBe(0);
  });

  it('decodes multiple frames delivered in a single push (coalesced writes)', () => {
    const stream = makeStream();
    const chunk = Buffer.concat([encodeTestFrame('a'), encodeTestFrame('b'), encodeTestFrame('c')]);
    expect(stream.push(chunk)).toEqual(['a', 'b', 'c']);
    expect(stream.pendingBytes).toBe(0);
  });

  it('waits for more data when a frame arrives split across pushes', () => {
    const stream = makeStream();
    const full = encodeTestFrame('split-across-two-chunks');
    const first = full.subarray(0, 5);
    const second = full.subarray(5);

    expect(stream.push(first)).toEqual([]);
    expect(stream.pendingBytes).toBe(first.length);

    expect(stream.push(second)).toEqual(['split-across-two-chunks']);
    expect(stream.pendingBytes).toBe(0);
  });

  it('handles a frame split across many small chunks', () => {
    const stream = makeStream();
    const full = encodeTestFrame('a longer value to split byte by byte');
    const collected: string[] = [];
    for (const byte of full) {
      collected.push(...stream.push(Buffer.from([byte])));
    }
    expect(collected).toEqual(['a longer value to split byte by byte']);
  });

  it('keeps the remainder buffered when a full frame is followed by a partial one', () => {
    const stream = makeStream();
    const full = encodeTestFrame('complete');
    const partial = encodeTestFrame('incomplete-next-frame').subarray(0, 4);

    expect(stream.push(Buffer.concat([full, partial]))).toEqual(['complete']);
    expect(stream.pendingBytes).toBe(partial.length);
  });

  it('lets a non-RangeError thrown by the decoder propagate', () => {
    const stream = new FrameStream<never>(() => {
      throw new ProtocolViolation('unexpected message type');
    });
    expect(() => stream.push(Buffer.from([1, 2, 3, 4]))).toThrow(ProtocolViolation);
  });
});
