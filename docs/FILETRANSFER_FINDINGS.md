# FileTransfer investigation notes (initial scaffolding now implemented)

**Status:** `src/services/filetransfer/` now exists (`codec.ts`/`connection.ts`/
`index.ts` + tests), covering every message shape documented as confirmed
below — including several whose *meaning* is still a guess but whose byte
shape isn't in question (`pageLock`, `ping`/`pingAck`, `dataUpdate`,
`pushChunkData`/`pushComplete`, `unknown0x8`, `unknown0x7d3`). This is
scaffolding for live testing, not a finished implementation: the push/write-back
flow (3b below) is exposed as bare `sendPushChunkData`/`sendPushComplete`
primitives with no policy built on top, since nothing here confirms what
ends a real push's retry loop. Three example scripts exist to generate more
real wire evidence against actual hardware: `examples/filetransfer-download.ts`
(stat + full chunked read), `examples/filetransfer-browse.ts` (interactive
`RequestList` traversal), and `examples/filetransfer-watch.ts` (mirrors a file locally and keeps it
updated live via the confirmed `PageLock`/`DataUpdate` lock-gated flow —
see below — flow 3a only). One real (if minimal) piece of source-role
behavior now exists: any accepted `FileTransferConnection` auto-answers a
peer's own `RequestList` with an empty, correctly-shaped `Listing` +
`EndOfListing` — per this doc's own "EndOfListing is required" finding, an
unanswered `RequestList` makes a real player retry forever, so "we have
nothing" is the honest minimum, not a stub left for later. `RequestStat`
and `RequestChunkRange` from a peer are still just surfaced as events, not
answered — this library doesn't have real files/directories to back a
fuller source implementation yet. All message type codes now live in one
place: `FileTransferMessageType` in `codec.ts`. Unlike `docs/PROTOCOL.md`, which only
records facts confirmed against real hardware, this file is deliberately a
mix of solid findings and open theories — once live testing resolves more of
the "Open questions" section below, the confirmed parts should move into
`PROTOCOL.md` (matching every other service) and this file can shrink or go
away. **That migration has now started:** `PROTOCOL.md` has a full
`## FileTransfer` section covering wire framing, the connect handshake,
stat/size/chunked reads, directory browsing, `DeviceShutdown`, and the
live-tested `PageLock`/`DataUpdate` update flow. This file remains the
detailed evidence trail underneath (capture-by-capture findings, retracted
theories, open questions) — read `PROTOCOL.md` first for "what's true,"
this file for "how we know and what's still unsettled."

