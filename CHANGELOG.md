# Changelog

All notable changes to this project are documented here. Format loosely
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this
project doesn't yet follow strict semver guarantees (see the alpha note
below), so version bumps are more descriptive than contractual for now.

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
