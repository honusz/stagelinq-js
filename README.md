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
  (e.g. "what track is currently playing") — that belongs in the consuming
  application, not the protocol layer.
- **Self-contained services.** Each service (StateMap, BeatInfo, FileTransfer,
  TimeSync, Broadcast) lives in its own folder under `src/services/` and only
  depends on `src/core`, never on another service. This is enforced by lint
  rule, not just convention (see `eslint.config.js`).

## Status

Early scaffolding. Nothing here is functional yet.

## Project layout

```
src/
  core/            shared wire codec, discovery, connection/role negotiation
  services/
    statemap/      deck/mixer parameter subscribe + serve
    beatinfo/      real-time beat/bpm stream
    filetransfer/  Engine library database + track file access
    timesync/      clock synchronization
    broadcast/     broadcast messages
  index.ts         public entry point
test/
  core/
  services/
```

## Protocol notes

Wire-format facts that are shared across more than one service (the
DeviceId dial convention, the self-announcement frame shape Directory and
every other service's connect handshake reuse, TimeAlive semantics) are
collected in [`docs/PROTOCOL.md`](docs/PROTOCOL.md) rather than repeated
independently in each service's code.

## Development

```
pnpm install
pnpm build
pnpm test
pnpm lint
```
