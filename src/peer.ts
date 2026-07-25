import { DeviceId } from './core/device-id.js';
import { Discovery, type DiscoveryOptions, type DiscoveryPeer } from './core/discovery.js';
import { ServiceRegistry } from './core/service-registry.js';
import { TypedEventEmitter, type EventMap } from './core/typed-emitter.js';
import { DirectoryConnection, DirectoryServer } from './services/directory/index.js';

/**
 * Identity and discovery metadata this peer presents to the network.
 *
 * Deliberately just a plain data shape with no loading/persistence logic
 * attached — `Peer` requires one of these to be handed in (see
 * `PeerOptions.config`) rather than deciding on an application's behalf
 * how to obtain or persist one. This project's own example scripts load
 * theirs from `.env`/`process.env` (see `examples/config.ts`), but that's
 * an application-level policy choice, not something this library should
 * own: a real application might load this from a database, a different
 * file format, a hardcoded per-deployment value, or generate a fresh one
 * every run.
 */
export interface StageLinqConfig {
  /** This device's persistent identity. Whoever supplies this is responsible for keeping it stable across runs, if that matters to them — see this interface's own doc comment above. */
  deviceId: DeviceId;
  deviceName: string;
  softwareName: string;
  softwareVersion: string;
}

/**
 * The minimal shape `Peer` needs from a service's server (`StateMapServer`,
 * `BeatInfoServer`, ...) to sequence its startup/shutdown alongside
 * everything else — structural, not a shared base class (this project
 * deliberately has none for per-service Connection/Server classes), so any
 * server matching this shape works without needing to know about `Peer`.
 */
