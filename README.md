 # node-stagelinq

A zero-dependency Node.js / TypeScript implementation of Denon/inMusic's StageLinq
protocol, used by Prime-series DJ hardware (SC5000/SC6000, Prime 2/4/Go,
X1800/X1850) to share live performance data with lighting, streaming, and
production software.

This is a from-scrach implementaion, not a fork or translation of any existing library. Design imformed by the best current understanding of the StageLinq Protocol. Regardless, this project leans heavily on the hard work of many in the community:
- **icedream** ([@icedream](https://github.com/icedream)) - The OG! Did the first, ground-breaking reverse-engineering work on Stagelinq. Maintainer of the [go-stagelinq](https://github.com/icedream/go-stagelinq/) library
- **MarByteBeep** ([@MarByteBeep](https://github.com/MarByteBeep)) - Author of the original TypeScript implementation.
- **Chris Le / Triode** ([@chrisle](https://github.com/chrisle)) - Maintainer of the [StageLinq](https://github.com/chrisle/StageLinq) TypeScript library and creator of the [Now Playing](https://www.nowplayingapp.com/) app
- **Matt Hite** ([@mhite](https://github.com/mhite)) - [go-stagelinq](https://github.com/icedream/go-stagelinq/) contributor and collaborator in the reverse-engineering of many services
- **Domas Zelionis** ([@dzelionis](https://github.com/dzelionis)) - Collaborator in the reverse-engineering of the BeatInfo service, and author of it's [Python implementation](https://github.com/dzelionis/denon-stageLinQ-BeatInfo)
- **DJ LiQuiD iCe** ([@djliquidice](https://www.twitch.tv/djliquidice)) - Active Denon DJ forum member, [Radio host](https://www.youtube.com/@dj.liquidice), whose work and knowledge of the database format have been an invaluable resource

## Design Goals
- **Protocol correctness.** Strive to replicate the behaviour of devices and 
  software which use the official StageLinq SDK - On-spec, if we had access to 
  official the spec, that is... 😉
- **Lean core.** The core only handles discovery, the shared wire format, and
  connection/service negotiation. It does not track application-level state
  (e.g. "what track is currently playing"), and it doesn't touch the
  filesystem either (loading/persisting a device identity is an application
  policy choice — see `examples/config.ts`) — none of that belongs in the
  protocol layer.
- **Self-contained services.** Each service (StateMap, BeatInfo, TimeSync,
  Syncing, Broadcast, FileTransfer) lives in its own folder under
  `src/services/` and only depends on `src/core`, never on another service.
  This is enforced by lint rule, not just convention (see `eslint.config.js`).
- **Symmetric peers.** A StageLinq network-participant isn't a client that dials 
  into services, or a server that waits for clients - it's a peer that can initiate 
  or accept connections; behaviour which is dictated by the numerical relationship 
  between their deviceIds.

## Novel Functionality - Limitless Usabilty
What cool, new functionality can you accomplish with this library? Here's a short list
of what we've managed to demonstrate so far:
- **Browse remote filesystems.** (examples/filetransfer-browse.ts) - Inspired by [@mhite](https://github.com/mhite)'s demonstration, you can traverse a remote source's files and directories via the command line.
- **Keep downloaded files synced with remote.** (examples/filetransfer-watch.ts) - When a remote player makes changes to a database you've downloaded, it sends a 0x6 DataUpdate message indicating which chunks of the file have changed. This example downloads these chunks, and patches them into the local copy of the file.
- **Serve your own StateMap states** (*pending*) - If a devices attempts to subscribe to a state from you, you can serve em up.

Have something else in mind? You aren't limited by what we've thought of. The application has freedom to handle responses and craft it's own replies.

## Status: [pre-release]
While protocol-level behaviour is reasonably stable, the final application interface 
may (read: will) be changing and evolving as development procedes. We will strive to
keep examples updated to reflect any major breaking changes, but it is advised not to 
rely too heavily on this until we reach version 1.0.

Discovery, Directory, and every listed service are implemented and have been
confirmed working against real hardware (Denon SC6000 players and their
OfflineAnalyzer companion processes) — see `examples/` for the live-testing
scripts this was verified with, and `docs/PROTOCOL.md` /
`docs/FILETRANSFER_FINDINGS.md` for exactly what's confirmed on the wire
versus still an open question. Some corners of the protocol are
deliberately left unconfirmed rather than guessed at — e.g. FileTransfer's
push/write-back flow has no confirmed "the write succeeded" signal yet —
those gaps are called out explicitly in the docs.

## Project layout

```
src/
  core/            shared wire codec, discovery, connection/role negotiation
  services/
    directory/     per-peer service registry + discovery handshake — every
                    other service's availability is announced through this
    statemap/      deck/mixer parameter subscribe + serve
    beatinfo/      real-time beat/bpm stream
    timesync/      clock/epoch ping-pong between peers
    syncing/       master-deck beat/tempo broadcast + handoff
    broadcast/     arbitrary key/value database-change push, no request/reply
    filetransfer/  Engine Library database + track file browsing, reads,
                    and live update watching
  peer.ts          optional orchestration layer over Discovery + Directory +
                    however many service servers an application registers
  index.ts         public entry point
examples/          manual, live-testing scripts run against real hardware
docs/
  PROTOCOL.md               confirmed, cross-service protocol facts
  FILETRANSFER_FINDINGS.md  detailed FileTransfer evidence trail, capture by capture
  COMPLETED_TASKS.md        archive of completed backlog items
test/
  core/
  services/
  examples/
  peer.test.ts
```

## Examples

Every service has a manual test script under `examples/`, meant to run
against real hardware on the same network — not automated tests (see
`test/` for those). Each one loads (and, the first time, persists) a
stable device identity via `.env`, using `examples/config.ts` — see that
file's doc comment for why that's example-level policy rather than
something `Peer` decides on your behalf.

```
pnpm example:discover                # Discovery only — see what's on the network
pnpm example:directory               # Discovery + Directory service negotiation
pnpm example:statemap                # Subscribe to a handful of deck/mixer states
pnpm example:beatinfo                # Stream a peer's real-time beat clock
pnpm example:timesync                # Exchange clock/epoch pings
pnpm example:syncing                 # Watch master-deck beat/tempo + handoff traffic
pnpm example:broadcast               # Watch arbitrary database-change broadcasts
pnpm example:filetransfer-browse     # Interactively browse a peer's Engine Library
pnpm example:filetransfer-download   # Download a specific file by path
pnpm example:filetransfer-watch      # Download a file once, then mirror live updates to it
```

Some real hardware (e.g. a companion OfflineAnalyzer process) is configured
with a `DeviceId` that makes this software always the side being dialed,
never the one dialing out — the three `filetransfer-*` scripts handle this
with an interactive picker over every peer seen either way; see
`docs/PROTOCOL.md` for the underlying `DeviceId` dial convention.

## Protocol notes

Wire-format facts that are shared across more than one service (the
DeviceId dial convention, the self-announcement frame shape Directory and
every other service's connect handshake reuse, TimeAlive semantics) are
collected in [`docs/PROTOCOL.md`](docs/PROTOCOL.md) rather than repeated
independently in each service's code. FileTransfer additionally has
[`docs/FILETRANSFER_FINDINGS.md`](docs/FILETRANSFER_FINDINGS.md), the
detailed, capture-by-capture evidence trail behind everything
`PROTOCOL.md` states as confirmed for that service.

## Development

```
pnpm install
pnpm build       # compiles src/ to dist/
pnpm typecheck   # type-checks src/ and examples/, no emit
pnpm test        # runs the automated test suite (vitest)
pnpm lint        # eslint, including the core/service dependency boundary rule
```