Captures referenced below:
- `fw_old-FLTX-player-player.pcapng` — mixed session: browsing (`RequestList`/`Listing`), a `FileStat`/`FileSize` lookup, and a partial chunked read of `m.db` (non-sequential chunk order).
- `fw_old-TimeCode-Player-single_transfer.pcapng` — a clean, single whole-file fetch of the same kind of `m.db`, no browsing at all, ending in a real `TransferComplete`. (Trimmed by the user to one of every three TCP segments per chunk response, to keep the file small.) That `m.db` was 47,935,488 bytes — **~50MB**, vs. ~2.5MB on fw5.0.3. Per the user, this isn't a data-growth artifact: older firmware stored per-track overview waveforms **inline in `m.db`** (`overviewWaveFormData` column), and that got moved out to individual files under `OverviewData/` at some point between these firmware versions, specifically for performance. The column still exists in the fw5.0.3 schema but is presumably vestigial now — see the schema section below.
- `fw5_0_3-player-player_remote_source-fltx_statemap.pcapng` — **newest firmware (5.0.3)**, full untrimmed capture (~150s, 15.6k frames) of one player loading a remote-source database and transferring one small file, with StateMap traffic included for trigger context. By far the richest capture so far — single TCP connection the whole time (one SYN each direction, no reconnects), 1672 frames one way / 1323 the other. Analyzed by reassembling both TCP directions from the raw pcap (via scapy, since the bundled tshark's JSON/export tools errored out on this file — `decode_protocol` with explicit `tcp.payload` field still worked) and walking the `fltx`-framed byte stream directly in Python, cross-checked against `stagelinq_statemap` traffic for timing correlation. This capture is on **newer firmware than the other two** and shows real protocol differences, not just more examples — see below.
- `fw5_0_3-fltx-source_ejected.pcapng` — short (~3.4s, 7.3KB), same firmware, captured while ejecting the USB drive (`HONUSZ (USB 1)`) from `.84` mid-session. Directly confirms `DeviceShutdown` (0x9) and gives new, much better-contextualized samples of `FileStat`'s error-shaped response and `Unknown0x7d3`'s empty-browse-ack pattern — see below.
- `fw5_0_3-player-player_remote_source-source-plays.pcapng` — same firmware, ~233s, this time **`.84` (the source/USB owner) loads a track locally, edits its beatgrid, and plays it** — the mirror image of the original capture, specifically to test whether the source owner ever sends `PushChunkData`. It doesn't (see the fully-resolved writeup below). Also cross-referenced against the actual `m.db`/`hm.db`/`stm.db`/`sm.db` files and the `OverviewData/` folder from the real device (provided directly, not reconstructed from wire captures) — this let several earlier theories get checked against ground truth rather than just wire evidence.
- External cross-reference: [icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8) — an independent reverse-engineering discussion (mhite, honusz [the user, under the same handle], dzelionis, icedream, MarByteBeep) against different hardware (a Denon Prime 4/JC11, not the players used in the captures above). Now fully read (the user provided a printed PDF of the thread, covering the earlier portion a plain web fetch of the page never reached). Corroborates and corrects several findings below, cited inline where used — most importantly, `mhite`'s directory-listing implementation (a Go `ftp`-style client, source at the time of writing) and the resulting `EndOfListing` writeup below.

## Wire framing

Every frame: `[u32 outerLen][magic 'fltx' (4 bytes)][u32 operationId][u32 type][body...]`.
`outerLen` covers everything after itself (i.e. `'fltx'` + operationId + type +
body). `operationId` stays constant for the life of one logical operation
(confirmed: identical across every frame of a whole single-file session,
including the final `TransferComplete`).

**Naming note:** the two 4-byte fields after the magic were previously
called `transferId` and `messageId`. Renamed here to avoid confusion and to
better reflect what they actually do:
- `operationId` (was `transferId`) — collided with the message types then
  named `FileTransferId` (0x4) / `RequestFileTransferId` (0x7d4) — those
  have since been renamed too (to `FileSize`/`RequestFileSize`, see below,
  since it turned out they don't return an ID at all), but the original
  collision was real and part of why `transferId` needed to go. It's also
  no longer accurate to call this a "transfer" ID either way — it scopes
  browse operations (`RequestList`/`Listing`) and long-lived
  ping/watch exchanges (`Ping`/`DataUpdate`) just as much as file reads, so
  "operation" fits better than "transfer."
- `type` (was `messageId`) — this field says what *kind* of message it is
  (request vs. response, read vs. browse vs. ping, etc.), not a value that
  uniquely identifies one message, so "type" is more accurate than an "id"
  name. Also matches how the equivalent field is already described for
  other services in `docs/PROTOCOL.md` (e.g. `MessageType.ServiceAnnouncement`,
  "type `4` frame").

## Message types (as given by the user, annotated)

**Update from the fw5.0.3 capture — the "Request"/"Response" split is a naming
convenience, not a protocol rule.** Every message is `[operationId][type]`,
and it's the *operationId*, not the connection direction, that determines
which side is "asking" and which is "answering" for that logical operation.
The same physical connection has host `.83` issuing 0x7d1/0x7d4/0x7d5-style
messages for some operationIds while simultaneously receiving 0x7d2-style
messages *from* `.84` for others — already hinted at by `RequestList`'s
confirmed bidirectionality, but the new capture shows it's the general case,
not a special one. Type codes above 0x7d0 aren't reserved for "the client";
either peer can send one, keyed by operationId.

**Second naming pass, now that the GitHub-thread findings are in.**
`EndOfMessage`→`EndOfListing`, `RequestSources`→`RequestList`, and
`SourceLocations`→`Listing` are renamed because we now understand what
they do well enough that the old names undersold or mismatched it (see
each type's writeup below for the evidence). `WalMode`→`PageLock` is
renamed because the old name asserted something (SQLite's actual
write-ahead-log journal mode) the toggling behavior doesn't really
support — "PageLock" reflects the current best guess without claiming
more than that. `Unknown0`→`Unknown0x8` and `Unknown1`→`Unknown0x7d3` are
**not** semantic renames — both are still genuinely unresolved (an
external, independent implementation never cracked type `0x8` either) —
just disambiguated by hex code so they're not confused with each other or
with unrelated "unknown" mentions elsewhere in this doc.

```typescript
enum Response {
  TimeCode = 0x0,        // ⚠️ LIKELY BOGUS — inherited name, zero wire evidence across all four captures; probably don't implement as a real type, see below
  FileStat = 0x1,         // CONFIRMED — 53-byte body, trailing file size is u64 (8 bytes), see corrected breakdown below
  EndOfListing = 0x2,     // CONFIRMED — renamed from EndOfMessage; required terminator after a Listing response (omit it and a real player retries forever), flag = success/not-found; see below
  Listing = 0x3,  // CONFIRMED — renamed from SourceLocations; it's a general ls/readdir-style listing (of a path's children, not just top-level sources), see RequestList below
  FileSize = 0x4,   // CONFIRMED
  FileTransferChunk = 0x5,// CONFIRMED (older, single-chunk-per-round-trip path)
  DataUpdate = 0x6,       // RESOLVED — body is [count][chunk ranges][currentFileSize]; announces available updates, but the sender's own PageLock(1)/"unlocked" transition is the actual fetch trigger, not DataUpdate's arrival, see below
  PageLockAck = 0x7,        // renamed from WalModeAck; see PageLock below
  Unknown0x8 = 0x8,         // renamed from Unknown0, just to disambiguate by hex code; shape fully confirmed, semantics still unknown (independently unresolved in an external implementation too)
  DeviceShutdown = 0x9,   // NOW CONFIRMED, name holds up — see below (fw5.0.3 eject capture)
  PingAck = 0xa,           // NEW, fw5.0.3 — answers request 0x7da, see below
  RequestList = 0x7d2, // renamed from RequestSources; Also appears as a Request — CONFIRMED bidirectional
}

enum Request {
  RequestStat = 0x7d1,        // CONFIRMED
  RequestList = 0x7d2,     // CONFIRMED — renamed from RequestSources; body-driven ls/readdir: empty body = root, path-string body = that path's children
  Unknown0x7d3 = 0x7d3,           // renamed from Unknown1, just to disambiguate by hex code; shape confirmed (empty body); NOT PageLock's ack — see below
  RequestFileSize = 0x7d4, // CONFIRMED
  RequestChunkRange = 0x7d5,  // CONFIRMED
  TransferComplete = 0x7d6,   // CONFIRMED — empty body, seen 44x in fw5.0.3 capture
  PushChunkData = 0x7d7,      // NEW, fw5.0.3 — CONFIRMED: consumer writes back modified db pages to source owner, see below
  PushComplete = 0x7d8,       // NEW, fw5.0.3 — renamed from initial "ChunkFlush" guess; empty body. fw5.0.3 evidence ties it to end of a PushChunkData run; older-firmware evidence (external thread) suggests a broader "pause this operationId" signal — see below. Possible further-rename candidate given that broader evidence, not acted on yet
  PageLock = 0x7d9,            // RESOLVED — renamed from WalMode; value=1 sent by the receiver means "unlocked, ready for updates", 0 means "locked"; this is the confirmed trigger for fetching a DataUpdate-announced range (single-digit-millisecond correlation, confirmed twice), see below
  Ping = 0x7da,                // NEW, fw5.0.3 — 8-byte zero body, answered by PingAck(0xa)
}
```

## Confirmed message shapes

**Connect handshake** — standard shape, byte-identical to every other
service's (`ServiceAnnouncement`: deviceId + network-string service name +
port), service name `"FileTransfer"`.

**`RequestStat` (0x7d1) / `FileStat` (0x1)** — request body is a
length-prefixed UTF-16BE path string (`[u32 charLength][UTF-16BE chars]`,
same "network string" shape used everywhere else in this protocol). Response
body is 53 bytes, but the internal layout below is a correction of the
earlier 4-field guess, per byte-level analysis from `mhite` and the user
(as `honusz`) in [icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8),
cross-checked against a real fw5.0.3 example from that same thread (a
`RequestStat` for `/IcedreamSSD (USB 1)/Engine Library/m.db` against a
Denon Prime 4):
- bytes 0-3: u32 BE flag — `00000001` for a path that exists, `00000000`
  for one that doesn't.
- bytes 4-5: a 2-byte field, seen as `7755` or `6644` for existing files
  ("permission bits" is mhite's guess, cause not confirmed) and `0000` for
  a missing path. **This resolves the open question below about a
  mysterious leading `u32 = 30549`** seen in the old `fw_old` capture:
  `30549 == 0x7755` — that's this exact 2-byte field, just misaligned and
  misread as a 4-byte value starting one byte early. Not a separate field.
- bytes 6-44: three consecutive 13-byte blocks. Per mhite's byte-by-byte
  breakdown (holds across every example seen, both in that thread and in
  the `fw_old`/fw5.0.3 captures here): byte 1 of each block is `00` or
  `80`, bytes 2-5 are `00`, byte 6 is `25` when the block is "valid" (i.e.
  the file exists), bytes 7-12 vary, byte 13 is always `00`. Three of these
  back-to-back strongly suggests created/modified/accessed timestamps, but
  **decoding attempts have failed twice independently.** The user tried
  reading them as monotonic-clock nanoseconds against one of our own
  captures and got a superficially plausible pattern (one timestamp ~86s
  before the other two, which were ~8µs apart) — but mhite reported trying
  "a million different ways" against real Denon-hardware samples with
  "nothing sane found," and the user said the same independently in that
  thread. Given the failed independent attempts, **the earlier "confirmed
  timestamp pattern" claim should be treated as unconfirmed/possibly
  coincidental**, not settled.
- final 8 bytes (bytes 45-52): file size, **u64 BE — corrected from u32**.
  This is the fix that matters most for implementation: get the width
  wrong here and everything before it in the 53-byte body (the three
  13-byte blocks especially) parses shifted by 4 bytes. Real example:
  trailing 8 bytes `00 00 00 00 00 f8 40 00` = `0x00f84000` =
  16,269,312 bytes, matching that same operation's later `FileSize` (0x4)
  response numerically (whose own size field genuinely is only 4 bytes —
  see below, unaffected by this fix).

The 53-byte total is unchanged (4 + 2 + 39 + 8 = 53); only the internal
boundaries were wrong.

Some `FileStat` responses come back in a visibly different pattern within
that same 53-byte envelope — flag = `0` (not `1`), permission field = `0000`,
and all three 13-byte blocks replaced with `80 00 00 00 00 00 00 00 ff ff
ff ff 00` (**exact match** to the "doesn't exist" example posted in the
same GitHub thread), with the trailing 8-byte size also zeroed.
**Better-contextualized by the source-ejection capture**
(`fw5_0_3-fltx-source_ejected.pcapng`): this exact shape is what `.83` got
back when it queried a path on the USB drive *after* the drive had just
been ejected — i.e. querying something that's now guaranteed not to exist.
So flag = `0` most likely means "doesn't exist" / error, rather than the
original "maybe it's a directory" guess, and the `0xff` fields are "not
applicable" placeholders for a stat that can't be satisfied. Still open:
whether an actual directory gets this same shape or a distinct one —
"doesn't exist" and "is a directory" haven't been separately confirmed.

**Unconfirmed claim worth flagging:** later in the same GitHub thread,
`mhite` asserted "the first byte is a boolean representing 'Exists'
truthiness, the second byte is a boolean representing 'IsDirectory'
truthiness" — which would directly resolve the open question above. But
no directory example was actually posted or captured to back this up in
anything retrieved from that thread, and it's not obviously consistent
with the corrected byte layout above (byte 0 is the whole 4-byte exists
flag, not a lone byte; there's no second byte that varies independently
across any of the existing-file examples seen so far — they're all `00`).
Treat as an unconfirmed lead, not a finding — would need an actual
`RequestStat` against a known directory path (source device present) to
check.

**`RequestFileSize` (0x7d4) / `FileSize` (0x4) — renamed from
`RequestFileTransferId`/`FileTransferId`.** The old names implied this pair
hands out some kind of transfer/session identifier, but per the user's own
byte-level read (confirmed against the wire): the request body is the
usual path string **plus a trailing `u32 = 0`** (not just a bare path
string as originally documented — checked against 5 examples in the
source-plays capture, all consistently `[pathLen][UTF-16BE path][00000000]`,
meaning of the trailing field still unknown, possibly reserved). The
response body is 12 bytes: `[u32 = 0][u32 fileSize][u32 = 1]` — just a size
and a fixed trailing flag, no identifier of any kind. `fileSize` matches
`FileStat`'s trailing size field numerically in every capture (though the
two fields are different widths on the wire — 4 bytes here vs. 8 bytes in
`FileStat`, see the correction above), and is `0` when the queried path
doesn't exist (confirmed in the source-ejection capture, alongside
`FileStat`'s own "doesn't exist" shape for the same dead paths). So this
pair is really just a lightweight file-size/existence check —
`RequestFileSize`/`FileSize` names what it actually does, unlike the old
names.

**`RequestList` (0x7d2) — renamed from `RequestSources`.** Bidirectional
and body-driven: an empty body lists top-level sources (e.g. USB volumes);
a path-string body lists that path's children. Confirmed as both a request
type and (per the user) also listed as a response type, for reasons not
yet re-derived. The old name only fit the empty-body case; this is really
a generic `ls`/`readdir`-equivalent, independently corroborated by
`mhite`'s own naming for the same message in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8)
(`fileTransferListRequestMessage`/`fileTransferListResponseMessage`).

**Directory traversal, cross-confirmed by an independent implementation.**
The same GitHub thread includes a full capture from `icedream` (client)
against a Denon Prime 4: top-level `RequestList` (empty body) →
`Listing` (`count=2`: `"IcedreamSSD (USB 1)"`, `"ANARCHYUSB (USB
1)"`) → `EndOfListing` → a single `RequestStat` for the complete nested
path `/IcedreamSSD (USB 1)/Engine Library/m.db` → `FileStat` →
`RequestFileSize` → `FileSize` → repeated `RequestChunkRange`/
`FileTransferChunk` pulling real SQLite schema content (`CREATE TABLE
Track`, `sqlite_sequence`, indexes, all readable directly in the capture).
That's a clean independent confirmation of the whole browse-then-read chain
already documented here, on completely different hardware. It doesn't
itself show a multi-level `RequestList` call (with a non-empty
path-string body) in action — the client already knew the full nested path
and went straight there — but that's consistent with, not contradictory
to, `RequestList`'s already-documented body-driven behavior. The actual
multi-level traversal example — `mhite`'s directory-listing server,
including a worked path-string request/response and the `EndOfListing`
requirement that makes it work correctly — is written up in full just
below.

**New data point for `EndOfListing` (0x2):** in the same capture,
`EndOfListing`'s already-known 13-byte body (`[u8 flag=1][4 zero
bytes][u64 0x7fffffffffffffff sentinel]`) appears immediately after a
**non-empty** (`count=2`) `Listing` response. Everywhere `Unknown0x7d3`
(0x7d3) has been observed in this doc's own captures, it's only ever
followed an *empty* (`count=0`) `Listing`. So the two may not be
interchangeable "end of browse" acks: `EndOfListing` (0x2) looks like the
general case (any listing, empty or not), while `Unknown0x7d3` may be
specific to the empty case — still not settled, but a sharper distinction
than before.

**`EndOfListing` (0x2) — renamed from `EndOfMessage`, and purpose now
substantially resolved**, per `mhite`'s own directory-listing server implementation in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8)
(the thread the user specifically flagged as instructive here). Building a
`FileTransfer` *server* (a computer offering itself as a source to a real
Denon player) exposed the purpose directly: **if a `RequestList`/`List`
request is answered with a `Listing` response but no follow-up
`EndOfListing`, the real player just keeps re-issuing the same
`RequestList` request forever** (observed as a tight repeat loop).
Sending `EndOfListing` right after `Listing` is what tells the
requester "that's the complete listing, stop asking" — this lines up
exactly with this doc's own "retry/rediscovery loop" side-finding from the
source-ejection capture (both players re-issuing `RequestList` every
~150ms-1.5s against each other after the source vanished — consistent
with never getting/sending a valid `EndOfListing` in that broken state).
So `EndOfListing` isn't a stray/optional message — **a correct server
implementation must send it after every `Listing` response**, not
just after empty ones.

The flag byte is also resolved: it's a **success/failure indicator**, not
just "always 1." `mhite`, from the same implementation: the byte is `1`
when the listing succeeded and `0` when `EndOfListing` is returned for a
listing of a nonexistent path or an ejected volume — directly analogous to
`FileStat`'s own exists/doesn't-exist flag. The trailing `u64 =
0x7fffffffffffffff` was debated in the thread as possibly encoding
`127.255.255.255` (the loopback broadcast address) rather than being a
pure sentinel, but neither participant reached a confirmed conclusion —
worth keeping in mind as an alternate reading, not adopting outright.

**CONFIRMED — `EndOfListing` does not reliably arrive *after* the `Listing`
message(s) it terminates.** This doc's older four-capture evidence already
flagged "before/after ordering inconsistency" as an open question (see
below); it's now directly confirmed against a real, ordinary single-level
`RequestList` — not just the earlier ambiguous multi-message case. Capture:
`fltx-listrequest.pcapng`, an SC6000 answering `RequestList("/HONUSZ (USB
1)")` (operationId 2): the device sent a **successful `EndOfListing` first**,
then the one real `Listing` entry (`"Engine Library"`) for that same
operationId *afterward*. A naive implementation that resolves/finalizes on
`EndOfListing`'s arrival (as this library's own `FileTransferConnection`
originally did) throws the real data away the moment it shows up a beat
later — this was reported live as "browsing into a subfolder shows empty,
even though the capture proves the device sent real data." Fixed by relying
on `Listing`'s own `last` flag (not `EndOfListing`'s position on the wire)
to know a listing is complete, and only resolving once *both* "a `last`
`Listing` has been seen" and "`EndOfListing` has been seen" are true,
regardless of order — see `FileTransferConnection.handleListingFrame`'s doc
comment for the full reasoning, including why a *failing* `EndOfListing` is
still treated as immediately authoritative (no real evidence of a failure
being followed by real entries, and waiting for a `last` `Listing` that's
never coming would just hang).

