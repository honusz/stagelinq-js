# Changelog

All notable changes to this project are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this
project doesn't yet follow strict semver guarantees (see the alpha note
below), so version bumps are more descriptive than contractual for now.

## [Unreleased]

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
- `Peer` now redials a peer's Directory connection (doubling backoff,
  `retryBaseDelayMs`/`retryMaxDelayMs`) if it fails or drops, for as long
  as that peer is still known via Discovery, instead of giving up after
  one attempt. See `docs/PROTOCOL.md`.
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
  against real hardware this helps but isn't sufficient by itself (see the
  retry entry above and `docs/PROTOCOL.md`): a peer's Directory service can
  take a variable, not-reliably-bounded amount of time to settle in after
  joining the network.
- `Peer.directoryConnections` no longer retains a stale entry after a
  connection fails, drops, or its peer announces it's leaving — previously
  nothing ever removed a `DirectoryConnection` from that list once added.
- `examples/shared.ts`'s `onServiceAvailableOnce` now dedupes per
  `DirectoryConnection` instead of per peer device id. A peer that silently
  drops and reconnects (picked up by `Peer`'s dial retry) without ever
  sending `DISCOVERER_EXIT_` never fired `peerLeft`, so the old guard —
  cleared only by `peerLeft` — swallowed its fresh service announcement
  forever. Confirmed against real hardware
  (statemap-late_rejoining_peer-not_working.pcapng).
- `Peer`'s redial of a dropped/failed Directory connection no longer keeps
  hammering a stale port after a peer rejoins with a new one. Previously
  `scheduleRedial` closed over a `knownPeers` snapshot taken when the retry
  was scheduled rather than when it fired, and a re-announcement of an
  already-known peer didn't interrupt a pending retry — together these
  could stretch recovery out to a minute or more even though Discovery
  already had the peer's fresh port the whole time. Confirmed against real
  hardware (statemap-late_rejoining_peer-working_eventually.pcapng); see
  `docs/PROTOCOL.md`.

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