export interface PeerServiceServer {
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/**
 * Default dial policy: the protocol's own DeviceId convention, skipping
 * peers that haven't advertised a real port yet. Exported so an
 * application's own `shouldDialPeer` override can compose with it (e.g.
 * "the convention, but also skip peers I recognize as never running
 * Directory") instead of reimplementing it.
 */
export function defaultShouldDialPeer(peer: DiscoveryPeer, ourDeviceId: DeviceId): boolean {
  return peer.servicePort !== 0 && ourDeviceId.initiatesConnectionTo(peer.deviceId);
}

export interface PeerOptions {
  /**
   * Required — `Peer` doesn't load or persist this on your behalf (see
   * `StageLinqConfig`'s doc comment for why). These example scripts use
   * `loadConfig()` from `examples/config.ts`; a real application is free
   * to build a `StageLinqConfig` however suits it.
   */
  config: StageLinqConfig;
  /** Defaults to a fresh `ServiceRegistry`. Pass an existing one if something outside `Peer` also needs to read/write it. */
  registry?: ServiceRegistry;
  /**
   * How long to wait after discovering a peer before dialing it (per
   * `shouldDialPeer`), so it's had a chance to hear our own announcement
   * first — confirmed against real hardware that a peer which hasn't yet
   * seen us via Discovery resets a Directory dial rather than replying to
   * it (see `docs/PROTOCOL.md`). Applies to every peer, not just ones seen
   * right at startup: a peer that joins the network long after `start()`
   * has returned gets the exact same grace period as one seen in the
   * first batch. Default 2000ms.
   */
  warmupMs?: number;
  /**
   * How long a single dial attempt's TCP connect is allowed to take before
   * it's treated as a failure — see `FrameConnection.connect`'s doc
   * comment. Without this, dialing a port nothing is listening on anymore
   * (e.g. a peer that dropped and rejoined with a new one) has to wait out
   * the OS's own TCP connect timeout, confirmed against real hardware
   * taking upwards of a minute (see `docs/PROTOCOL.md`) — far longer than
   * any real handshake ever takes on a LAN. Default 5000ms.
   */
  dialTimeoutMs?: number;
  /**
   * Decides whether we dial a given peer's Directory port at all. Defaults
   * to the protocol's own DeviceId convention
   * (`DeviceId.initiatesConnectionTo`), skipping peers with no advertised
   * port. Override this for an application that wants different control —
   * e.g. a `0x0000`-style peer that only dials specific peers it recognizes,
   * or a peer that dials out to everyone regardless of the convention.
   * Peers we don't dial are still reachable the normal way: whatever
   * `Server`s are registered via `addServer`/`directoryServer` still accept
   * their inbound connections exactly as before. Note `ignoredSoftware`
   * (below) is checked first and takes priority — an ignored peer's
   * `softwareName` means this is never even called for it.
   */
  shouldDialPeer?: (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean;
  /**
   * Software names (`DiscoveryPeer.softwareName`, e.g. `'OfflineAnalyzer'`)
   * to refuse to engage with at all, symmetrically — unlike `shouldDialPeer`
   * (which only ever gates *dialing out*, and is purely about dial-order
   * routing, not trust), a peer on this list is skipped on both sides:
   * never dialed (regardless of what `shouldDialPeer` would otherwise say),
   * and any Directory connection it opens to us instead gets closed once
   * we've identified it as one of these. Fires `peerIgnored` either way.
   * Defaults to an empty set (nothing ignored).
   *
   * The accept-side check can only run once we already know the peer via
   * Discovery (`getKnownPeer`) — a peer that dials in before we've ever
   * seen its Discovery announcement is let through unchecked rather than
   * held back, a small acknowledged race (see the backlog: not replying to
   * an accepted connection until the peer is Discovery-known would close
   * this properly).
   */
  ignoredSoftware?: ReadonlySet<string>;
  /**
   * Passed through to the internal `Discovery` instance, minus the fields
   * `Peer` fills in itself (`deviceId`/`deviceName`/`softwareName`/
   * `softwareVersion`/`servicePort`). Mainly useful in tests that need
   * loopback-only ports/addresses instead of the real network defaults.
   */
  discoveryOptions?: Partial<Pick<DiscoveryOptions, 'port' | 'destinationPort' | 'broadcastAddress' | 'announceIntervalMs'>>;
}

interface PeerEvents extends EventMap {
  /**
   * A newly-discovered (deduped) peer, and whether `shouldDialPeer` says
   * we're responsible for dialing it. Fires again for a peer we'd already
   * found, once it's rediscovered after a `peerLeft` — see that event's
   * doc comment for what counts as "leaving."
   */
  peerFound: [{ peer: DiscoveryPeer; willDial: boolean }];
  /**
   * A previously-found peer is gone, as far as we can currently tell — its
   * entries are already removed from `registry` by the time this fires.
   * Fires both for a genuine Discovery exit (`DISCOVERER_EXIT_`) and for a
   * dialed connection that simply failed or dropped: `Peer` doesn't try to
   * tell those apart or retry the latter itself (see `docs/PROTOCOL.md`) —
   * either way, we don't currently know this peer's services, and the only
   * way back is a fresh Discovery sighting, which arrives as an ordinary
   * `peerFound` (subject to the usual `warmupMs`/`shouldDialPeer`) once the
   * peer next announces itself, whether or not it ever actually left.
   */
  peerLeft: [DiscoveryPeer];
  /**
   * We've dialed a peer's Directory (per `shouldDialPeer`) and the TCP
   * connection is up — not a guarantee the peer will actually reply (see
   * `dialError`). Can fire more than once for the same peer, once per
   * `peerFound`/`peerLeft` cycle.
   */
  directoryConnected: [{ peer: DiscoveryPeer; directory: DirectoryConnection }];
  /** A peer we dialed announced one of its services. Fires once per service, whenever it arrives — no polling or fixed-name waiting required. */
  serviceAvailable: [{ peer: DiscoveryPeer; serviceName: string; port: number; directory: DirectoryConnection }];
  /**
   * Dialing a specific peer's Directory failed, or an established
   * connection to it dropped (connection refused, reset, timed out, ...)
   * — attributed to that peer, distinct from `error` below. Always
   * immediately followed by a `peerLeft` for the same peer (see its doc
   * comment) — `Peer` doesn't retry this itself.
   */
  dialError: [{ peer: DiscoveryPeer; error: Error }];
  /**
   * We refused to engage with a peer on account of `PeerOptions.ignoredSoftware`
   * matching its `softwareName` — `'dial'` means we skipped dialing it
   * (still followed by a `peerFound` with `willDial: false`, same as any
   * other reason we didn't dial); `'accept'` means it opened a Directory
   * connection to us and we closed it once identified. See
   * `ignoredSoftware`'s doc comment for the accept-side race this can't
   * currently close.
   */
  peerIgnored: [{ peer: DiscoveryPeer; reason: 'dial' | 'accept' }];
  /** Infrastructure-level errors not attributable to a specific peer (Discovery's socket, a registered server, ...). */
  error: [Error];
}

/**
 * Optional orchestration layer over Discovery + Directory + however many
 * service servers an application registers — the shared boilerplate every
 * `examples/*.ts` script was hand-rolling independently (and had already
 * started drifting between copies of). Nothing here is required: every
 * primitive it wraps (`Discovery`, `DirectoryServer`, `DirectoryConnection`,
 * each service's own `Connection`/`Server`) remains fully usable directly,
 * and `registry`/`directoryServer` stay public here too, for an application
 * that wants to bypass `Peer` for one specific thing while still using it
 * for everything else.
 *
 * What `Peer` owns: creating a registry (unless supplied),
 * sequencing `listen()` across every registered server before Discovery
 * ever advertises us (getting this order wrong means a peer that dials us
 * the instant it hears our announcement could see an empty service list),
 * the discovered-peer warmup/dedup/exit bookkeeping, the dial-vs-accept
 * decision per peer (`shouldDialPeer`), the `ignoredSoftware` list applied
 * symmetrically on both the dial and accept sides, and keeping each dialed
 * peer's Directory connection open for its `serviceAvailable` events to keep
 * arriving. Deliberately does NOT own retrying a connection that failed or
 * dropped: that's treated exactly like the peer leaving (see `peerLeft`'s
 * doc comment and `docs/PROTOCOL.md`) rather than a separate mechanism —
 * reconnection is just the ordinary new-peer pipeline, driven entirely by
 * whatever Discovery announces next. Also NOT owned: the actual protocol
 * interaction with a peer's service once you have its address/port (that's
 * `StateMapConnection.connect()`, `BeatInfoConnection.connect()`, ... —
 * genuinely service-specific, not something to genericize), and process
 * lifecycle (SIGINT/SIGTERM are the application's call, not `Peer`'s).
 */
export class Peer extends TypedEventEmitter<PeerEvents> {
  readonly config: StageLinqConfig;
  readonly registry: ServiceRegistry;
  readonly directoryServer: DirectoryServer;

