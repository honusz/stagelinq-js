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

## A newly-joined peer can reset a Directory dial for a while, unpredictably

Confirmed against real hardware, across two captures
(`statemap-late_joining_peer.pcapng`, `statemap-late_joining_peer-not_working.pcapng`):
a peer dialed too soon after joining the network resets the Directory
connection rather than replying to it — the TCP handshake completes, our
usual bare self-introduction goes out, and nothing comes back before a RST
arrives, typically within about 13ms.

The first capture looked like a pure timing race: we dialed a newly-joined
SC6000 just 8ms after its first Discovery broadcast arrived — far too soon
for our own ~1s-interval announcement to have plausibly reached it back —
and got reset, while a different SC6000 already on the network when we
started (dialed 9.4s after we first heard it) worked normally. That pointed
at "wait for mutual Discovery visibility" as the whole fix. The second
capture ruled that out as the *complete* picture: dialing a different
late-joining peer a full 2.0 seconds after its first broadcast — respecting
`Peer`'s `warmupMs` — got the identical RST. Across four attempts total,
only one succeeded, with no fixed delay distinguishing the successful
attempt from the failed ones.

Reading: a peer's Directory service can take a variable, not-reliably-bounded
amount of time to settle in after joining the network, plausibly however
long its own boot/warmup sequence takes — not something a fixed delay
before dialing can guarantee past, however long that delay is set to.
`Peer` (see `src/peer.ts`) still applies `warmupMs` before the *first*
dial attempt (it doesn't hurt, and covers the mutual-visibility case
cheaply), but the actual fix is retrying: `Peer` redials with doubling
backoff (`retryBaseDelayMs`/`retryMaxDelayMs`) for as long as the peer is
still known via Discovery, rather than treating one reset attempt as
final. This mirrors observed real ecosystem behavior — the mixer dialing
Resolume in `docs/DEVICEID_FINDINGS.md` retries at roughly-doubling
backoff too, rather than giving up after the first try.

A related case, confirmed in a third capture
(`statemap-late_rejoining_peer-not_working.pcapng`): a peer that was already
connected can drop and rejoin — silently, with no `DISCOVERER_EXIT_` sent
first — and get redialed successfully once `Peer`'s retry picks up its
fresh Discovery re-announcement. The reconnect itself worked; what didn't
was the application layer noticing the peer's fresh `ServiceAnnouncement` on
the new connection, because `examples/shared.ts`'s `onServiceAvailableOnce`
used to dedupe by device id for the peer's entire lifetime, clearing that
guard only on `peerLeft` — which, since no `DISCOVERER_EXIT_` was ever sent,
never fired. It now dedupes per `DirectoryConnection` instance instead, so a
new connection is always treated as fresh regardless of whether `peerLeft`
ever fires.

A fourth capture (`statemap-late_rejoining_peer-working_eventually.pcapng`)
caught the redial itself being slow, even though it eventually succeeded.
The peer dropped cleanly (FIN on both its Directory and StateMap sockets),
and `Peer` scheduled a redial roughly a second later — but against the
*old* Directory port, because `scheduleRedial` closed over a `knownPeers`
snapshot taken when the retry was scheduled rather than when it actually
fired. That redial hung on the dead port for 35 real seconds (the OS's own
SYN retransmissions, doubling roughly 1s→2s→4s→8s→16s, before finally
getting an RST), then a second redial against the same stale port failed
immediately, and only the *third* attempt — by which point a fresh
Discovery announcement had finally arrived — succeeded, on a completely
different port. Total recovery time: about 70 seconds, almost all of it
spent retrying a port the peer wasn't listening on anymore, despite fresh
information about its real port already being available via Discovery.

Fixed two ways: `scheduleRedial`'s timer now re-reads `knownPeers` at fire
time instead of schedule time, so a retry always dials whatever's freshest
by the time it actually runs; and `handleDiscoveredPeer` now cancels a
pending retry and redials immediately the moment an already-known peer
re-announces itself, rather than waiting out the rest of that retry's
backoff. Not fully solved by either: if a redial is already *in flight*
(mid-connect, not just scheduled) when a fresh re-announcement arrives,
there's currently no way to cancel that specific attempt — it still has to
fail on its own first, same as before, just with correct info waiting for
whatever attempt comes after it.

That remaining gap turned out to matter more than expected. A fifth
capture (`statemap-late_rejoining_peer-working_-still_slow.pcapng`) showed
the same rejoin scenario still taking about 75 seconds to recover, even
with both fixes above in place: the very first redial after the peer
dropped had already gone out (against its old port, the only info
available at that moment) by the time a fresh re-announcement arrived, so
there was nothing left to cancel — that one in-flight attempt just hung.
The OS retransmitted its SYN with doubling backoff (1s→1s→1s→1s→1s→2s→4s→
8s→16s→32s, 11 attempts) for 67 seconds before finally giving up with
`ETIMEDOUT`. The very next redial after that succeeded in under nine
seconds, on a completely different port — confirming the earlier fixes
work exactly as intended once a dial attempt actually gets a chance to
run; the OS's own connect timeout, not anything in this library's retry
logic, was what made this one still slow.

Fixed by giving a dial attempt its own timeout — `Peer`'s `dialTimeoutMs`
(default 5000ms), threaded down through `DirectoryConnection.connect` to
`FrameConnection.connect`'s new `connectTimeoutMs` parameter. It only
bounds the connect race itself (cleared the instant the handshake
completes), never becoming a general idle-connection timeout — Directory
connections are meant to stay open indefinitely (see "There is no
request/response pair" below). A dial against a dead port now fails fast
enough that the retry logic gets a chance to act on fresh information
within a few seconds, instead of however long the OS's own TCP retry
schedule happens to take.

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
Syncing, Broadcast, and FileTransfer) opens its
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

