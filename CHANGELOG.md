# Changelog

All notable changes to this project are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this
project doesn't yet follow strict semver guarantees (see the alpha note
below), so version bumps are more descriptive than contractual for now.

## [Unreleased]

### Added

- `Peer` gains `PeerOptions.ignoredSoftware`, a set of `softwareName` values
  (e.g. `'OfflineAnalyzer'`) to refuse to engage with symmetrically — never
  dialed, regardless of `shouldDialPeer`, and any Directory connection an
  ignored peer opens to us is closed once identified. Fires a new
  `peerIgnored` event (`reason: 'dial' | 'accept'`) either way. Replaces the
  hardcoded, example-only `KNOWN_NON_DIRECTORY_SOFTWARE` list that used to
  live in `examples/shared.ts` and only ever gated dialing out.
- `examples/config.ts`'s new `loadIgnoredSoftware()` parses
  `STAGELINQ_IGNORE_PEER_SOFTWARE` (comma-separated) into the set every
  example now passes as `ignoredSoftware`; `examples/shared.ts`'s
  `logIgnoredSoftware()` prints a one-line startup reminder of it.
  `examples/directory.ts` additionally logs each live `peerIgnored` event,
  since demonstrating Directory mechanics is that script's purpose.

### Known gaps

- The accept-side half of `ignoredSoftware` can only check a peer once we
  already know it via Discovery — one that dials in before we've seen its
  Discovery announcement is let through unchecked rather than held back.
  Properly closing this means not replying to an accepted Directory
  connection at all until the peer is Discovery-known, which is a real
  change to `DirectoryConnection`'s protocol behavior, not just `Peer`
  orchestration — tracked separately.

## [0.2.0] - 2026-07-24

### Added

- `DeviceId.random()` now accepts an optional `tier: 'high' | 'mid' | 'low'`
  to pin the leading bytes of a generated id for dial-order guarantees,
  mirroring how real singleton devices (TimeCode, SoundSwitch,
  ResolumeArena) pin their own ids. Defaults to `'mid'` (today's plain
  random behavior).
- `DeviceId#hasV4Shape()`, a purely informational check for whether an id
  matches the RFC 4122 v4 shape most real devices use. Never used to gate
  parsing or connection acceptance — see `docs/DEVICEID_FINDINGS.md`.
- `docs/DEVICEID_FINDINGS.md`, the byte-level analysis (known real device
  ids plus packet capture) behind the above.
- `examples/config.ts`'s `loadConfig()` now accepts a `deviceIdTier` option,
  letting example scripts request a `'high'`/`'low'`/`'mid'` id when
  generating a fresh one. Every example's `main()` now documents both this
  and how to set `STAGELINQ_DEVICE_ID` directly to use a specific id.
- `FrameConnection.connect()`/`DirectoryConnection.connect()` accept an
  optional connect-phase timeout, exposed on `Peer` as `dialTimeoutMs`
  (default 5000ms). Bounds only the TCP connect race itself — never a
  general idle-connection timeout. Without it, a dial against a dead port
  (e.g. left over from before a peer rejoined with a new one) has to wait
  out the OS's own TCP connect timeout, confirmed against real hardware
  taking upwards of a minute. See `docs/PROTOCOL.md`.

### Changed

- `DeviceId.random()` now shapes its output as a proper v4 UUID (version
  nibble + variant bits) by default, matching every confirmed real device
  but one.

### Fixed

- Flaky `DirectoryConnection`/`DirectoryServer` tests that raced on
  `service` events.
- The publish workflow no longer fails if a GitHub Release is (re)created
  for a version already published to npm.
- `Peer` no longer dials a late-joining peer the instant it's discovered —
  `warmupMs` now applies individually to every discovered peer, not just
  the batch seen during `start()`'s original startup window. Confirmed
  against real hardware this helps but isn't sufficient by itself (see
  `docs/PROTOCOL.md`): a peer's Directory service can take a variable,
  not-reliably-bounded amount of time to settle in after joining the
  network.
- `Peer.directoryConnections` no longer retains a stale entry after a
  connection fails, drops, or its peer announces it's leaving — previously
  nothing ever removed a `DirectoryConnection` from that list once added.
- `examples/shared.ts`'s `onServiceAvailableOnce` now dedupes per
  `DirectoryConnection` instead of per peer device id. A peer that silently
  drops and reconnects without ever sending `DISCOVERER_EXIT_` never fired
  `peerLeft`, so the old guard — cleared only by `peerLeft` — swallowed its
  fresh service announcement forever. Confirmed against real hardware
  (statemap-late_rejoining_peer-not_working.pcapng).
- A dropped or failed dial is now treated exactly like the peer leaving
  (unregistered, forgotten, `peerLeft` emitted) instead of retried directly
  by `Peer` itself — reconnection is just the ordinary new-peer pipeline,
  driven by whatever the peer's own next Discovery announcement says,
  which is inherently always current. Confirmed against real hardware
  across several captures that a dedicated retry mechanism trying to keep
  its own view of a peer's address/port in sync with Discovery's was
  fundamentally racing itself, in one case leaving a single stale-info
  retry hanging for over a minute
  (statemap-late_rejoining_peer-working_-still_slow.pcapng). See
  `docs/PROTOCOL.md`.
- `examples/filetransfer-shared.ts`'s `FileTransferPicker` no longer drops
  an already-connected candidate from its list on account of an unrelated
  Directory dial dropping. Since `peerLeft` now fires on any dropped/failed
  dial (see the entry above), the picker's old "clear this peer's
  candidate on `peerLeft`" handler could remove a peer whose FileTransfer
  connection was still perfectly healthy. A `'connected'` candidate now
  only disappears when its own connection actually closes or errors.

## [0.1.0] - 2026-07-22

Initial alpha release.

### Added

- Discovery and Directory, the shared foundation every other service
  negotiates through.
- Symmetric-peer service implementations, each confirmed against real
  hardware (Denon SC6000 players and their OfflineAnalyzer companion
  processes): StateMap, BeatInfo, TimeSync, Syncing, Broadcast, and
  FileTransfer (browsing, stat'ing, and reading a peer's Engine Library;
  push/write-back is implemented but not yet confirmed working).
- A lean `src/core` with no application-level state and no filesystem
  access — device identity loading/persistence is left to the application
  (see `examples/config.ts`).
- Live-testing example scripts for every service under `examples/`.
- `docs/PROTOCOL.md` and `docs/FILETRANSFER_FINDINGS.md`, documenting what's
  confirmed on the wire versus still an open question.

### Known gaps

- TimeSync epoch semantics aren't fully confirmed for real player hardware
  acting as the ponger.
- Syncing's `type=7` message is unidentified.
- FileTransfer's push/write-back flow (`PushChunkData`/`PushComplete`) has
  no confirmed "the write succeeded" signal yet.

This is an alpha: the public API may still change between minor versions
without a major version bump until the library reaches 1.0.