  private readonly warmupMs: number;
  private readonly dialTimeoutMs: number;
  private readonly shouldDialPeer: (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean;
  private readonly ignoredSoftware: ReadonlySet<string>;
  private readonly discoveryOptions: PeerOptions['discoveryOptions'];
  private readonly extraServers: PeerServiceServer[] = [];
  private readonly directoryConnectionsList = new Map<string, DirectoryConnection>();
  private readonly seen = new Set<string>();
  private readonly knownPeers = new Map<string, DiscoveryPeer>();
  private readonly warmupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private started = false;
  private stopped = false;
  private _discovery: Discovery | undefined;

  constructor(options: PeerOptions) {
    super();
    this.config = options.config;
    this.registry = options.registry ?? new ServiceRegistry();
    this.warmupMs = options.warmupMs ?? 2000;
    this.dialTimeoutMs = options.dialTimeoutMs ?? 5000;
    this.shouldDialPeer = options.shouldDialPeer ?? defaultShouldDialPeer;
    this.ignoredSoftware = options.ignoredSoftware ?? new Set();
    this.discoveryOptions = options.discoveryOptions;
    this.directoryServer = new DirectoryServer(this.config.deviceId, this.registry);
  }

  /** Every Directory connection we've dialed out and kept open. Mainly for inspection/debugging — `stop()` already closes these. */
  get directoryConnections(): readonly DirectoryConnection[] {
    return Array.from(this.directoryConnectionsList.values());
  }

  /**
   * Looks up whatever Discovery has told us about `deviceId`, if anything
   * — useful on an *accepted* connection, where (unlike a peer this
   * `Peer` dialed itself, which came with a `DiscoveryPeer` already
   * attached) there's nothing linking the connection back to a name or
   * software version until something on it reveals whose deviceId it is
   * (Directory's `service`/`request` events, or a service's own connect
   * handshake). Returns `undefined` if we haven't heard from this device
   * over Discovery (yet, or at all — e.g. it dialed in before its own
   * announcement reached us).
   */
  getKnownPeer(deviceId: DeviceId): DiscoveryPeer | undefined {
    return this.knownPeers.get(deviceId.toUuid());
  }

  /** Only available after `start()` — thrown eagerly rather than returning `undefined`, since nothing meaningful can be done with it before then. */
  get discovery(): Discovery {
    if (!this._discovery) {
      throw new Error('Peer.discovery is only available after start() has been called');
    }
    return this._discovery;
  }

  /**
   * Registers an additional service's server to be sequenced alongside
   * Directory: `start()` calls `listen(0)` on it (so it registers itself
   * into `registry` in time — see the class doc) before Discovery ever
   * announces us, and `stop()` closes it. Must be called before `start()`.
   */
  addServer(server: PeerServiceServer): void {
    if (this.started) {
      throw new Error('Peer.addServer() must be called before start()');
    }
    this.extraServers.push(server);
  }

  /**
   * Starts every registered server (Directory first, then whatever was
   * passed to `addServer`), then Discovery — in that order, so nothing
   * advertises itself before it's actually able to answer. Resolves as
   * soon as Discovery is listening and announcing; it doesn't itself wait
   * out `warmupMs` — every discovered peer gets that same delay applied
   * individually in `handleDiscoveredPeer`, whether it's seen in the very
   * first batch or long after `start()` has already returned.
   */
  async start(): Promise<void> {
    if (this.started) {
      throw new Error('Peer.start() has already been called');
    }
    this.started = true;

    this.directoryServer.on('error', (error) => this.emit('error', error));
    this.directoryServer.on('connection', (directory) => this.handleAcceptedDirectory(directory));
    const directoryPort = await this.directoryServer.listen(0);

    for (const server of this.extraServers) {
      server.on('error', (error) => this.emit('error', error));
      await server.listen(0);
    }

    this._discovery = new Discovery({
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      softwareName: this.config.softwareName,
      softwareVersion: this.config.softwareVersion,
      servicePort: directoryPort,
      ...this.discoveryOptions,
    });
    this._discovery.on('peer', (peer) => this.handleDiscoveredPeer(peer));
    this._discovery.on('error', (error) => this.emit('error', error));

    await this._discovery.listen();
    await this._discovery.announce();
  }

  /**
   * Closes every dialed Directory connection, Discovery, and every
   * registered server (Directory, then whatever was added via
   * `addServer`). Also cancels any peer's still-pending `warmupMs` timer
   * — without this, a peer discovered just before `stop()` could still
   * dial out afterward, opening a connection nothing is left to close. A
   * no-op if `start()` was never called (or failed before completing), or
   * if `stop()` was already called — nothing left to close in either case.
   */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    for (const timer of this.warmupTimers.values()) clearTimeout(timer);
    this.warmupTimers.clear();
    for (const directory of this.directoryConnectionsList.values()) directory.close();
    this.directoryConnectionsList.clear();
    if (this._discovery) await this._discovery.close();
    await this.directoryServer.close();
    for (const server of this.extraServers) await server.close();
  }

