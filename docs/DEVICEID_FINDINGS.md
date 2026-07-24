# DeviceId structure and generation: analysis findings

Working notes from analyzing every known DeviceId byte-by-byte,
cross-referenced against two packet captures of a Denon X1800 mixer
talking to Resolume Arena and to SoundSwitch PC. Intended as input to
revising `src/core/device-id.ts` (generation) and whatever code accepts
inbound Directory connections (acceptor-side handling). Confirmed facts are
marked as such; everything else is a working hypothesis with its supporting
evidence noted so it can be revisited. Real device IDs below have their
random, structurally-uninteresting bytes redacted (shown as `##`) — only
the bytes actually being discussed (leading-byte overrides, the version
nibble, the variant bits) are left intact.

One entry — `SuperTimecodeConverter`, sourced from another repo with no way
to validate provenance — is excluded from everything below. It
independently fails every structural check the other 15 entries pass
cleanly (see "UUID shape" below). Treat it as noise, not signal.

## Confirmed: DeviceId is a 16-byte value with the shape of a v4 UUID

Every one of the 15 confirmed entries (honusz, triode, icedream) is 16
bytes / 128 bits, matching `src/core/device-id.ts`'s existing model. Beyond
that, every entry's bytes 6–9 are consistent with RFC 4122:

- **Version nibble** — high nibble of byte 6 — is `0x4` (random/v4 UUID) on
  14 of 15 entries. The one exception is the X1800 mixer, explained below;
  it's a deliberate deviation, not noise.
- **Variant bits** — top 2 bits of byte 8 — are `10` on all 15 entries,
  i.e. byte 8 always falls in `0x80`–`0xBF`. No exceptions at all.

This means device IDs in this ecosystem aren't arbitrary 16 random bytes —
they're constructed as (or at least shaped like) standard UUIDv4 values.
Worth mirroring in generation: **new DeviceIds should be produced as proper
v4 UUIDs** (version nibble `0x4`, variant `0x80`–`0xBF` on byte 8), not raw
random bytes, so generated IDs are indistinguishable from what real
ecosystem software produces.

## Confirmed: leading-byte overrides are a deliberate dial-order mechanism, and they preserve the version/variant marker

`DeviceId.initiatesConnectionTo` already encodes the rule: the numerically
lower ID (unsigned 128-bit big-endian) dials the other. Three entries are
visibly hand-constructed around this rule, by overriding leading bytes of
an otherwise-normal-looking UUID:

| Device | Leading bytes | Stops before byte | Effect |
|---|---|---|---|
| SC6000(A) SoundSwitchEmbedded, SoundSwitchPC | `ffffffff` (4 bytes) | 4 | Forces a very high value → always dialed, never dials |
| TimeCode `{pc host}` | `ffffffffffff` (6 bytes) | 6 | Same, but the override stops *exactly* before the version nibble |
| ResolumeArena `{pc host}` | `000000000000` (6 bytes) | 6 | Forces a very low value → always dials, never dialed. Override also stops exactly before the version nibble |

The stopping point matters: TimeCode's and Resolume's overrides both halt
right before byte 6, so the version nibble (`0x4`) and the variant byte
(landing on `0x80`, see below) survive intact. The override is scoped
specifically to the bytes that matter for the numeric dial-order
comparison, not applied blindly to the whole ID. **Recommendation: if this
library ever needs to construct a "pinned" ID for a fixed-role
component, replicate this — override only as many leading bytes as needed
for the desired ordering guarantee, and stop before byte 6 so the
UUID-shape checks above still pass.**

## Confirmed: group 4 (bytes 8–9) has a hard floor of 0x8000, and singleton apps sit exactly on it

Treating bytes 8–9 as one big-endian 16-bit value: the variant constraint
above means `0x8000` is the lowest value any conformant ID can take (byte 8
`>= 0x80`, byte 9 unconstrained). Three entries — X1800, TimeCode, and
ResolumeArena — land on that exact floor. Every one of the 12 per-unit
hardware/software entries (SC6000 × 2 decks × multiple owners,
SoundSwitchPC, SoundSwitchEmbedded) sits strictly above it, by a random
offset ranging from `+161` to `+16340`.

Landing exactly on a 1-in-16,384 value three independent times isn't
chance. Reading: **fixed-role, singleton endpoints get a canonical,
non-random tail (floor value); individually-addressed, potentially
multi-instance hardware gets a real random offset above the floor.** This
is a second axis (beyond the leading-byte override) that generation code
should probably replicate: a "pinned singleton" ID constructor vs. a
"per-unit random" ID constructor are two genuinely different things, not
one function with different prefixes.

