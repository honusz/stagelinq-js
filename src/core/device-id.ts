import { randomBytes } from 'node:crypto';

const BYTE_LENGTH = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A StageLinq device's persistent identity.
 *
 * This is the same 16-byte value carried as the "token" field in
 * discovery, service-request, and service-announcement frames — earlier
 * reverse-engineering efforts (go-stagelinq, PyStageLinQ) treated it as an
 * opaque, per-session random value. It isn't: it's a stable UUID that
 * identifies the device itself. It shows up verbatim, formatted as a
 * hyphenated UUID string, as the host component of `net://` paths used by
 * StateMap and FileTransfer (e.g. `net://{deviceId}/Engine Library/...`),
 * and it's what lets two peers deterministically agree on connection roles
 * by comparing IDs (see `initiatesConnectionTo`).
 *
 * Open question, still unresolved: the "token" docs from prior
 * implementations claimed a peer with the top bit of the first byte set
 * would have its service requests silently ignored/reset, and every real
 * device ID captured so far (an SC6000, the X1800 mixer) happens to have
 * that bit clear. But a manually-set ID with the bit *set* has also been
 * reported to work against real hardware, which undercuts the theory as
 * the explanation for a since-observed ECONNRESET — that's now believed to
 * be about whether the peer has seen us in a Discovery announcement yet,
 * not this bit. `random()` still clears it, since every organically-
 * generated device ID we've seen has it clear, but treat that as a
 * "match observed convention" default rather than a confirmed protocol
 * requirement.
 */
export class DeviceId {
  private readonly bytes: Buffer;

  private constructor(bytes: Buffer) {
    if (bytes.length !== BYTE_LENGTH) {
      throw new RangeError(`DeviceId must be exactly ${BYTE_LENGTH} bytes, got ${bytes.length}`);
    }
    this.bytes = bytes;
  }

  static fromBuffer(bytes: Buffer | Uint8Array): DeviceId {
    return new DeviceId(Buffer.from(bytes));
  }

  /** Parses a canonical hyphenated UUID string, e.g. from a net:// path. */
  static fromUuid(uuid: string): DeviceId {
    if (!UUID_PATTERN.test(uuid)) {
      throw new RangeError(`Not a valid UUID: ${uuid}`);
    }
    return new DeviceId(Buffer.from(uuid.replace(/-/g, ''), 'hex'));
  }

  static random(): DeviceId {
    const bytes = randomBytes(BYTE_LENGTH);
    // See class doc: a set top bit gets a Directory request silently
    // reset by real hardware, confirmed via live testing.
    const firstByte = bytes[0] ?? 0;
    bytes[0] = firstByte & 0b0111_1111;
    return new DeviceId(bytes);
  }

  /** True if this ID's top bit is clear — the form real devices require to accept a Directory request. */
  hasValidTopBit(): boolean {
    const firstByte = this.bytes[0] ?? 0;
    return (firstByte & 0b1000_0000) === 0;
  }

  equals(other: DeviceId): boolean {
    return this.bytes.equals(other.bytes);
  }

  /** Orders two device IDs as unsigned 128-bit big-endian integers. */
  static compare(a: DeviceId, b: DeviceId): -1 | 0 | 1 {
    const cmp = Buffer.compare(a.bytes, b.bytes);
    return cmp < 0 ? -1 : cmp > 0 ? 1 : 0;
  }

  /**
   * True if this device is the one responsible for dialing out to `other`,
   * per the observed rule that the numerically lower device ID initiates.
   */
  initiatesConnectionTo(other: DeviceId): boolean {
    if (this.equals(other)) {
      throw new Error('Cannot determine connection initiator between a device and itself');
    }
    return DeviceId.compare(this, other) < 0;
  }

  toBuffer(): Buffer {
    return Buffer.from(this.bytes);
  }

  /** Canonical hyphenated UUID form, e.g. as used in net:// paths. */
  toUuid(): string {
    const hex = this.bytes.toString('hex');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join(
      '-',
    );
  }

  toString(): string {
    return this.toUuid();
  }
}