  private handleDiscoveredPeer(peer: DiscoveryPeer): void {
    const key = peer.deviceId.toUuid();

    if (peer.connectionType === 'DISCOVERER_EXIT_') {
      this.forgetPeer(peer);
      return;
    }

    // Kept up to date regardless of `seen`/the warmup timer below (which
    // only fires once, to drive dialing) — getKnownPeer() should always
    // reflect whoever's currently on the network.
    this.knownPeers.set(key, peer);

    // Already tracking this peer and haven't forgotten it (see
    // forgetPeer) — nothing to do. A peer that dropped and rejoined only
    // looks "new" again once forgetPeer has run for it, at which point
    // this re-announcement is exactly what drives the reconnect (see the
    // class doc and docs/PROTOCOL.md) — there's no separate retry path.
    if (this.seen.has(key)) return;
    this.seen.add(key);

    // Every peer gets the same warmupMs grace period before we dial it,
    // regardless of when it was discovered — confirmed against real
    // hardware that a peer which hasn't yet seen our own Discovery
    // announcement resets a Directory dial rather than replying to it
    // (see docs/PROTOCOL.md). A peer already known when start() was
    // called and one that joins the network an hour later (or is being
    // dialed again after forgetPeer ran for it) are treated identically
    // here.
    const timer = setTimeout(() => {
      this.warmupTimers.delete(key);
      this.handleWarmedPeer(peer);
    }, this.warmupMs);
    this.warmupTimers.set(key, timer);
  }

  /**
   * Fully forgets `peer` — the same treatment whether it left gracefully
   * (an explicit `DISCOVERER_EXIT_`) or a dialed connection to it simply
   * failed or dropped (see `peerLeft`'s doc comment for why these are
   * treated identically). Unregisters it from `registry`, clears it from
   * `knownPeers`/`seen`, cancels any still-pending `warmupMs` timer, closes
   * its `DirectoryConnection` if one is open, and emits `peerLeft`. A
   * peer's own re-announcement is the only thing that ever undoes this —
   * see the class doc; there's no separate retry mechanism.
   *
   * Idempotent: a no-op if `peer` isn't currently tracked (`seen`). This
   * matters because a connection's own `close` event can still arrive
   * after an explicit exit already forgot it (`directory.close()` below
   * doesn't resolve synchronously) — without this guard, that stray
   * `close` would forget an already-forgotten peer and double-emit
   * `peerLeft`.
   */
  private forgetPeer(peer: DiscoveryPeer): void {
    const key = peer.deviceId.toUuid();
    if (!this.seen.has(key)) return;

    this.registry.unregisterDevice(peer.deviceId);
    this.seen.delete(key);
    this.knownPeers.delete(key);

    const warmupTimer = this.warmupTimers.get(key);
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      this.warmupTimers.delete(key);
    }