## Confirmed: the X1800 mixer's ID is a special case of the same mechanism, engineered to always dial and never be dialed

X1800 (`0000000000000000-8000##########`) extends the zero-prefix pattern
two bytes further than Resolume's — through byte 7, not stopping at byte
6. That's enough to zero out the version nibble too (byte 6 = `0x00`
instead of `0x4`), which is why it's the one entry that fails the version
check above. It still lands on the same `0x8000` floor at bytes 8–9.

The consequence, verified numerically: as 128-bit unsigned integers,
`X1800 (0000000000000000-8000##########) < ResolumeArena
(000000000000####-8000##########) < TimeCode (ffffffffffff####-8000##########)`
— ordering driven entirely by each one's count of leading zero/`0xff`
bytes (8, 6, and 0 respectively), visible above; the redacted tail bytes
don't affect it either way. The mixer's ID isn't just "low like
Resolume/TimeCode" — it's engineered to be lower than *every other
pinned-floor device*, guaranteeing it always wins the numeric comparison
against anything else in this ecosystem that
also uses the floor trick. This matches observed mixer behavior: it never
accepts inbound service connections, only ever dials out.

**Working hypothesis (not testable from wire data, but consistent with
everything observed):** the mixer runs a stripped-down or hard-coded
StageLinQ implementation on simpler hardware than the SC6000/software
side, and whoever built its ID didn't route it through the same
UUID-construction path TimeCode/Resolume use — hence the version nibble
being casually clobbered rather than carefully preserved. Not required for
the recommendations below, but worth keeping in mind if X1800-specific
quirks show up elsewhere.

## Confirmed via packet capture: peers do not validate DeviceId format/version on accept

This was the open question raised by the mixer's non-conformant version
nibble: does anything on the wire actually reject or gate on it? Two
captures answer this directly.

**`SS_Mixer-Allowed.pcapng` (mixer → SoundSwitchPC): full handshake
completes.** Mixer dials SS's Directory port (`t=0.126s`, bare Services
Request). SS replies in kind at `t=0.142s` with a real `ServiceAnnouncement`
for StateMap. Mixer dials that StateMap port at `t=0.162s`, completes the
per-service handshake, and full bidirectional StateMap traffic follows
within milliseconds — SS subscribing to `/Mixer/CH1faderPosition` etc.,
mixer subscribing to `/Engine/Deck1/Track/CurrentBPM` etc. **A DeviceId
that fails both the version-nibble and floor-exclusivity checks above is
accepted, fully handshaked, and used for live bidirectional state sync,
with no sign of format validation anywhere in the exchange.**

**`Resolume_Mixer-ignored.pcapng` (mixer → Resolume): stalls after one
echo, no rejection signal.** TCP handshake completes cleanly. Mixer sends
its Services Request at `t=0.837s`. Resolume echoes exactly one TimeAlive
`Timestamp` back at `t=0.899s` — and never sends anything else at the app
layer. Mixer retries with a clear backoff pattern (`t=0.906s, 1.78s,
3.28s, 4.78s` — gaps roughly doubling); Resolume just TCP-ACKs each retry
and stays silent. **No RST, no explicit rejection, no error frame** — the
connection remains fully open the entire capture.

**Conclusion: "Resolume ignores the mixer" is not DeviceId validation.**
If it were validating and rejecting, a deliberate close or error response
would be the expected signal — instead there's silence after a single
generic (connection-level, not Directory-specific) keepalive echo. The far
more likely explanation, consistent with everything above: Resolume's own
ID is deliberately pinned to the floor specifically so it's always the
dialer and never expects to be dialed. Its implementation most likely
never had the acceptor-side "I've been dialed, here's my
`ServiceAnnouncement` reply" path built at all — not because it checked
the mixer's ID and rejected it, but because that code path simply isn't
exercised by design. The mixer's floor-busting ID is what surfaces the
gap, by being the one device that dials a component built to assume it
would never be dialed.

## Implications for `device-id.ts` and connection-acceptance code

1. **Generate proper v4 UUIDs**, not raw random 16 bytes: version nibble
   `0x4` on byte 6, variant bits `10` (byte 8 in `0x80`–`0xBF`) on byte 8.
   This matches every confirmed real device except the mixer, which is
   itself a deliberate, explainable exception rather than a counter
   example to imitate for general-purpose IDs.