The name itself still isn't fully certain (this doc's older four-capture
evidence already showed inconsistent before/after `Listing`
ordering, and mhite's own implementation notes calling it
`fileTransferFrameEndMessage`), but "acknowledges/terminates a listing,
required for the requester to stop retrying" is now a well-evidenced
purpose, independently confirmed by making a real player misbehave in
exactly the predicted way when it's omitted.

**Generic path-based directory traversal — this is what the user's linked
thread meant by "directory traversal," now confirmed with a full worked
example.** `RequestList`/`List` (0x7d2) isn't limited to listing
top-level sources: its request body is `[pathLen][UTF-16BE path]` (empty
body = list the root), and the response lists whatever's at that path,
exactly as already documented above. `mhite`'s implementation demonstrates
this end-to-end by synthesizing a fake directory: serving a made-up
`"cowpoop"` entry at the root, then, when the real player follows up with
a `List` request for path `"/cowpoop"` (wire body confirmed: `pathLen=16`,
`"/cowpoop"` in UTF-16BE — 8 characters × 2 bytes, matching the "byte
length not char length" note above), responding with the same
`"cowpoop"` name again — and the fake directory shows up and is
browsable in the real player's UI. So there's no separate "list this
nested directory" primitive: traversal is just repeated `RequestList`
calls, each with a deeper path-string body built from the names returned
by the previous call — a plain `readdir`-style walk, one level per
request/response round trip.

**Implementation gotcha surfaced by the same work: real players reuse a
previously-issued transaction/operationId when re-listing a path they've
already visited**, rather than always expecting a fresh one from the
server. `mhite` hit this directly: a naive server that always waits for
requests and never remembers past `operationId`s per path got stuck
because the player would re-send a `List` for an already-visited
directory using the *same* `operationId` it used the first time — and
appeared to expect a response addressed to that reused id, not a new one.
The fix that worked was a **per-path `operationId`/txId cache**: keep
using the same id for a given path across repeat listings rather than
minting a new one every time. Worth taking as a real-world constraint for
any implementation acting as the *listing side* (a computer offering
itself as a source) — this doc's own captures never needed to exercise
this because the client role always initiated fresh operationIds per
logical operation, but a from-scratch server implementation will hit it.

**`Listing` (0x3) — renamed from `SourceLocations`**, to match `RequestList`
above and because it's not limited to top-level sources. Response body: `[u32 count][for each entry:
u32 nameLen, UTF-16BE name]`, plus 3 trailing flag bytes. Can span multiple
messages for the same `operationId` when there are many entries. **The 3
trailing bytes are now decoded**, per `mhite`'s implementation in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8):
`[First][Last][Directory]`, each a one-byte bool. `First`/`Last` mark the
first/last message of a (possibly multi-message) listing; `Directory`
indicates whether the returned names are directories/volumes (`1`) or
files (`0`). Every example seen so far — both in that thread and in this
doc's own captures — has all three bytes `01`, consistent with small,
single-message, directory-only listings; the files-vs-directories
distinction hasn't been directly exercised in either source yet.
`nameLen` is confirmed to be a **byte length** (the UTF-16BE-encoded byte
count), not a character count — same convention as every other
length-prefixed string in this protocol, worth calling out explicitly
since "charLength" elsewhere in this doc could be misread as character
count.

**`RequestChunkRange` (0x7d5) / `FileTransferChunk` (0x5)** — this is the
most solid part of the whole investigation, cross-confirmed across all three
captures. Request body: `[u64 const=1][u64 startChunkIndex][u64
endChunkIndex]` (every real request seen so far has `start == end`, i.e. one
chunk per request, despite the range-looking shape). Response body: `[u64
byteOffset][u32 byteLength][raw chunk bytes]` — confirmed exactly across many
cross-referenced examples in all three captures, including the SQLite magic
string landing at the correct offset inside chunk 0's payload. Large chunks
span multiple TCP segments; only the first segment carries the `fltx` header
(standard `FrameStream`-style reassembly applies, same as every other service
here).

**Chunk size is not a fixed 4096 — revise, don't fully retract, the
SQLite-page-size theory.** The old capture's chunk size (4096, `byteOffset
= chunkIndex × 4096`) held for that firmware. The fw5.0.3 capture's
`FileTransferChunk` responses for the same kind of `m.db` file are instead
**65536-byte chunks** (`byteLength = 0x00010000` every time). Reconstructing
part of the actual db from captured chunks (see the schema section below)
settled this precisely: the SQLite file's own header (offset 16) says its
real page size is **4096 on both firmwares** — confirmed by `374 pages ×
4096 bytes = 1,531,904 bytes`, exactly matching the `fileSize` seen on the
wire. So the wire-transport "chunk" isn't the SQLite page size at all on
fw5.0.3; it's a separate, larger transport-level batching unit that happens
to bundle exactly 16 real SQLite pages per chunk. The old firmware's chunk
size and SQLite's page size coinciding at 4096 looks like it was
coincidence (or the batching factor was simply 1 back then), not evidence
they're the same concept — worth keeping both numbers distinct in any
implementation (don't assume `chunkSize == sqlitePageSize`).

**`TransferComplete` (0x7d6)** — directly observed for the first time in the
single-transfer capture: `[magic 'fltx'][operationId][type=0x7d6]`, 12 bytes
total, **no body**. It's the very last frame of that session. Note: the
middle field is the *same* `operationId` used throughout the whole session,
not a separate "transfer number" distinct from `operationId` — worth
correcting against the original assumption that these might differ.

**`PageLock` (0x7d9) — renamed from `WalMode`, and response type corrected
to `0x7` (not `Unknown0x7d3`).** The old name assumed this toggles SQLite's
actual write-ahead-log journal mode; the volume and shape of the traffic
don't really support that (a real WAL-mode switch would happen once per
session, not dozens of times per chunk read), so it's renamed to something
that doesn't assert a specific mechanism we haven't confirmed. The
fw5.0.3 capture nails the shape down by volume: `PageLock` (0x7d9) and its
response occur 932 times each in that capture, in exact 1:1 lockstep, and
the response is type `0x7`, body `[u8 flag=1][u32 echoedValue]` — the
shape the old doc guessed, just filed under the wrong type code (`0x7d3` was
a mislabel; `0x7d3`/`Unknown0x7d3` is unrelated, see next paragraph). Request
body is a single u32 that's usually just `0` or `1`, toggling in rapid
back-to-back pairs (`1,0,1,0…`, sub-millisecond gaps) clustered right around
each chunk fetch — consistent with a per-page lock/unlock or
begin-read/end-read signal, which is what the new name reflects (still a
guess, not confirmed). A operationId can rack up dozens of these toggles
between chunk reads with no other traffic, so it's cheap and frequent —
this really does look like per-page bookkeeping, not a session-level mode
switch.

**Alternate `PageLock`/`0x7` theory from the same external thread, not
adopted but worth recording.** `mhite`, working from packet captures
between two real players in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8):
"it seems like `0x7d9` is a pause request and the `0x7` is a pause
response. The players seem to look for a bunch of different .db files and
start downloading them all, but basically immediately puts each of those
db transfers into a pause state." That's a coarser-grained "pause this
whole transfer" reading, versus this doc's own volume-driven "per-page
lock/unlock, one toggle per chunk fetch" reading (932:932 exact 1:1 count
in the fw5.0.3 capture, tightly clustered around each chunk). The two
aren't necessarily incompatible — a "pause" semantic could still manifest
as frequent short toggles if pausing/resuming happens once per page under
the hood — but neither this doc nor the external thread has anything that
cleanly distinguishes "lock/unlock a page" from "pause/resume a transfer."
Recording both readings rather than picking one.

**`PageLock`/`0x7` — RESOLVED: it's the lock-gated update trigger, and it
picks a winner between the two theories above.** Confirmed against
`fltx-player-player-op24.pcapng` by tracing the exact lock-state
transitions around two separate `DataUpdate` episodes on the same
long-lived `operationId` (36):

- **Episode 1:** the last `PageLock` value the receiver (`.83`) had sent
  before the episode was `0` (at 16.118s). 32 seconds of total silence
  follow. At 48.3738s the source starts re-sending an **identical**
  `DataUpdate` (`pairs=[(0,0),(18,18)]`) roughly every 130ms, for 6 seconds
  straight, while the receiver's last-announced state is still `0`. Then 4
  more seconds of silence. At 58.2627s the receiver sends `PageLock(1)`,
  gets the ack 0.6ms later, and **4.4ms after that** sends
  `RequestChunkRange` for exactly chunk 0 and exactly chunk 18 — the two
  ranges the `DataUpdate` had been announcing the whole time.
- **Episode 2, even cleaner:** a single `DataUpdate` at 139.3152s announces
  `pairs=[(0,1),(16,19),(21,22)]` — no retries this time. 10 seconds of
  total silence follow. At 149.2566s the receiver sends `PageLock(1)`, gets
  the ack 0.4ms later, and **5.4ms after that** requests chunks 0, 1, 21,
  and 18 — every one of them inside an announced range.

This resolves the confusion in the "Live-tested confirmation" section
below about a "multi-second unexplained gap" between a `DataUpdate` burst
and the matching chunk read: there's nothing unexplained about it — the
gap is simply how long the receiver stayed locked. The instant it
unlocks, the fetch is genuinely synchronous (single-digit milliseconds,
not a coincidence, confirmed twice). This also settles which `PageLock`
theory above is right: **`value = 1` sent by the receiver means
"unlocked, ready for updates"; `value = 0` means "locked"** (plausibly
"a local reader currently has this file open," matching the "per-page
lock/unlock" reading's mechanism more than the coarser "pause the whole
transfer" reading, though the exact trigger for *why* a real player locks
isn't confirmed — only that unlocking is what releases pending updates).
The separately-observed near-continuous 0/1 toggling (sub-millisecond
gaps, hundreds of times per capture, no chunk fetch nearby) is real too,
and is best read as the sender's own local database being read by
something unrelated to this network exchange (its own UI browsing the
library) — the lock state genuinely does flip that often, it's just not
what the `RequestChunkRange` burst was waiting on in these two episodes.
`FileTransferConnection`'s `pageLock`/`pageLockAck` events and
`sendPageLock` are unchanged by this finding (the byte shape was already
right); only the *meaning* of the value was open. `examples/filetransfer-watch.ts`
now implements the confirmed flow directly: download once, send
`PageLock(1)`, and on each `dataUpdate` event (while unlocked) immediately
fetch and merge the announced ranges into the local mirror — see that
file's own doc comment for the full implementation, including an
interactive "lock"/"unlock" demonstration of the other half.

**`Unknown0x7d3`** — reconsidered. Always an **empty-body** request,
sent immediately after an empty `Listing` response (`count=0`) that
itself followed an `EndOfListing`. Reads as "acknowledge an empty directory
listing / close out this browse", unrelated to `PageLock`. Purpose still a
guess, but the old doc's link between `Unknown0x7d3` and `PageLock` should be
dropped. (One instance in the big fw5.0.3 capture; many more consistent
instances in the source-ejection capture — see full writeup below.)

**`DataUpdate` (0x6) — RESOLVED.** Body structure, confirmed against every
single `DataUpdate` frame in `fw5_0_3-player-player_remote_source-source-plays.pcapng`
(39/39 frames matched, 0 exceptions) by reassembling both TCP directions
and parsing the raw bytes directly: `[u64 count][count × (u64
startChunkIdx, u64 endChunkIdx)][u64 currentFileSize]`. This was prompted
by the user's own byte-level read of three real examples (reproduced
below in the original hand-annotated form, which is what led to checking
this systematically):

```
// count=1, one range (chunk 0–0), trailing = 188,416
0x00,0x00,0x00,0x2c,            // outerLen
0x66,0x6c,0x74,0x78,            // 'fltx'
0x00,0x00,0x00,0x32,            // operationId = 50
0x00,0x00,0x00,0x06,            // type = DataUpdate
0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,  // count = 1
0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,  // range[0].start = 0
0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x01,  // range[0].end = 1  (chunks 0–1)
0x00,0x00,0x00,0x00,0x00,0x02,0xe0,0x00   // currentFileSize = 188,416
```

The trailing `u64` is the watched file's **current total byte size**, not a
growth counter or an "outstanding items" count as previously guessed —
confirmed by checking it against the actual on-disk files the user
provided: operationId 36's `DataUpdate`s all carry `1,531,904`, which is
`m.db`'s exact real size; operationId 50's all carry `188,416`, which is
`hm.db`'s exact real size (`ls -la` on the real files matches byte for
byte). The `(start, end)` pairs are genuine chunk-index ranges — unlike
every real `RequestChunkRange` *request* seen so far (which always has
`start == end`), `DataUpdate` ranges do vary, e.g. `(0, 1)`, `(16, 19)`,
`(21, 22)` seen in one real frame — the same `[start][end]` shape
`RequestChunkRange` uses, just actually exercised as a range here.

**The content is real and meaningful — but see the live-tested section
further below before concluding it's a synchronous trigger.**
Cross-referencing the now-decoded ranges against what gets requested
afterward, in this same capture: operationId 36 sends `DataUpdate` with
`pairs=[(0,0),(18,18)]` (chunk 0 = the header, chunk 18 =
`PerformanceData`'s leaf pages, already independently confirmed via
`dbstat`) **31 times in a row** over about 6 seconds, then goes quiet —
and **~4 seconds later**, `.83` issues `RequestChunkRange` for exactly
chunk 0 and exactly chunk 18, nothing else. Later in the same capture, a
single `DataUpdate` announces `pairs=[(0,1),(16,19),(21,22)]`, and **~10
seconds later** `.83` requests chunks 0, 1, 18, and 21 — every one of them
falls inside an announced range. That's real correlation between what
`DataUpdate` names and what eventually gets pulled — hard to square with
"meaningless outstanding-item counter," since the specific chunk indices
line up with genuine, independently-confirmed table locations, not
arbitrary numbers. **But** a separately-run live test against real
hardware (see "Live-tested confirmation" below, using a different capture
— `fltx-player-player-op24.pcapng`) found the *identical* pattern (a burst
of ~30 identical `DataUpdate`s, then a multi-second gap, then the matching
chunk reads) and concluded the opposite: that gap is real evidence against
treating `DataUpdate` as an immediate go-fetch signal, since a true
trigger wouldn't need a multi-second unexplained delay. Both observations
are correct and not actually in conflict once you separate "what the field
contains" from "whether a client should act on it synchronously" — see the
reconciliation in that section.

**This also reconciles the two previously-contradictory cases from the
original big capture** (operationId 146 vs. 148), now decoded with the
same field layout:
- **OperationId 146** (a fresh `hm.db` load, not a change to an
  already-cached copy): `DataUpdate` starts at `pairs=[(0,0)]`,
  `size=184,320`, then widens to `pairs=[(0,2)]` (i.e. "the whole file as
  far as I know so far") while `size` genuinely grows to `188,416` — one
  full page (`4096` bytes) larger, landing exactly on `hm.db`'s real
  on-disk size. So the earlier "+4096 growth" observation was correct all
  along; it just needed the right field boundaries to read it as "the
  file's real size updated during a fresh load," not a generic counter.
  The three `DataUpdate`s that seemed to precede an unanswered
  `RequestChunkRange` retry aren't a competing "keepalive filler" case —
  they're the same "announce what's available, come get it" mechanism,
  just for a fresh whole-file load rather than a narrow re-read.
- **OperationId 148** (the small-file push-loop retry): `DataUpdate`
  stays at `pairs=[(0,0)]`, `size=0` — **unchanged across all ~43
  retries**, right up to the last instance observed before
  `TransferComplete`. Read together with the size-tracking finding above,
  this is a coherent, not contradictory, signal: from the announcing
  side's perspective the pushed file genuinely doesn't exist yet (size 0)
  for the entire retry window — plausibly *why* the pusher keeps
  retrying, since it has no signal the push ever landed. Checked
  specifically whether `size` ever flips to non-zero right before the
  final `TransferComplete` (which would answer this doc's top open
  question, what ends the retry loop) — **it doesn't**, at least not
  observably in this trace; the last `DataUpdate`, 12 seconds before
  `TransferComplete`, still reads `size=0`. So `DataUpdate`'s own meaning
  is now solid, but it doesn't resolve the retry-loop-ending question —
  that stays open, see below.

**RESOLVED — the source owner never pushes; it's pull-only in that
direction.** `fw5_0_3-player-player_remote_source-source-plays.pcapng` was
captured specifically to test this: `.84` loads a track locally, edits its
beatgrid, and plays it, while `.83` (the remote consumer) is connected and
periodically reading. Across the full ~233-second capture, **`.84` sends
`PushChunkData` zero times.** But the change is real and substantial:
re-reading page 0 (the `m.db` header, which carries SQLite's own
`change_counter`/`version_valid_for` fields) via three separate plain
`RequestChunkRange` pulls at different times shows `change_counter` at
`151` early on, then `183` about a minute later (32 committed transactions
happened on `.84`'s side during track load/analysis/beatgrid editing), then
`184` later still. `.84` made all of those changes with **ordinary local
file I/O** (it owns the disk, no network protocol needed) and never once
announced them — `.83` only finds out because it periodically re-fetches
chunk 0 and notices the counter moved.

It's not a blind re-scan either: after the initial full read, `.83`'s later
re-reads are narrow — chunk 0 (the header) plus, notably, **chunk 18**
(byte range 1,179,648–1,245,183, i.e. SQLite pages 289–304). Checked against
the real `m.db` (see below): those page numbers are almost entirely
`PerformanceData`'s own leaf pages. So the client isn't just polling "did
anything change" — it's cheaply checking the header, and when that says
yes, going straight to the specific table it actually cares about
(waveform/beatgrid/cues) rather than re-reading the whole file.

**So the full picture, now confirmed on both sides:**
- **Owner → consumer** (this capture): pull-only. The owner writes locally
  and never pushes; the consumer polls the header and selectively re-reads
  the region it's watching.
- **Consumer → owner** (the original big capture): the opposite —
  `PushChunkData`, because the consumer *doesn't* have local disk access to
  the owner's storage and has no other way to hand over what it changed or
  computed.

This is a clean, asymmetric design and there's no remaining ambiguity to
chase here for implementation purposes: **a client only ever needs to
implement `PushChunkData` for its own writes to a source it doesn't own; it
never needs to *receive* one.** Detecting remote changes is entirely a pull
concern — poll (or re-check on `Ping`/`DataUpdate` activity) and re-`RequestChunkRange`.

**Bonus confirmation — `PushChunkData` really does carry arbitrary files,
not just db pages.** The real device data included the actual
`OverviewData/` folder (`OverviewData/<uuid>/<trackId>.rgb`, one waveform
overview file per track). `OverviewData/ef2788a0-.../147.rgb` is **820
bytes and byte-for-byte identical** to the compressed `PushChunkData`
payload decoded earlier for operationId 147/148 — confirmed with a direct
diff. The real `Track` table confirms `trackId 147 = beatInfo120-16bar.mp3`
and `148 = beatInfo120-16bar.wav`, matching those operationIds exactly. So
this wasn't `overviewWaveFormData` being pushed as a BLOB inside `m.db` —
it's a **separate on-disk file**, already stored pre-compressed in exactly
the wire format seen (`[u32 uncompressedSize][zlib stream]`), transferred
through the *same* generic `PushChunkData`/`RequestChunkRange` machinery
used for `m.db` itself. One mechanism, addressed by path, works for both
the shared database and per-track auxiliary files.

**Practical guidance for "fold source's changes into our local copy":** now
confirmed to always be a pull, so the implementation is: periodically (or
on some detected trigger) re-`RequestChunkRange` chunk 0 of a watched file,
compare `change_counter` against what you last cached, and if it moved,
re-fetch whatever specific region you actually care about (mirroring what
`.83` did here — checking the header cheaply, then going straight to
`PerformanceData`'s pages rather than the whole file). Applying the result
is simple either way: every `FileTransferChunk`/`PushChunkData` payload is
a literal, self-contained `[byteOffset][byteLength][raw page bytes]`, and
since SQLite pages are self-contained on-disk units, "folding in a change"
is just writing those raw bytes at that byte offset into your local cached
copy. The one real engineering caution: don't do this while a live
`sqlite3` connection has that same local file open — its own in-memory
page cache won't know the file changed underneath it. Safer to write to a
shadow copy and swap it in, or close/reopen the connection after applying
updates.

**Live-tested confirmation of the pull-and-compare model, plus a real
client's actual polling cadence (`fltx_watch-0x7d5_looping.pcapng` /
`fltx-player-player-op24.pcapng`).** This library's own `filetransfer-watch`
example was run for 13 seconds against a live, otherwise-untouched SC6000,
re-issuing `RequestChunkRange(0,0)` on the same `operationId` every ~1
second (13 requests total). Every single response was **byte-for-byte
identical** (same SHA-1, `change_counter=185`, `page_count=374`, all 13
times) — exactly what "poll and compare" should produce when nothing on the
device actually wrote to the file during the watch window, not a sign of a
broken watch. Comparing against a separately captured real client session
on the same hardware (`fltx-player-player-op24.pcapng`, 149 seconds, one
long-lived `operationId`) shows this library's example is functionally
correct but far more trigger-happy than a real client: the real client's
`RequestChunkRange` calls arrive in short bursts — 12 calls in the first
1.7 seconds (chunks 0–2 and 14–22, i.e. header plus several `PerformanceData`
pages, matching the earlier chunk-18 finding above), then a 56-second gap,
then 2 more calls, then a 91-second gap, then 4 more — rather than a steady
fixed-interval single-chunk loop. It also independently reinforces the
existing skepticism above about `DataUpdate` being a reliable "go re-fetch
now" *trigger*: a burst of 33 **byte-for-byte identical** 48-byte
`DataUpdate` messages arrived on the same `operationId` over about 6
seconds, and only ~4 seconds after that burst ended did the client
actually re-issue `RequestChunkRange`. This is the same pattern (~30
repeats, multi-second gap, then a matching chunk read) independently
observed and byte-decoded in `fw5_0_3-player-player_remote_source-source-plays.pcapng`
(see the `DataUpdate` writeup above) — **update: "still-outstanding-count"
is now retracted**, since the body has since been fully decoded as `[u64
count][count × (u64 startChunk, u64 endChunk)][u64 currentFileSize]`, and
the specific chunk ranges named (`(0,0)`, `(18,18)` — real header and
`PerformanceData` locations, not arbitrary numbers) line up with what
eventually gets requested. So the field's *content* is real and meaningful,
not a placeholder counter — but this live-tested timing gap is still the
right reason to distrust it as an *actionable, synchronous* signal: a
multi-second unexplained delay between the announcement and the matching
read is not what a real push-trigger should look like, whatever the body
contains. Practical reading: treat `DataUpdate` as **diagnostic/observable
evidence of what a well-behaved client eventually reads**, useful for
understanding and cross-checking behavior, but not as a signal this
library's own client-role code should drive re-fetch timing off of — the
existing poll-and-compare model (re-check `change_counter` on your own
cadence) remains the right implementation approach regardless. Separately,
`PageLock`/`PageLockAck` fired 566 times across the same 149 seconds —
almost continuously (roughly every 10–100ms) and clearly decoupled from
whether a chunk read was in flight —
which reads much more like an independent, near-constant liveness/heartbeat
signal than something that brackets each individual chunk read one-to-one.
**Practical takeaway for this library's `filetransfer-watch` example:** its
current fixed-interval, chunk-0-only polling is a correct and reasonable
simplification of the confirmed model, not a bug — seeing the exact same
bytes on every poll just means the watched file genuinely hasn't changed
yet. To actually observe a `change_counter` bump with this example, the
watched track needs a real edit made through the SC6000 itself (a cue
point, loop, or beatgrid edit, per the earlier `change_counter`
151→183→184 finding) during the watch window.

**SUPERSEDED by the `PageLock` finding above.** The "distrust `DataUpdate`
as a synchronous trigger" conclusion in this section, and the "fixed-
interval chunk-0-only polling is the right practical takeaway" conclusion
just above, were both reached without accounting for lock state — tracing
the exact same `op24` capture's `PageLock` transitions (see the `PageLock`
writeup above) resolves the "multi-second unexplained gap" as nothing more
than however long the receiver stayed locked, with the actual fetch
following its own `PageLock(1)` by single-digit milliseconds, twice. The
gap was never evidence against `DataUpdate` being meaningful; it was
evidence that timing has to be read together with lock state.
`examples/filetransfer-watch.ts` has since been rewritten to implement the
confirmed flow (download once, announce unlocked, fetch and merge
announced ranges on each `dataUpdate` while unlocked, with an interactive
demonstration of locking) rather than blind fixed-interval chunk-0
polling. This paragraph and the one above are kept for the historical
record of how the timing evidence looked in isolation, not as current
guidance.

**And a concrete implementation-relevant finding from the retry
behavior:** in the observed small-file push (operationId 148), `.83` didn't
push once and move on — it resent the **identical 832-byte `PushChunkData`
body ~43 times over ~21 seconds** (roughly every 100–150ms, `PageLock`
toggling 3/0 bracketing each attempt, `Ping`/`DataUpdate`/`PingAck`
interleaved throughout), then went quiet for another ~12 seconds before
finally sending `TransferComplete`. Nothing we can see distinguishes
"success, stop retrying" from "still retrying" at the wire level — no
distinct ack for the push content itself, just the generic `PushComplete`
(0x7d8, sent every time, whether or not anything actually changed) and
`PageLockAck`. So a real client implementation may need retry-until-some-
condition logic here rather than a simple fire-and-forget push, and we
don't yet know what that condition actually is (timeout? explicit signal
we haven't identified? peer-side confirmation via a mechanism outside
FileTransfer entirely, e.g. a StateMap change?).

**`Ping` (0x7da) / `PingAck` (0xa) — new pair, fw5.0.3.** Request: 8 bytes,
always zero. Response: 9 bytes, `[u8 flag=1][u64 zero]`. Sent very
frequently (sub-second to few-second intervals) using a small rotating set
of operationIds (observed: 140, 141, 146–149) tied to whichever
transfers/watches are currently active — looks like a per-transfer
keepalive/liveness check rather than anything content-bearing. Frequently
appears interleaved with `DataUpdate` on the same operationId, suggesting
these "ping" operationIds are being used as long-lived *watch* handles on a
resource (subscribing to its growth/changes) rather than one-shot read
operations, which is a departure from how operationId was described in the
older two captures (constant for the life of *one* read).

**`PushChunkData` (0x7d7) / `PushComplete` (0x7d8) — new, fw5.0.3, semantics
still open.** `0x7d7`'s body is byte-for-byte the same shape as
`FileTransferChunk`'s response (`[u64 byteOffset][u32 byteLength][raw
bytes]`), but it's sent as a *request*-coded message, and in every observed
case it's sent by the same host that was, moments earlier for the same
operationId, the one issuing `RequestChunkRange`/reading via `0x7d5`/`0x5` —
i.e. the reader appears to turn around and re-send chunk-shaped data outward
on the wire. `0x7d8` always has an empty body and reliably follows a run of
one or more `0x7d7` messages, reading like an end-of-batch marker — same
empty-body/finalizer pattern as `TransferComplete` (0x7d6), which is why
it's now named `PushComplete` rather than the initial "ChunkFlush" guess.
Two distinct usage patterns were observed:
- **Re-delivery of already-read pages** (operationIds 36, 50 — the two
  `m.db`-style database loads): the `0x7d7` payloads exactly match earlier
  `0x5` chunk-read responses for the same byte offsets (verified by
  comparing raw bytes), sent in bursts of several at a time, then a chunk
  index bump, repeat.
- **Small-file delivery, compressed** (operationIds 147/148 — this is almost
  certainly the "transferring a small file" part of this capture): body is
  832 bytes total, `byteOffset=0`, `byteLength=820`, and those 820 bytes
  decode as `[u32 uncompressedSize][zlib/DEFLATE stream]` — confirmed by
  actually decompressing it in Python: `zlib.decompress()` succeeds and
  produces exactly `uncompressedSize` (3099) bytes. This is the first
  confirmed use of compression anywhere in the FileTransfer protocol. The
  decompressed content is mostly zero-filled with sparse structured values
  near the start — consistent with a small binary analysis/overview file
  (waveform or similar), not another SQLite db.

**Revise "always follows a PushChunkData run" — older-firmware evidence
from the same external thread shows `0x7d8` sent with no `PushChunkData`
involved at all.** In a capture `mhite` posted in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8)
(older firmware, two Engine players talking directly, different
implementation): Player1 requests a file size (`0x7d4`) for a path,
Player2 replies with `FileSize` (`0x4`), Player1 issues unrelated requests
on a different operationId, then sends `0x7d8` on the *original*
operationId — with **zero `0x7d7`/`PushChunkData` frames anywhere in the
sequence** — and only resumes that operationId with a `RequestChunkRange`
(`0x7d5`) *after* further unrelated traffic in between. mhite's own read:
`0x7d8` means something closer to "pause on this operationId for now, I
may come back to it" — a general yield/hold signal scoped to an
operationId, not something intrinsically tied to finishing a push batch.
That's broader than this doc's own fw5.0.3 evidence supports on its own
(where `0x7d8` has only ever been observed immediately after a
`PushChunkData` run) — best read as: the fw5.0.3 pattern is one specific
use of a more general "pause this operationId" signal, not its sole
purpose. Worth keeping both readings until an implementation actually
needs to decide what to do on receipt of `0x7d8` for an operationId with
no pending push.

**Possible `Ping`/`PingAck` directionality wrinkle, flagged but not
confirmed.** In the same older-firmware capture, mhite noted a `PingAck`
(`0xa`)-shaped response arriving with no clearly-preceding `Ping` (`0x7da`)
request visible in that snippet, immediately followed by a `0x7d8` on the
same operationId — floated as a possible "hey, are we still doing anything
with this operationId?" query answered by "yes, just not now" (`0x7d8`).
This doesn't match this doc's own fw5.0.3 evidence, where `Ping`/`PingAck`
is a clean 1:1 request/response pair — but the snippet mhite posted may
simply have been missing the `Ping` request due to how it was trimmed for
the writeup, not a real protocol difference. Flagging as an open question
rather than revising the existing `Ping`/`PingAck` writeup.

**Session topology (per the user) and directionality confirm this is DB
sync, not an echo/cache artifact.** In this capture, `.84` is the player
with the physical USB drive (`HONUSZ (USB 1)`) attached; `.83` is a second
player using that same drive as a *remote* source, so it has to download
the library db and any needed track files from `.84` over FileTransfer.
Any local changes either player makes (play counts, hot cues, loop points,
etc.) have to get synced back into the shared db. Checking the direction
bears this out exactly: **`0x7d7` is sent exclusively by `.83`, never by
`.84`** (confirmed — `0x7d7` never appears anywhere in `.84`'s outbound
stream in this capture). Combined with `.83` also being the one issuing all
the `RequestStat`/`RequestChunkRange`-style reads, `.83` reads from `.84`'s
db over the normal path and writes back over `PushChunkData` — a genuine
one-directional write channel from consumer to owner.

**And the pushed pages actually change over time — this isn't a re-read
echo.** Page 0 of the `m.db`-style file (operationId 36) is a standard
SQLite file header, which has two well-known fields per the SQLite file
format spec: `change_counter` (offset 24) and `version_valid_for` (offset
92), both u32 BE, and SQLite bumps them together by exactly 1 on every
committed write transaction. Across the repeated `PushChunkData` sends for
page 0 in this capture, both fields sit at `104` for a run of pushes, then
jump together to `105` on a later push — `page_count` (offset 28) stays
constant at `374` throughout. That's the textbook signature of a page
getting re-pushed *because the underlying database was actually
committed to* between sends, not a passive resend of unchanged data. So:
**`PushChunkData` is confirmed to be syncing real, evolving SQLite page
content** — whole 65536-byte pages, not SQL statements or diffs — which
matches the user's own theory exactly. What still isn't nailed down is the
trigger/cadence (why *these* pages, why *this* often) and what
`PushComplete` (0x7d8) actually commits on the receiving end.

**`DeviceShutdown` (0x9) — now confirmed, name holds up.** Captured directly
by the user ejecting the USB drive from `.84` mid-session. Frame shape:
`[len=12][magic 'fltx'][operationId][type=0x9]` — 12 bytes total, **no
body**, identical envelope shape to `TransferComplete` (0x7d6). `.84` sent
one per currently-open operationId in a tight burst (11 frames inside 0ms of
each other in the capture): `2, 139, 41, 45, 36, 50, 146, 140, 141, 149, 45`
(the repeat of `45` is presumably two distinct logical operations that had
recycled the same small integer). Cross-referencing against the earlier
150-second capture: **`36`/`50` are exactly the two `m.db`-style database
loads, and `140/141/146/149` are exactly the `Ping`/`DataUpdate` watch
handles** identified there — strong independent confirmation both that
those really were long-lived open handles (not one-shot IDs) and that
`DeviceShutdown` is a real per-operation teardown notification, sent once
for every operation whose backing resource just disappeared. Per the user,
older firmware was seen sending this just **once, with `operationId = 0`**
— plausibly a broadcast form meaning "all open operations," collapsed into
individual per-operation messages in newer firmware. Not yet confirmed
whether `operationId = 0` is ever reserved/meaningful elsewhere (worth
checking if it ever appears as a real ID in any other message type — so far
it hasn't).

**New evidence: `DeviceShutdown` also fires when a client skips a required
step, not only when the backing resource actually disappears.** Live-tested
against a real SC6000: `RequestStat` on a still-present file succeeded
normally (`exists`, correct `fileSize`), but then calling `RequestChunkRange`
directly on that same `operationId` — without an intervening
`RequestFileSize` — got back a `DeviceShutdown` for that `operationId`
instead of a chunk. The file never went anywhere; only the client's call
order was wrong. This means `DeviceShutdown`'s name and "resource is gone"
framing (both here and in `mhite`'s independent report below) capture only
one of its triggers — it reads more generally as **"this operationId is
being forcibly torn down,"** which the device applies both to a real
disappearance (eject) and to a client protocol violation (skipping
`RequestFileSize` before the first `RequestChunkRange` on an operationId).
Practical takeaway: always call `RequestFileSize` at least once on an
operationId before its first `RequestChunkRange`, even if `RequestStat`
already reported a `fileSize` — the two calls are not interchangeable
gatekeeping-wise, only `RequestFileSize` appears to "arm" chunk reads on
that operationId. `FileTransferConnection`'s example scripts (download,
watch) now both do this; still unconfirmed whether the requirement is
per-operationId-once, or whether it's actually the *first request touching
this path* that matters regardless of operationId — worth checking with a
capture that reuses an already-armed operationId against a second path.

Independently corroborated in
[icedream/go-stagelinq#8](https://github.com/icedream/go-stagelinq/issues/8):
`mhite` observed `0x9` "triggered on every visited (aka subscribed)
directory when its containing storage device is ejected," each carrying
"a previous transaction ID the client used to list/subscribe to the
directory previously" — usable to purge a directory cache for that
device. That description is narrower than what's confirmed here (their
implementation only tracked browse/`List` operationIds, while this doc's
own capture shows `0x9` sent for *every* kind of open handle on the
device — both `m.db`-style read operationIds and `Ping`/`DataUpdate` watch
handles) but not contradictory: both are consistent with "one `0x9` per
still-open resource handle tied to the device that just disappeared" —
`mhite`'s server just had a narrower set of handle types to track.

**Post-eject `FileStat` behavior refines (and mostly resolves) the earlier
"0xff-sentinel" open question.** Immediately after the `DeviceShutdown`
burst, `.83` issued fresh `RequestStat` calls for paths it had cached from
the now-gone device, and got back exactly the same "byte 0 = `0`,
`0xff`-filled fields" shape flagged earlier as an unexplained variant
(`0000000000008000000000000000ffffffff008000...`). Since we now know for
certain the queried path no longer exists at all (the whole device is
gone), this is much better read as an **error/not-found response** than the
earlier "maybe it's a directory" guess — byte 0 = `0` most likely means
"doesn't exist" (could still cover directories too, since a bare directory
listing was never separately confirmed either), and the `0xff` fields are
the "not applicable" placeholders for a stat that can't be satisfied. Worth
still confirming against a capture with a *known* directory path while the
device is present, to see whether that gets the same shape or a distinct
one — "doesn't exist" and "is a directory" may or may not be
distinguishable in this response.

**`Unknown0x7d3` — much larger sample now, same pattern holds.** The
eject capture is full of short-lived polling exchanges on brand-new TCP
connections (both directions — sometimes `.83` polling `.84`, sometimes the
reverse), each following the identical sequence: `RequestList` (empty
body) → `Listing` (`count = 0`) → `EndOfListing` → `Unknown0x7d3`
(empty body). That's roughly 8 clean repeats of the exact same 4-message
pattern in under 3.5 seconds, all agreeing with the one instance seen in the
big capture. This raises confidence in "acknowledges/closes an empty browse
result" considerably, though it's still only ever been observed following
an *empty* `Listing` — whether `0x7d3` also follows non-empty
listings, or whether it's really acknowledging `EndOfListing` specifically
regardless of count, is still open (no non-empty counterexample either
way). This polling pattern itself is also a small side-finding: after the
source disappears, both players keep re-issuing `RequestList` against
each other on fresh connections every ~150ms–1.5s, always getting an empty
result back — reads like a retry/rediscovery loop, not something tied
specifically to the ejected device (`.83` never had its own source to begin
with, and this happens in both directions).

## Documented flows

Synthesized sequences pulling together the per-message writeups above into
"what a real exchange looks like end to end." These are the confident,
common-case shapes — see the relevant message's own writeup above for
edge cases, open questions, and the evidence behind each step.

### 1. Connect + directory traversal / listing

```
A ─ ServiceAnnouncement ──────────────────────────────▶ B      (standard connect handshake, service name "FileTransfer")
A ◀───────────────────────────────── ServiceAnnouncement ─ B
A ─ Unknown0x8 (len=2, "2") ───────────────────────────▶ B      (shape confirmed, purpose still unknown — see Open questions)
A ◀────────────────────────── Unknown0x8 (len=2, "1") ─ B

