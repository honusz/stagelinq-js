import { randomBytes } from 'node:crypto';

const BYTE_LENGTH = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many leading bytes a `'high'`/`'low'` tier overrides in
 * `DeviceId.random`. Stops strictly before byte 6, so the version nibble
 * and variant bits (see `hasV4Shape`) survive the override intact — see
 * `docs/DEVICEID_FINDINGS.md` for why real ecosystem IDs stop at exactly
 * this boundary too.
 */
const PINNED_OVERRIDE_BYTE_COUNT = 6;

/**
 * Which numeric region a freshly generated `DeviceId` should occupy,
 * relative to whatever peers it'll be compared against via `compare`/
 * `initiatesConnectionTo` (see `docs/DEVICEID_FINDINGS.md` for the
 * evidence behind this):
 *
 * - `'mid'` (default) — no leading-byte override, a fully random tail.
 *   What most real per-unit hardware/software uses; which of two
 *   `'mid'`-tier peers dials the other is effectively arbitrary, decided
 *   per install.
 * - `'high'` — leading 6 bytes forced to `0xff`. Guarantees this id loses
 *   every comparison against a `'mid'`-tier peer, i.e. this side always
 *   gets dialed, never dials out. Mirrors real singleton apps like
 *   TimeCode/SoundSwitch.
 * - `'low'` — leading 6 bytes forced to `0x00`. The mirror image: wins
 *   every comparison against a `'mid'`-tier peer, i.e. this side always
 *   dials out, never gets dialed. Mirrors ResolumeArena.
 *
 * Real ecosystem apps using `'high'`/`'low'`-shaped ids appear to mint one
 * such id once and hardcode it for their entire install base, rather than
 * generating a fresh one per run — `random()` doesn't know or care which
 * you intend, both are just as valid a use of the same tier.
 */
export type DeviceIdTier = 'high' | 'mid' | 'low';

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
 * Resolved, previously-suspected theory: the "token" docs from prior
 * implementations claimed a peer with the top bit of the first byte set
 * would have its service requests silently ignored/reset. This library
 * used to warn about it and clamp it in `random()`. Live testing has since
 * confirmed a manually-set ID with a `0xffff`-prefixed first two bytes
 * (top bit very much set) works fine against real hardware — the theory
 * doesn't hold, so nothing here treats the top bit as meaningful. The
 * ECONNRESET that originally motivated the theory is now believed to be
 * about whether the peer has seen us in a Discovery announcement yet, not
 * any bit in the ID itself.
 *
 * Confirmed, separately, via analysis of every known real DeviceId plus
 * packet capture (see `docs/DEVICEID_FINDINGS.md`): these ids are shaped
 * like RFC 4122 v4 UUIDs — version nibble `0x4` on byte 6, variant bits
 * `10` on byte 8 — on every confirmed device but one (a mixer that zeroes
 * the version nibble deliberately, to guarantee it always dials out; see
 * `hasV4Shape`). `random()` reproduces that shape by default. Nothing
 * here validates or enforces it on `fromBuffer`/`fromUuid` though — that
 * mixer's id fails the check and still has to interoperate fully, so this
 * library never gates connection acceptance on it either; `hasV4Shape` is
 * purely informational for callers who want it.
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

  /**
   * Generates a fresh DeviceId, shaped as an RFC 4122 v4 UUID (see the
   * class doc). `tier` optionally forces the leading 6 bytes to pin this
   * id's position in the dial-order comparison — see `DeviceIdTier`;
   * defaults to `'mid'`, an ordinary per-unit random id with no override.
   */
  static random(tier: DeviceIdTier = 'mid'): DeviceId {
    const bytes = randomBytes(BYTE_LENGTH);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40; // version nibble
    bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variant bits
    if (tier !== 'mid') {
      bytes.fill(tier === 'high' ? 0xff : 0x00, 0, PINNED_OVERRIDE_BYTE_COUNT);
    }
    return new DeviceId(bytes);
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

  /**
   * Whether this id carries the version nibble (`0x4`, byte 6) and
   * variant bits (`10`, byte 8) of a standard RFC 4122 v4 UUID. Purely
   * informational — most real devices match this, but at least one
   * confirmed real mixer deliberately doesn't and still interoperates
   * fine (see the class doc and `docs/DEVICEID_FINDINGS.md`), so a
   * `false` result should never be treated as invalid or rejected.
   */
  hasV4Shape(): boolean {
    return (this.bytes[6]! & 0xf0) === 0x40 && (this.bytes[8]! & 0xc0) === 0x80;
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
