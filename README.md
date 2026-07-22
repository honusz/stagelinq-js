 # node-stagelinq

A from-scratch Node.js / TypeScript implementation of Denon/inMusic's StageLinq
protocol, used by Prime-series DJ hardware (SC5000/SC6000, Prime 2/4/Go,
X1800/X1850) to share live performance data with lighting, streaming, and
production software.

This is an independent rewrite — not a fork of, and not aiming for
compatibility with, any existing StageLinq library. The goals driving the
design:

- **Symmetric peers.** A StageLinq device isn't a client that dials into
  services — it's a peer that can initiate or accept connections for any
  service. This library models that directly instead of assuming "we always
  dial out."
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

## Status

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