A ─ RequestList (empty body) ──────────────────────────▶ B      (opId=N, "list the root")
A ◀────── Listing (count, [names], First/Last/Directory) ─ B
A ◀──────────────────────────────── EndOfListing (flag=1) ─ B   (required — omit this and A will keep re-sending RequestList)

# To go deeper, repeat with a path string built from a name just returned:
A ─ RequestList("/Music (USB 1)") ─────────────────────▶ B      (same or a cached opId if this path was listed before, see below)
A ◀──────── Listing(count, [names], First/Last/Directory) ─ B
A ◀──────────────────────────────── EndOfListing (flag=1) ─ B
```

- `EndOfListing`'s flag is `0` (not `1`) and `Listing`'s count is `0` when
  the queried path doesn't exist or the device is gone — in that
  empty-listing case, this doc's own captures additionally show an
  `Unknown0x7d3` (empty body) sent right after `EndOfListing`, whose
  purpose is still an open guess ("acknowledge an empty listing / close
  out this browse").
- There's no separate "list this nested directory" message — traversal is
  just repeated `RequestList` calls, each with a deeper path string built
  from names returned by the previous call. See the worked `"cowpoop"`
  example above for a real confirmed instance of this.
- **Implementation note if you're the listing side** (offering yourself as
  a source): real players reuse the same `operationId` when re-listing a
  path they've already visited, so a per-path `operationId` cache is
  required, not optional — see the writeup above.

### 2. Requesting a file from a device

```
A ─ RequestStat("/Music (USB 1)/Engine Library/m.db") ─▶ B
A ◀────────────────────────────────── FileStat(53 bytes) ─ B    (exists flag, permission-ish field, 3×13-byte blocks, u64 fileSize)

