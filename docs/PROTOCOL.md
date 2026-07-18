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

Every service other than Directory itself (StateMap, BeatInfo, and
presumably FileTransfer/TimeSync/Broadcast once implemented) opens its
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

## Why this is duplicated in code, not shared

Each service under `src/services/` only depends on `src/core`, never on
another service — enforced by `eslint-plugin-boundaries`, not just
convention (see the README's "Self-contained services" principle). So even
though StateMap's and BeatInfo's connect handshakes are byte-identical to
Directory's `ServiceAnnouncement` encoding, they can't import Directory's
codec to produce it — each service's `codec.ts` re-implements those same
few lines independently. That's intentional, not an oversight: the
duplication is small (a handful of `ByteWriter` calls), and the alternative
(a shared cross-service dependency) is exactly what the boundary rule
exists to prevent. This doc, not the code, is the single source of truth
for *why* those independent implementations agree — service-local doc
comments should stay short and point here rather than re-deriving the full
history each time.
