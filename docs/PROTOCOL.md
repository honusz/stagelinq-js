# StageLinq protocol notes

Facts about the wire protocol that are shared across more than one service.
Each service's `codec.ts` still re-implements the actual encode/decode logic
independently (see "Why this is duplicated in code" below) — this doc exists
so the *reasoning* behind that shared logic lives in exactly one place,
instead of being re-explained (and drifting) in every service that touches
it.

For the low-level byte primitives (big-endian integers, length-prefixed
UTF-16BE "network strings", ASCII magic tags), see the doc comments on
`ByteReader`/`ByteWriter` in `src/core/codec.ts` — not repeated here.

## DeviceId and connection roles

Every peer has a persistent 16-byte `DeviceId` (see `src/core/device-id.ts`),
the same value carried in Discovery, Directory, and per-service connect
frames, and used verbatim as the host component of `net://` paths. Two
peers deterministically agree on who dials whom by comparing IDs as unsigned
128-bit big-endian integers — the numerically lower ID initiates
(`DeviceId.initiatesConnectionTo`). Confirmed against several real
ecosystem apps that only ever play one role (e.g. TimeCode/SoundSwitch use
`0xffffffff`-prefixed IDs specifically so they always get dialed and never
have to dial out).

## There is no request/response pair — just one self-announcement frame

Directory's wire format has a single frame shape doing double duty: a bare
self-introduction (`MessageType.ServicesRequest` + 16-byte deviceId), always
optionally followed by zero or more `ServiceAnnouncement` entries (one per
service: deviceId + network-string service name + uint16 port).

- Whoever **dials** a Directory connection sends this shape *proactively*,
  immediately on connecting, always with zero announcements attached —
  they're introducing themselves, not yet replying to anything.
- Whoever's **dialed** sends the same shape back *reactively*, the moment
  the dialer's frame arrives, this time with however many of their own
  services they actually have (confirmed: this can be zero — an SC6000
  replying to another SC6000 with just the bare self-intro, no entries, is
  a real observed case, not an error).

Confirmed against real SC6000-to-SC6000 traffic (see
`src/services/directory/connection.ts`'s class doc and `encodeDirectoryRequest`'s
doc comment for the full derivation). The practical, load-bearing
consequence: **a peer's services can only ever be learned by being the one
who dials them.** Accepting their connection is not sufficient, no matter
how long it's kept open — a real dialer never follows up with its own list.

This is also why `DirectoryConnection` needs a debounce
(`announceDebounceMs`): since a reply and a fresh ask are the exact same
frame shape, two symmetric peers (this library talking to another instance
of itself) would otherwise volley genuine replies back and forth forever,
each one looking like a fresh ask to the other.

## Per-service connect handshake

Every service other than Directory itself (StateMap, BeatInfo, TimeSync,
Syncing, Broadcast, and presumably FileTransfer once implemented) opens its
connection with a handshake that reuses Directory's `ServiceAnnouncement`
shape byte-for-byte: `MessageType.ServiceAnnouncement (0x00000000)` +
16-byte deviceId + network-string service name + uint16 port. Only the
dialing side ever sends it — an accepting side already knows what service
it's running, so there's nothing for it to announce.

The trailing `port` field is confirmed, from real captures, to be the
**dialer's own ephemeral socket port** — not a listening port, and not
something a receiver appears to act on. Don't treat it as meaningful for
anything (in particular: don't feed it into `ServiceRegistry`, which is
specifically about dialable listening ports learned via Directory).

## TimeAlive keepalive