A ─ RequestFileSize(path + trailing u32=0) ────────────▶ B
A ◀───────────────── FileSize([u32=0][fileSize][u32=1]) ─ B     (lightweight existence/size check; fileSize matches FileStat's numerically)

A ─ RequestChunkRange(const=1, startIdx=0, endIdx=0) ──▶ B
A ◀────── FileTransferChunk([byteOffset][byteLength][bytes]) ─ B
A ─ RequestChunkRange(startIdx=1, endIdx=1) ───────────▶ B
A ◀────── FileTransferChunk(...) ─ B
   ... repeat per chunk needed (chunk size is a transport-level batching
       constant — 4096 bytes on old firmware, 65536 bytes / 16 SQLite
       pages on fw5.0.3 — not the same thing as the underlying file's own
       page size) ...
A ─ TransferComplete (empty body) ─────────────────────▶ B      (sent by the reader once it's done with this operationId)
```

- `RequestStat`/`FileStat` and `RequestFileSize`/`FileSize` overlap
  (both give you the size, and both encode "doesn't exist"), but both are
  seen used together in real captures — worth requesting both rather than
  assuming one supersedes the other, since `FileStat`'s other fields
  (permission-ish bytes, the still-undecoded 13-byte blocks) might matter
  for behavior we haven't reverse engineered yet (see `mhite`'s own report
  of downloads mysteriously failing when he only forwarded the size and
  faked the rest of the `FileStat` body).
- Chunk requests aren't necessarily sequential in real captures (both
  firmwares) — see "Chunk request ordering" in Open questions. A correct
  client should probably tolerate/expect non-sequential fetches (e.g. an
  on-demand SQLite page cache) rather than assuming a linear download.
- `RequestChunkRange` can go unanswered briefly on a freshly-opened
  operationId (`DataUpdate` filler observed in the gap) — retrying an
  unanswered request may be a required part of a correct client, not a
  bug. `PageLock`/`PageLockAck` toggling is typically interleaved around
  each chunk fetch and doesn't need to block the request/response flow
  above; it's frequent, cheap bookkeeping alongside it.

### 3. Retrieving updates to a file

Two different flows here, depending on who changed the file — see the
"source owner never pushes" writeup above for the full evidence. There is
**no push-to-consumer direction** in this protocol as currently understood
— all change propagation is either consumer-polls-owner, or
consumer-pushes-its-own-writes-to-owner.

**3a. The source owner changed the file (you have to notice and re-pull):**

```
# Some time after the initial full read from Flow 2 (same operationId, kept open as a "watch"):
A ─ RequestChunkRange(startIdx=0, endIdx=0) ───────────▶ B      (re-read just the header/chunk 0)
A ◀────── FileTransferChunk(chunk 0 bytes) ─ B
   # compare the SQLite header's change_counter (offset 24) / version_valid_for (offset 92)
   # against what you cached last time
   if unchanged: nothing to do, check again later
   if changed:
A ─ RequestChunkRange(startIdx=K, endIdx=K) ───────────▶ B      (K = the specific chunk(s)/table you actually care about — e.g. PerformanceData's leaf pages, not the whole file)
A ◀────── FileTransferChunk(chunk K bytes) ─ B
   # apply: write the raw bytes at byteOffset into your local cached copy
   # (SQLite pages are self-contained, so this is a safe, simple byte-range overwrite —
   #  just don't do it while a live sqlite3 connection has the same local file open)
```

`Ping`/`PingAck` and `DataUpdate` traffic on the same operationId (a
long-lived "watch handle," not a one-shot read) are observed interleaved
throughout this whole flow. `DataUpdate`'s body is now fully decoded
(`[count][chunk ranges][currentFileSize]`, see above) and its named ranges
do correlate with what eventually gets read — but a multi-second gap
between the announcement and the matching read, confirmed against live
hardware, means it's not safe to treat as a synchronous "fetch now"
trigger. Treat it as a liveness/keepalive nudge and a useful diagnostic,
not as the thing that should drive your re-fetch timing — poll on your own
cadence (as in this flow) regardless of what `DataUpdate` is doing. If the
operationId is torn down by a `DeviceShutdown` (0x9), drop the watch — the
resource is gone.

**3b. You changed a file you don't own the disk for (push your own writes back):**

```
A ─ PushChunkData([byteOffset][byteLength][raw bytes]) ▶ B      (re-sent on the same operationId you originally read this file on)
A ─ PushChunkData(...) ─────────────────────────────────▶ B      (can be several in a burst — either re-delivered/modified pages, or a whole small file, [u32 uncompressedSize][zlib stream])
A ─ PushComplete (empty body) ──────────────────────────▶ B      (fw5.0.3: reliably follows a PushChunkData run; older-firmware evidence suggests this may be a broader "pause this operationId" signal, not exclusively an end-of-push marker — see above)
   ... this doc's own capture shows this whole PushChunkData(s)+PushComplete
       sequence repeated ~43 times, unchanged, over ~21 seconds before ...
A ─ TransferComplete (empty body) ──────────────────────▶ B
```

- **This is the least settled flow.** There's no distinct wire-level ack
  for "the push succeeded" that's been identified — `PushComplete` is
  sent every time regardless of outcome. An implementation likely needs
  retry-until-some-condition logic here, and what that condition actually
  is remains this doc's top open implementation question (see "Suggested
  next steps").
- The owner side never needs to implement *receiving* a push in the
  reverse direction — this doc's dedicated capture testing that
  (`.84` playing/editing locally) confirms zero `PushChunkData` frames
  sent by the owner across the whole session; owner-side changes are
  always the pull flow in 3a instead.

## `m.db` schema — recovered from wire captures, then confirmed against the real files

Initially reassembled a partial copy of `m.db` (operationId 36 in the big
fw5.0.3 capture) directly from the `FileTransferChunk` payloads already
extracted from that pcap — just writing each `[byteOffset]`-tagged chunk
into a sparse buffer at its offset. 12 of 374 pages' worth of chunks were
present (the rest were holes), but page 1 happened to be an interior
b-tree page whose 4 schema-leaf children (23, 24, 29, 38) were all within
the pages already captured — enough to recover the **entire schema**
(every `CREATE TABLE`/`INDEX`/`TRIGGER`/`VIEW` statement in
`sqlite_master`). No `sqlite3` CLI was available in this sandbox (no root
to install it), so this was done by hand-parsing SQLite's page format and
record format directly in Python.

**Since confirmed directly against the real device files** (the user
provided the actual `m.db`/`hm.db`/`stm.db`/`sm.db` and the `OverviewData/`
folder from the source drive, pre-eject). The real `m.db` opens cleanly
(`PRAGMA integrity_check` → `ok`), matches the reconstructed schema and
rootpages exactly, confirms `page_size = 4096`/`page_count = 374`, and its
header `change_counter` (150) lines up almost exactly with what the wire
captures show at the start of the source-plays session (151 — a single
commit's difference, consistent with this file being copied moments before
that capture started). This turned several wire-only theories into
ground-truthed facts — see the resolved `PushChunkData` writeup above and
the corrections below.

Confirmed along the way: the SQLite header's own page-size field (offset
16) reads `4096`, and `374 pages × 4096 bytes = 1,531,904 bytes`, which
matches the `fileSize` values seen in `FileSize` responses exactly.
So the **actual SQLite page size is 4096**, same as the old firmware — the
wire-transport "chunk" size (65536 bytes in fw5.0.3, 4096 in the old
firmware) is a separate, transport-level batching constant, currently
equal to 16 real SQLite pages per chunk on the new firmware. This
supersedes the earlier "maybe chunk size = page size" theory: they're
unrelated concepts that happened to coincide on old firmware.

Tables most relevant to the sync questions above (rootpages confirmed
against the real file):
- **`Track`** (rootpage 7) — core per-track metadata: `id`, `path`,
  `filename`, `bpm`, `length`, `year`, `bitrate`, `bpmAnalyzed`, plus many
  more (title/artist/album/genre/key/rating/dateAdded all have their own
  indexes). Confirmed rows for the test track: `id=147` →
  `beatInfo120-16bar.mp3`, `id=148` → `beatInfo120-16bar.wav`.
- **`PerformanceData`** (rootpage 25) — one row per track (`trackId` is the
  primary key), columns confirmed via `pragma_table_info`: `trackId`,
  `trackData`, `overviewWaveFormData`, `beatData`, `quickCues`, `loops`,
  `thirdPartySourceId`, `activeOnLoadLoops`. Its trigger,
  `trigger_PerformanceData_after_update_Track_timestamp`, fires on updates
  to `trackData, isAnalyzed, overviewWaveFormData, beatData, quickCues,
  loops, activeOnLoadLoops` — the table this whole investigation kept
  landing on. **Directly confirmed as the target of the periodic
  re-reads**: in the source-plays capture, `.83`'s narrow re-read (chunk
  18, byte range 1,179,648–1,245,183 = SQLite pages 289–304) overlaps
  almost entirely with `PerformanceData`'s actual leaf pages in the real
  file (queried via `dbstat`).
- **Correction to the earlier "3KB blob = `overviewWaveFormData`"
  guess:** it's not a BLOB column inside `m.db` at all. The compressed
  820-byte `PushChunkData` payload for operationId 147 is **byte-for-byte
  identical** to the real file `OverviewData/<uuid>/147.rgb` — a
  **separate file on disk**, one per track (named by `trackId`), already
  stored pre-compressed on disk in exactly the wire format
  (`[u32 uncompressedSize][zlib stream]`). Per the user: `overviewWaveFormData`
  is a **legacy column** — overview waveforms used to be stored inline in
  `m.db` on older firmware, then moved out to individual files in
  `OverviewData/` for performance reasons (an inline ~50MB `m.db` with
  every track's overview embedded vs. ~2.5MB without). So the column is
  presumably still declared in the schema but effectively dead weight now;
  the real overview data lives in `OverviewData/`, addressed and
  transferred as an ordinary file through the same
  `RequestStat`/`RequestFileSize`/`RequestChunkRange`/`PushChunkData`
  machinery as `m.db` itself. Worth checking whether `overviewWaveFormData`
  is still ever populated on fw5.0.3, or fully vestigial — low priority.
- Also present: `Playlist`/`PlaylistEntity`/`PreparelistEntity`/`Smartlist`
  (playlist and prepare-list structures), `AlbumArt`, `Information` (schema
  version + uuid), `Pack`/`ChangeLog` (looks like it's meant for tracking
  sync state between databases, though the `ChangeLog` view here is a
  stubbed-out `SELECT 0, 0 WHERE FALSE` — possibly overridden per-db, or
  just unused in this snapshot).

## Trigger correlation (StateMap cross-reference, fw5.0.3 capture)

Cross-referencing `stagelinq_statemap` traffic against the FileTransfer
timeline suggests transfers are **not** simply "fires when a StateMap value
changes":
- The capture's first big burst of `RequestStat`/`RequestFileSize`/
  `RequestChunkRange` activity (browsing `.../HONUSZ (USB 1)/Engine
  Library/...`) starts at ~7.4s into the capture, *before* any
  `TrackNetworkPath` StateMap update appears (that doesn't happen until
  ~29s, when Deck 1 loads `beatInfo120-16bar.mp3`). This looks like it's
  triggered by USB source availability itself (device mount), not by a
  specific track load.
- The `PushChunkData`-heavy burst (the one full of `PushChunkData`/`PushComplete`/`Ping`
  activity analyzed above) happens at ~73.9s — squarely in the middle of an
  unbroken ~27-second gap in StateMap traffic (deck started playing at
  43.8s, no further StateMap updates until PlayState flips to stopped at
  75.8s). No StateMap event coincides with it. This supports the existing
  "lazy SQLite page-cache" theory over a "state-triggered fetch" theory:
  whatever's requesting these chunks is doing it based on internal query
  activity during playback, not a UI-visible state change.

## Open questions

- ~~**`FileStat`'s leading `u32 = 30549`**~~ — **RESOLVED.** `30549 ==
  0x7755`, the 2-byte "permission" field at bytes 4-5 of the corrected
  `FileStat` layout, misread as a 4-byte value starting one byte early. See
  the rewritten `FileStat` breakdown above.
- ~~**`EndOfListing` (0x2)'s semantics**~~ — **SUBSTANTIALLY RESOLVED.**
  Required acknowledgment after a `Listing` response (omitting it
  makes a real player retry the listing request forever); flag byte is
  success (`1`)/not-found (`0`). See the full writeup above. What's still
  open: the exact name, and whether the trailing `u64` really is a
  `127.255.255.255`-style sentinel or something else.
- ~~**`EndOfListing`/`Listing` before/after ordering**~~ — **RESOLVED, and
  it matters for implementation.** Not just an inconsistency in old
  evidence — confirmed directly (`fltx-listrequest.pcapng`) that a real
  `EndOfListing` can arrive *before* the `Listing` data it terminates, for
  an ordinary single-level browse, not just some multi-message edge case.
  A correct client can't treat `EndOfListing`'s arrival as "safe to
  resolve now" — see the full writeup above and
  `FileTransferConnection.handleListingFrame`'s doc comment for the fix.
- **`PushComplete` (0x7d8) — general "pause this operationId" vs.
  "end of push batch."** This doc's own fw5.0.3 evidence only shows it
  immediately after a `PushChunkData` run; an older-firmware capture from
  a different implementation (external thread) shows it sent with no
  `PushChunkData` involved at all, on an operationId later resumed with a
  plain `RequestChunkRange`. See the full writeup above — current best
  guess is that "ends a push batch" is one specific case of a broader
  pause/yield signal.
- **`Ping` (0x7da) / `PingAck` (0xa) directionality** — this doc's own
  evidence is a clean 1:1 pair; an external-thread snippet shows what looks
  like a `PingAck` with no preceding `Ping` visible, immediately followed
  by `0x7d8`. Possibly just a trimmed snippet, not a real difference — see
  writeup above.
- **The type-8 (`Unknown0x8`) exchange at connect** — now byte-confirmed in
  the fw5.0.3 capture too: dialer sends `[u32 len=2]["2" UTF-16BE]`,
  acceptor replies `[u32 len=2]["1" UTF-16BE]`. Shape is solid across all
  three captures; still no theory for *why* — version negotiation is a
  guess, not confirmed.
- **Chunk request ordering** — in all three captures, requested chunk
  indices are wildly non-sequential. The fw5.0.3 capture's StateMap
  cross-reference (see above) supports the existing "lazy SQLite page
  cache" theory: the big chunk-fetching burst happens mid-playback with no
  corresponding UI/state event, consistent with internal query-driven page
  faults rather than a bulk downloader or diff-sync. Still not proven, but
  now has independent supporting evidence beyond just the access pattern.
- **`PushChunkData` (0x7d7) / `PushComplete` (0x7d8)** — purpose confirmed
  (consumer → source-owner writes only, never the reverse — see the fully
  resolved writeup above, cross-checked against real device files),
  including a confirmed compressed small-file push (byte-identical to a
  real `OverviewData/*.rgb` file) and a confirmed retry-loop pattern (~43
  identical resends over ~21s before `TransferComplete`). Still open: what
  decides *which* pages get pushed and when on the consumer's side, what
  `PushComplete` actually does on the receiving end, and what condition
  actually ends the retry loop.
- ~~**`DataUpdate` (0x6)'s body structure**~~ — **RESOLVED.** `[u64
  count][count × (u64 startChunk, u64 endChunk)][u64 currentFileSize]`,
  confirmed against 39/39 real frames in one capture, with the trailing
  size independently verified against real on-disk file sizes (`m.db`,
  `hm.db`). See full writeup above.
- ~~**`PageLock` (0x7d9)'s purpose, and whether `DataUpdate` is an
  actionable trigger**~~ — **RESOLVED, together.** `value = 1` sent by the
  receiver means "unlocked, ready for updates"; `0` means "locked."
  `DataUpdate`'s arrival isn't itself the fetch trigger — the receiver's
  own `PageLock(1)` is, confirmed twice in `fltx-player-player-op24.pcapng`
  by single-digit-millisecond correlation between sending `PageLock(1)`
  and requesting exactly the most recently announced ranges. This also
  resolves the earlier "multi-second unexplained gap" concern in the
  "Live-tested confirmation" section — the gap was just however long the
  receiver stayed locked. See the full `PageLock` writeup above;
  `examples/filetransfer-watch.ts` implements the confirmed flow.
- **`TimeCode` (0x0)** — ⚠️ per the user, likely bogus. Name carried over
  from the old library reference with **zero wire evidence** across all
  four captures, and unlike `DeviceShutdown` (which was in the same
  "unverified" boat and then got confirmed), nothing here has ever hinted
  at it. Plausibly a copy/paste leftover from documenting a different
  service (there's a real `TimeSync`/clock-sync concept elsewhere in this
  protocol, which is a likely source of confusion), or simply an unused
  slot left over from wherever this enum was originally reverse engineered.
  Not worth treating as a real message type until something actually shows
  up on the wire — safe to leave as a reserved/unused value `0x0` rather
  than a named, semantically-loaded type when this gets implemented.
- **`FileStat`'s "doesn't exist" shape vs. an actual directory** — the
  eject capture confirms the `0xff`-sentinel shape means "not found" for a
  vanished device, but doesn't distinguish that from "is a directory." Would
  need a capture querying a known directory path while the source is still
  present to tell them apart.

## Suggested next steps

- ~~Finish retrieving icedream/go-stagelinq#8~~ — **DONE**, full thread now
  read (user-provided PDF filled the gap a plain fetch of the page
  couldn't reach). Everything usable has been folded in above: the
  `FileStat` 8-byte size correction, the `30549` resolution, the
  `EndOfListing` purpose/flag semantics, `Listing`'s `EndBytes`
  flags, the generic path-traversal mechanism and its operationId-caching
  gotcha, the `DeviceShutdown`/`0x9` per-handle refinement, and the
  `0x7d8`/`PageLock`/`Ping` open questions.
- **Highest priority for implementation:** pin down what ends the
  `PushChunkData` retry loop (~43 identical resends observed) — is there a
  real ack we're not decoding yet, a timeout, or does it just give up after
  some fixed attempt count? This is now the main open piece for a correct
  "write back to the owner" implementation, now that the read-side
  (owner → consumer, pull-only) is fully resolved.
- Now that owner-side changes are confirmed pull-only, worth checking
  whether `.83` re-reads chunk 0 on a fixed timer, or only in response to
  something else observable (`Ping`/`DataUpdate` activity, or a StateMap
  event) — the source-plays capture's re-read timestamps (~58s, ~91s apart)
  don't obviously line up with a clean fixed interval.
- A capture with real `RequestList`/`Listing` browsing *and* a
  full sequential-ish transfer together, to see whether `EndOfListing`'s
  behavior differs between the two contexts.
- A capture with real `RequestList`/`Listing` browsing *and* a
  full sequential-ish transfer together, to see whether `EndOfListing`'s
  behavior differs between the two contexts.
- Confirming whether `FileStat`'s three timestamp fields are always in
  created/modified/accessed order, or whether that's just what this one
  sample happened to look like — and confirming whether a known directory
  path (source still present) gets the same `0xff`-sentinel "not found"
  shape or a distinct one.
- A pcap spanning a firmware version between the "old" captures and 5.0.3,
  if one exists, to see whether chunk size changed gradually or as a single
  jump, and whether `PushChunkData`/`Ping` exist in intermediate firmware.
- Once a few more of the above are nailed down, this doc's confirmed
  sections should move into `docs/PROTOCOL.md` and implementation
  (`src/services/filetransfer/`) can start, following the same pattern as
  every other service (`codec.ts` / `connection.ts` / `index.ts` + tests +
  `examples/filetransfer.ts`). Given the fw5.0.3 findings, implementation
  should probably branch on/detect firmware behavior (chunk size at least)
  rather than assuming one fixed wire shape.