2. **If a "pinned" ID is ever needed** for a fixed-role/singleton
   component (mirroring TimeCode/Resolume), construct it as: override N
   leading bytes to `0xff` (always dialed) or `0x00` (always dials),
   stopping strictly before byte 6, so the version/variant marker bytes
   from step 1 remain intact and the ID still reads as a "real" UUID to
   anything inspecting it. Going further into byte 6/7 (X1800-style) is a
   way to explicitly outrank other pinned-floor devices, but should be a
   conscious choice, not an accident of a sloppy override.
3. **Do not gate inbound connection acceptance on DeviceId
   format/version validity.** Confirmed real-world software
   (SoundSwitchPC) does not do this, and a non-conformant ID (the mixer's)
   is expected to interoperate fully. Any validation logic added here
   would diverge from observed ecosystem behavior.
4. **Whatever this library ends up using for its own DeviceId, implement
   the acceptor-side Directory reply path unconditionally** — bare
   `ServicesRequest` in, `ServicesRequest`/`ServiceAnnouncement` reply out,
   regardless of what the dialer's ID looks like structurally or how it
   compares numerically. The Resolume capture is a live example of the
   failure mode that skipping this produces: a peer that assumes it will
   always be the dialer (because its own ID is pinned low) and therefore
   never implements or exercises the "I was dialed" reply path will
   silently fail to interoperate with anything that ends up numerically
   below it — no error, just permanent silence. Don't replicate that gap
   unless it's a deliberate design choice for a component that genuinely
   only ever needs to dial out.

## Appendix: full byte table (confirmed entries only)

| Source | Device | Software | Version nibble (b6 hi) | Variant byte (b8) | Group4 (b8–9) | vs. 0x8000 floor |
|---|---|---|---|---|---|---|
| honusz | X1800 | JM08 | `0x0` (anomalous) | `0x80` | `0x8000` | == floor |
| honusz | SC6000(A) | JP13 | `0x4` | `0xa0` | `0xa07d` | +8317 |
| honusz | SC6000(B) | JP13 | `0x4` | `0xb4` | `0xb4aa` | +13482 |
| honusz | SC6000(A) | OFFLINE_ANALYZER #1 | `0x4` | `0x91` | `0x91f2` | +4594 |
| honusz | SC6000(A) | OFFLINE_ANALYZER #2 | `0x4` | `0x95` | `0x95e6` | +5606 |
| honusz | SC6000(B) | OFFLINE_ANALYZER #1 | `0x4` | `0xa9` | `0xa927` | +10535 |
| honusz | SC6000(B) | OFFLINE_ANALYZER #2 | `0x4` | `0xbd` | `0xbd45` | +15685 |
| honusz | SC6000(A) | SS0 SoundSwitchEmbedded | `0x4` | `0xbf` | `0xbfd4` | +16340 |
| honusz | SoundSwitchPC | SS0 | `0x4` | `0x9b` | `0x9bba` | +7098 |
| honusz | TimeCode | `{pc host}` | `0x4` | `0x80` | `0x8000` | == floor |
| honusz | ResolumeArena | `{pc host}` | `0x4` | `0x80` | `0x8000` | == floor |
| triode | SC6000(A) | JP13 | `0x4` | `0xa6` | `0xa6af` | +9903 |
| triode | SC6000(B) | JP13 | `0x4` | `0x80` | `0x80a1` | +161 |
| icedream | SC6000(A) | JP13 | `0x4` | `0x8b` | `0x8b79` | +2937 |
| icedream | SC6000(B) | JP13 | `0x4` | `0x83` | `0x83d0` | +976 |

Raw IDs and leading-byte overrides omitted from this table for brevity —
the byte-level facts they'd show are already captured above.

## Appendix: packet capture evidence summary

| | `SS_Mixer-Allowed.pcapng` | `Resolume_Mixer-ignored.pcapng` |
|---|---|---|
| Mixer IP | 192.168.2.248 | 192.168.2.99 |
| Peer IP | 192.168.2.11 (SoundSwitchPC) | 192.168.2.10 (Resolume Arena) |
| TCP handshake | Completes | Completes |
| Directory bare Services Request (mixer → peer) | t=0.126s | t=0.837s |
| Peer's Directory reply (ServicesRequest w/ announcements) | t=0.142s, carries StateMap announcement | **Never sent** |
| Per-service (StateMap) connection | Opened by mixer at t=0.162s, completes | N/A — never reached |
| Bidirectional state subscription | Confirmed, both directions | N/A |
| Peer behavior after initial contact | Full protocol completion | One TimeAlive echo (t=0.899s), then silence despite mixer retries at t=0.906s/1.78s/3.28s/4.78s |
| Any explicit rejection (RST, error frame) | N/A (accepted) | None observed — TCP stays open, just no app-layer reply |
