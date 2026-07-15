import { describe, expect, it } from 'vitest';
import { DeviceId } from '../../src/core/device-id.js';

describe('DeviceId', () => {
  it('generates a random 16-byte id', () => {
    const id = DeviceId.random();
    expect(id.toBuffer()).toHaveLength(16);
  });

  it('generates different ids on successive calls', () => {
    expect(DeviceId.random().equals(DeviceId.random())).toBe(false);
  });

  it('always clears the top bit so real devices accept requests using it (confirmed via live ECONNRESET testing)', () => {
    for (let i = 0; i < 100; i++) {
      expect(DeviceId.random().hasValidTopBit()).toBe(true);
    }
  });

  describe('hasValidTopBit', () => {
    it('is true for an id with the top bit clear', () => {
      const id = DeviceId.fromBuffer(Buffer.alloc(16, 0x00));
      expect(id.hasValidTopBit()).toBe(true);
    });

    it('is false for an id with the top bit set', () => {
      const bytes = Buffer.alloc(16, 0x00);
      bytes[0] = 0b1000_0000;
      expect(DeviceId.fromBuffer(bytes).hasValidTopBit()).toBe(false);
    });
  });

  it('rejects buffers of the wrong length', () => {
    expect(() => DeviceId.fromBuffer(Buffer.alloc(8))).toThrow(RangeError);
  });

  it('compares equality by value, not identity', () => {
    const bytes = Buffer.alloc(16, 0x07);
    expect(DeviceId.fromBuffer(bytes).equals(DeviceId.fromBuffer(Buffer.from(bytes)))).toBe(true);
  });

  describe('UUID formatting', () => {
    it('parses a canonical UUID string', () => {
      const uuid = '00000000-0000-0000-8000-00b4be19a3d1';
      const id = DeviceId.fromUuid(uuid);
      expect(id.toUuid()).toBe(uuid);
    });

    it('round-trips through toBuffer/fromBuffer/toUuid', () => {
      const uuid = '00000000-0000-0000-8000-00059501ab6f';
      const id = DeviceId.fromBuffer(DeviceId.fromUuid(uuid).toBuffer());
      expect(id.toUuid()).toBe(uuid);
    });

    it('rejects malformed UUID strings', () => {
      expect(() => DeviceId.fromUuid('not-a-uuid')).toThrow(RangeError);
      expect(() => DeviceId.fromUuid('00000000-0000-0000-8000-00b4be19a3d')).toThrow(RangeError);
    });

    it('is case-insensitive on input but lowercase on output', () => {
      const id = DeviceId.fromUuid('00000000-0000-0000-8000-00B4BE19A3D1');
      expect(id.toUuid()).toBe('00000000-0000-0000-8000-00b4be19a3d1');
    });
  });

  describe('connection-role negotiation', () => {
    it('orders two ids as unsigned 128-bit big-endian integers', () => {
      const lower = DeviceId.fromUuid('00000000-0000-0000-8000-00059501ab6f');
      const higher = DeviceId.fromUuid('00000000-0000-0000-8000-00b4be19a3d1');
      expect(DeviceId.compare(lower, higher)).toBe(-1);
      expect(DeviceId.compare(higher, lower)).toBe(1);
      expect(DeviceId.compare(lower, lower)).toBe(0);
    });

    it('says the numerically lower id initiates the connection', () => {
      const lower = DeviceId.fromUuid('00000000-0000-0000-8000-00059501ab6f');
      const higher = DeviceId.fromUuid('00000000-0000-0000-8000-00b4be19a3d1');
      expect(lower.initiatesConnectionTo(higher)).toBe(true);
      expect(higher.initiatesConnectionTo(lower)).toBe(false);
    });

    it('throws when asked to negotiate against itself', () => {
      const id = DeviceId.random();
      expect(() => id.initiatesConnectionTo(DeviceId.fromBuffer(id.toBuffer()))).toThrow();
    });
  });
});