A fixed-size keepalive multiplexed onto an open Directory connection (not a
separate service): `subjectId` + `senderId` + an 8-byte `value` of
uncertain meaning. On an unsolicited ping, `subjectId` is the sender
introducing itself and `senderId` is all-zero (the sender doesn't yet know
who it's talking to); on a reply, `subjectId` is the peer's id echoed back
and `senderId` is the replier's own id. Confirmed against real
SC6000-to-SC6000 traffic: the reply echoes `value` back **unchanged** — an
earlier version of this library zeroed it instead, which also happened to
work in practice, but echoing matches real device behavior.

## TimeSync ping/pong

TimeSync (`src/services/timesync/`) is a dedicated service, on its own
dialable port advertised via Directory — unlike TimeAlive above, which is
multiplexed onto an existing Directory connection. Confirmed against two
real captures of two SC6000 players synced to TimeCode software (a short
one and a 95-second one spanning both players): after the usual connect
handshake, the dialing side sends a 12-byte-body `ping` (type `1` + an
8-byte `clock`) roughly 8 times/second, and the accepting side answers each
one with a 20-byte-body `pong` (type `2` + `clock` echoed back unchanged +
an 8-byte `epoch` of its own) — same length-prefixed shape as StateMap's and
BeatInfo's own messages.

`clock` reads as a nanosecond-resolution *monotonic* clock (device uptime,
not wall time): it increases by almost exactly its own send interval each
time (~125,000,000 units per ~125ms gap), so on its own it's only meaningful
as a round-trip correlation token, not an absolute value. `epoch`, by
contrast, is genuine nanoseconds since the Unix epoch (millisecond
precision — the low 6 digits are always zero) and tracked real wall-clock
time to within about a millisecond over the full 95-second capture, with no
drift or correction event observed in either capture. What a receiver is
expected to *do* with `epoch` — adjust a local clock, just display it,
ignore it — has not been observed; this library exposes `sendPing`/`sendPong`
as plain primitives and invents no such behavior (same stance as every other
service here — see `TimeSyncConnection`'s class doc).

**Caveat, not yet resolved:** the "genuine wall-clock time" reading on
`epoch` above is only confirmed for TimeCode software acting as the
acceptor/ponger — a role real hardware may not play the same way. A live
run of `examples/timesync.ts` dialing an actual SC6000 (i.e. the reverse of
every captured exchange: us pinging the player, the player ponging back)
showed `epoch` tracking *our own* ping's `clock` value, offset by
~40ms — plausibly round-trip latency — rather than real 2026 wall-clock
time. Bare player hardware may simply lack a real-time clock and fall back
to something clock-adjacent when forced into the ponger role. Needs a real
packet capture of this exact exchange (not just this library's decoded
output) before treating either reading as settled — see backlog.

## Syncing: the master deck's beat/tempo broadcast

Syncing (`src/services/syncing/`) is a dedicated service, first identified
only as a name + port in a real Directory response (see
`test/services/directory/codec.test.ts`) with no captured traffic — until
`fw5_0_3-player-player-Syncing_w_Statemap.pcapng`, a 314-second capture of
two SC6000 players that deliberately also captured StateMap traffic
alongside it, specifically to correlate the two. That correlation is what
made this decodable: this is how a follower deck phase/tempo-locks to
whichever deck the ecosystem considers "master" — distinct from BeatInfo,
which is just a display feed.

After the usual connect handshake, **whichever peer's deck currently has
`/Engine/DeckN/DeckIsMaster: true` (per StateMap, confirmed in the same
capture) continuously sends `update` frames** — a 28-byte body: type `4` +
an 8-byte monotonic `clock` (same role as BeatInfo's/TimeSync's own clock
fields, not wall time) + an 8-byte `beat` + an 8-byte `bpm`, roughly 8
times/second. `bpm` was confirmed byte-for-byte identical to StateMap's
`/Engine/DeckN/CurrentBPM` in the same capture at the same moment, and
`beat` advances at exactly `bpm / 60` per second — the same relationship
BeatInfo's own deck fields have.

When mastership moves to the *other* deck (`DeckIsMaster` flips on one
side and off on the other, observed three times in the capture, each
within ~150ms of the handoff below), the new master starts its own burst:
a **type `6` frame** (byte-identical body shape to `update`) sent once,
**immediately followed by an ordinary type `4` update with the same
values** — both confirmed in the same TCP segment every time. The side
that was previously streaming answers with a **bare type `5` frame** (a
4-byte body containing only the type field) and falls silent — read as a
handoff acknowledgment, though whether it's required or just conventional
isn't confirmed.

**Not understood: a fifth message shape (type `7`, 14-byte body).** Two
were sent once each, by each side, immediately after the connect handshake
(mirroring TimeAlive's pattern of both sides announcing themselves once);
two more showed up mid-session, each landing within ~150ms of a
`PlayState`/`SyncPlayState` transition in the parallel StateMap capture
(a deck pausing or resuming). A discrete "play state changed" notification
is a reasonable guess, but with only four examples and no confirmed field
layout beyond "type + some other 4-byte value + a 2-byte trailer," this
library doesn't decode it beyond its raw type and body — see
`decodeSyncingMessage`'s doc comment and `SyncingConnection`'s `unknown`
event. Anything else unrecognized decodes the same way, so real hardware
traffic that doesn't match any confirmed shape is surfaced for inspection
rather than silently dropped or misparsed.

## Broadcast: raw database-change events

Broadcast (`src/services/broadcast/`) is the simplest service here.
Confirmed against two real captures of two SC6000 players (one on an
older firmware, one on 5.0.3) — the older one incidentally also showing a
single message split across three separate TCP segments, useful
confirmation that the usual `FrameStream` reassembly story applies here
too. After the usual connect handshake, either side just pushes an
`update` whenever its own database changes — no request/reply, no fixed
interval or direction, both peers write to the same connection as things
happen on their end.

Unlike every other service here, there's no `smaa`-style magic or
separate binary fields: the whole length-prefixed body is plain UTF-8
JSON text. Every real message observed decoded to a single-key object,
e.g. `{"engine.track.changed": {"databaseUuid": "...", "trackId": "617"}}`.
Real keys seen: `engine.track.changed`, `engine.historylist.added`,
`engine.historylist.trackplayed`, `engine.performanceData.changed` — this
library doesn't interpret any of them, or their value objects, beyond
splitting `key` from `value`. What they mean is the consuming
application's job (per the user who supplied these captures: "we just
need to emit it, let the application handle").

The one wrinkle: `key` is a literal string containing dots, not a nested
path — `{"engine.track.changed": {...}}` is one flat key, not three
levels of nesting. Plain `JSON.parse` handles this correctly, but a
dot-path helper (lodash's `_.get`, etc.) applied to the parsed object
would misread it. `decodeBroadcastMessage` splits `key`/`value` up front
specifically so callers don't have to think about this.

## Why this is duplicated in code, not shared

Each service under `src/services/` only depends on `src/core`, never on
another service — enforced by `eslint-plugin-boundaries`, not just
convention (see the README's "Self-contained services" principle). So even
though StateMap's, BeatInfo's, TimeSync's, Syncing's, and Broadcast's connect handshakes are byte-identical to
Directory's `ServiceAnnouncement` encoding, they can't import Directory's
codec to produce it — each service's `codec.ts` re-implements those same
few lines independently. That's intentional, not an oversight: the
duplication is small (a handful of `ByteWriter` calls), and the alternative
(a shared cross-service dependency) is exactly what the boundary rule
exists to prevent. This doc, not the code, is the single source of truth
for *why* those independent implementations agree — service-local doc
comments should stay short and point here rather than re-deriving the full
history each time.