    const directory = this.directoryConnectionsList.get(key);
    this.directoryConnectionsList.delete(key);
    directory?.close();

    this.emit('peerLeft', peer);
  }

  private handleWarmedPeer(peer: DiscoveryPeer): void {
    if (this.ignoredSoftware.has(peer.softwareName)) {
      this.emit('peerFound', { peer, willDial: false });
      this.emit('peerIgnored', { peer, reason: 'dial' });
      return;
    }
    const willDial = this.shouldDialPeer(peer, this.config.deviceId);
    this.emit('peerFound', { peer, willDial });
    if (willDial) void this.dialPeer(peer);
  }

  /**
   * Identifies an accepted Directory connection's peer (via whichever of
   * `service`/`request` reveals its deviceId first — either can be first
   * depending on which side speaks first, see `DirectoryConnection`'s class
   * doc) and closes it if that peer's `softwareName` is on `ignoredSoftware`.
   * A peer we haven't seen via Discovery yet (`getKnownPeer` returns
   * `undefined`) is let through unchecked rather than held back — see
   * `ignoredSoftware`'s doc comment on `PeerOptions` for that race.
   */
  private handleAcceptedDirectory(directory: DirectoryConnection): void {
    let identified = false;
    const identify = (deviceId: DeviceId): void => {
      if (identified) return;
      identified = true;
      const knownPeer = this.getKnownPeer(deviceId);
      if (!knownPeer) return;
      if (this.ignoredSoftware.has(knownPeer.softwareName)) {
        this.emit('peerIgnored', { peer: knownPeer, reason: 'accept' });
        directory.close();
      }
    };
    directory.on('service', (service) => identify(service.deviceId));
    directory.on('request', (deviceId) => identify(deviceId));
  }

  /**
   * Dials `peer`'s Directory port. Confirmed against real hardware
   * (`docs/PROTOCOL.md`) that this can fail three ways that aren't
   * necessarily the peer's fault or ours: the initial connection itself
   * can be refused/reset, it can just hang against a dead port until
   * `dialTimeoutMs` gives up on it (see `FrameConnection.connect`'s doc
   * comment), or — since `DirectoryConnection.connect` resolves as soon as
   * the TCP handshake completes, before any reply — the connection can
   * come up successfully and then get reset moments later with no reply
   * ever arriving. Either way, this is treated as the peer leaving
   * (`forgetPeer`) rather than retried directly — see the class doc.
   */
  private async dialPeer(peer: DiscoveryPeer): Promise<void> {
    const key = peer.deviceId.toUuid();
    try {
      const directory = await DirectoryConnection.connect(
        peer.address,
        peer.servicePort,
        this.config.deviceId,
        this.registry,
        undefined,
        this.dialTimeoutMs,
      );

      // The peer could have already been forgotten (e.g. a genuine
      // Discovery exit) while this connect() was in flight — nothing to
      // do with a connection to a peer we no longer believe is there.
      if (!this.seen.has(key)) {
        directory.close();
        return;
      }
      this.directoryConnectionsList.set(key, directory);

      directory.on('error', (error) => this.emit('dialError', { peer, error }));
      directory.on('service', (service) => {
        this.emit('serviceAvailable', { peer, serviceName: service.serviceName, port: service.port, directory });
      });
      directory.on('close', () => {
        // Only forget the peer on account of *this* connection if it's
        // still the one currently tracked for it — a fast leave-then-
        // rejoin can otherwise let this stale connection's belated
        // 'close' (its own graceful end() takes a moment) undo bookkeeping
        // that already moved on to a newer, unrelated connection.
        if (this.directoryConnectionsList.get(key) !== directory) return;
        this.forgetPeer(peer);
      });

      this.emit('directoryConnected', { peer, directory });
    } catch (error) {
      this.emit('dialError', { peer, error: error instanceof Error ? error : new Error(String(error)) });
      this.forgetPeer(peer);
    }
  }
}