## FileTransfer: file browsing, reads, and live updates

FileTransfer (`src/services/filetransfer/`) is the most complex service
here: unlike every other service, it multiplexes many independent logical
operations — a directory browse, a single file read, a long-lived watch —
over one connection, distinguished by a caller-controlled `operationId`
rather than a dedicated connection per concern. `operationId` is not a
per-message sequence number: either peer can send any message type on a
shared `operationId`, and a real client reuses one `operationId` for an
entire logical operation (stat → size → every chunk read, or a whole watch
session) rather than minting a fresh one per message.

After the usual connect handshake, both sides also perform a fixed type-8
exchange (dialer sends the network string `"2"`, acceptor replies `"1"`) —
confirmed byte-for-byte across every capture and firmware version seen;
purpose unconfirmed.

**Reading a file.** `RequestStat` → `FileStat` confirms a path exists and
its size (most of `FileStat`'s body is still opaque — only `exists` and
`fileSize` are confirmed fields). `RequestFileSize` → `FileSize` is a
separate, lighter-weight size confirmation, and it's not optional: it must
be sent at least once on a given `operationId` before that operationId's
first `RequestChunkRange` — going straight from `FileStat` to a chunk read
gets the operationId torn down with `DeviceShutdown`, even though the file
itself is untouched and still present. `RequestChunkRange` reads one chunk
at a time — despite its range-shaped wire encoding
(`startChunkIndex`/`endChunkIndex`), every real request has `start ==
end`. Chunk size is not a protocol constant (both 4096 and 65536 bytes
observed, depending on firmware) and must be derived from the length of
the first chunk response, not assumed ahead of time.

**Browsing.** An empty-path `RequestList` lists the top-level sources
available (e.g. attached USB drives, named things like `HONUSZ (USB 1)`);
a non-empty path lists that path's children. Every real path is rooted at
one of these source names — `/Engine Library/...` alone is not a valid
path, `/HONUSZ (USB 1)/Engine Library/...` is. Every `Listing` must be
followed by `EndOfListing` — confirmed required, since a real player
retries an unanswered `RequestList` forever. Critically, `EndOfListing`
does not reliably arrive *after* the `Listing` data it terminates; a
correct client tracks both "a `Listing` with `last == true` has arrived"
and "`EndOfListing` has arrived" independently and only resolves once both
are true, regardless of which order they showed up in.

**`DeviceShutdown` tears down one specific `operationId`**, sent once per
still-open operation whose backing resource disappeared — confirmed
directly by ejecting a USB drive mid-session and observing one
`DeviceShutdown` per open operationId in a tight burst. It's not
exclusively tied to hardware removal, though: it's also what a client gets
back for a protocol-order violation (see "must be sent at least once"
above), so it reads more generally as "this operationId is being forcibly
torn down" than narrowly as "the device is gone."

**Live updates: `PageLock` and `DataUpdate`.** Confirmed end-to-end via
live hardware testing (loading and playing a track on a real player while
watching its database file over a separate connection): a watcher
announces its own lock state on the `operationId` it's watching via
`PageLock` — `value = 1` means "unlocked, ready to receive updates," `0`
means "locked" (e.g. because the watcher currently has the file open for
its own read). The file's owner announces which chunk ranges changed via
`DataUpdate` (`[u64 count][count × (u64 startChunkIndex, u64
endChunkIndex)][u64 currentFileSize]`), re-sending the identical
announcement roughly every 100–150ms for as long as the watcher stays
locked.

`DataUpdate`'s arrival is not itself the fetch trigger. The real trigger
is the watcher's own transition to unlocked: confirmed twice via wire
evidence (a real player requested exactly the most recently announced
chunk ranges within single-digit milliseconds of sending its own
`PageLock(1)`) and confirmed a third time via a live end-to-end test of
this library — fetch the announced ranges and write each response's bytes
at the byte offset it reports, and a local copy stays a live mirror of the
remote database. See `examples/filetransfer-watch.ts` for the confirmed
implementation.

**Not yet settled, deliberately left out of this doc's confirmed-facts
scope:** the consumer→owner write-back flow (`PushChunkData`/
`PushComplete`, for a client that doesn't own the disk it's editing) has
no confirmed condition for ending its retry loop; `Ping`/`PingAck` looks
like a per-operation liveness check but its exact role is unconfirmed; and
`PageLock` toggles far more often, in rapid background bursts unrelated to
any chunk fetch, than the lock-gated update flow above alone would
suggest — plausibly the sender's own local database being read by
something else entirely. See `docs/FILETRANSFER_FINDINGS.md` for the full
evidence trail behind all of the above, including what's still open.

## Why this is duplicated in code, not shared

Each service under `src/services/` only depends on `src/core`, never on
another service — enforced by `eslint-plugin-boundaries`, not just
convention (see the README's "Self-contained services" principle). So even
though StateMap's, BeatInfo's, TimeSync's, Syncing's, Broadcast's, and FileTransfer's connect handshakes are byte-identical to
Directory's `ServiceAnnouncement` encoding, they can't import Directory's
codec to produce it — each service's `codec.ts` re-implements those same
few lines independently. That's intentional, not an oversight: the
duplication is small (a handful of `ByteWriter` calls), and the alternative
(a shared cross-service dependency) is exactly what the boundary rule
exists to prevent. This doc, not the code, is the single source of truth
for *why* those independent implementations agree — service-local doc
comments should stay short and point here rather than re-deriving the full
history each time.
