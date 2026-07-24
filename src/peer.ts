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
   * Starting delay before redialing a peer whose Directory connection
   * failed or dropped, while it's still known via Discovery — doubling
   * each subsequent attempt, capped at `retryMaxDelayMs`. Confirmed against
   * real hardware that a peer's Directory service can reset a dial for a
   * while after it joins the network before it settles down (see
   * `docs/PROTOCOL.md`); retrying is how this recovers instead of giving up
   * after the first attempt. Reset back to this value the moment a peer
   * actually replies with at least one service. Default 1000ms.
   */
  retryBaseDelayMs?: number;
  /** Ceiling for the doubling backoff described on `retryBaseDelayMs`. Default 30000ms. */
  retryMaxDelayMs?: number;
  /**
   * How long a single dial attempt's TCP connect is allowed to take before
   * it's treated as a failure (triggering the same retry-with-backoff as
   * any other) — see `FrameConnection.connect`'s doc comment. Without this,
   * dialing a port nothing is listening on anymore (e.g. a peer that
   * dropped and rejoined with a new one — see `retryBaseDelayMs`'s doc
   * comment) has to wait out the OS's own TCP connect timeout, confirmed
   * against real hardware taking upwards of a minute (see
   * `docs/PROTOCOL.md`) — far longer than any real handshake ever takes on
   * a LAN. Default 5000ms.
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
   * their inbound connections exactly as before.
   */
  shouldDialPeer?: (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean;
  /**
   * Passed through to the internal `Discovery` instance, minus the fields
   * `Peer` fills in itself (`deviceId`/`deviceName`/`softwareName`/
   * `softwareVersion`/`servicePort`). Mainly useful in tests that need
   * loopback-only ports/addresses instead of the real network defaults.
   */
  discoveryOptions?: Partial<Pick<DiscoveryOptions, 'port' | 'destinationPort' | 'broadcastAddress' | 'announceIntervalMs'>>;
}

interface PeerEvents extends EventMap {
  /** A newly-discovered (deduped) peer, and whether `shouldDialPeer` says we're responsible for dialing it. */
  peerFound: [{ peer: DiscoveryPeer; willDial: boolean }];
  /** A previously-found peer announced it's leaving. Its entries are already removed from `registry` by the time this fires. */
  peerLeft: [DiscoveryPeer];
  /**
   * We've dialed a peer's Directory (per `shouldDialPeer`) and the TCP
   * connection is up — not a guarantee the peer will actually reply (see
   * `dialError`/the retry behavior on `retryBaseDelayMs`). Can fire more
   * than once for the same peer if an earlier connection failed or dropped
   * and got redialed. See `docs/PROTOCOL.md`.
   */
  directoryConnected: [{ peer: DiscoveryPeer; directory: DirectoryConnection }];
  /** A peer we dialed announced one of its services. Fires once per service, whenever it arrives — no polling or fixed-name waiting required. */
  serviceAvailable: [{ peer: DiscoveryPeer; serviceName: string; port: number; directory: DirectoryConnection }];
  /**
   * Dialing a specific peer's Directory failed or an established
   * connection to it dropped (connection refused, reset, etc.) —
   * attributed to that peer, distinct from `error` below. Not final: as
   * long as the peer is still known via Discovery, a redial is already
   * scheduled by the time this fires (see `retryBaseDelayMs`), so this can
   * fire repeatedly for the same peer.
   */
  dialError: [{ peer: DiscoveryPeer; error: Error }];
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
 * decision per peer (`shouldDialPeer`), keeping each dialed peer's
 * Directory connection open for its `serviceAvailable` events to keep
 * arriving, and redialing (with backoff — see `retryBaseDelayMs`) a
 * connection that failed or dropped while its peer is still known. What it
 * deliberately does NOT own: the actual protocol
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
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly dialTimeoutMs: number;
  private readonly shouldDialPeer: (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean;
  private readonly discoveryOptions: PeerOptions['discoveryOptions'];
  private readonly extraServers: PeerServiceServer[] = [];
  private readonly directoryConnectionsList = new Map<string, DirectoryConnection>();
  private readonly seen = new Set<string>();
  private readonly knownPeers = new Map<string, DiscoveryPeer>();
  private readonly warmupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryDelays = new Map<string, number>();
  private started = false;
  private stopped = false;
  private _discovery: Discovery | undefined;

  constructor(options: PeerOptions) {
    super();
    this.config = options.config;
    this.registry = options.registry ?? new ServiceRegistry();
    this.warmupMs = options.warmupMs ?? 2000;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1000;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 30000;
    this.dialTimeoutMs = options.dialTimeoutMs ?? 5000;
    this.shouldDialPeer = options.shouldDialPeer ?? defaultShouldDialPeer;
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
   * and any pending redial — without this, a peer discovered (or whose
   * dial failed) just before `stop()` could still dial out afterward,
   * opening a connection nothing is left to close. A no-op if `start()`
   * was never called (or failed before completing), or if `stop()` was
   * already called — nothing left to close in either case.
   */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    for (const timer of this.warmupTimers.values()) clearTimeout(timer);
    this.warmupTimers.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryDelays.clear();
    for (const directory of this.directoryConnectionsList.values()) directory.close();
    this.directoryConnectionsList.clear();
    if (this._discovery) await this._discovery.close();
    await this.directoryServer.close();
    for (const server of this.extraServers) await server.close();
  }

  private handleDiscoveredPeer(peer: DiscoveryPeer): void {
    const key = peer.deviceId.toUuid();

    if (peer.connectionType === 'DISCOVERER_EXIT_') {
      // Same reasoning as examples/directory.ts's history: a graceful exit
      // is the clearest signal we get that a peer's announced ports are no
      // longer valid, but not every device sends one — DirectoryConnection
      // also clears stale entries itself, the moment a *new* session
      // reveals a peer's current list.
      this.registry.unregisterDevice(peer.deviceId);
      this.seen.delete(key);
      this.knownPeers.delete(key);

      // A peer that's leaving shouldn't leave anything behind still
      // ticking: a not-yet-fired warmupMs timer would otherwise still
      // dial it, and a pending redial would otherwise still retry it,
      // both against a peer that just told us it's gone.
      const warmupTimer = this.warmupTimers.get(key);
      if (warmupTimer) {
        clearTimeout(warmupTimer);
        this.warmupTimers.delete(key);
      }
      const retryTimer = this.retryTimers.get(key);
      if (retryTimer) {
        clearTimeout(retryTimer);
        this.retryTimers.delete(key);
      }
      this.retryDelays.delete(key);
      // Closing here (rather than leaving it for the 'close' handler to
      // notice on its own) means directoryConnectionsList reflects "who's
      // actually still around" immediately, not just eventually.
      this.directoryConnectionsList.get(key)?.close();

      this.emit('peerLeft', peer);
      return;
    }

    // Kept up to date regardless of `seen`/the warmup timer below (which
    // only fires once, to drive dialing) — getKnownPeer() should always
    // reflect whoever's currently on the network.
    this.knownPeers.set(key, peer);

    if (this.seen.has(key)) {
      // A peer we're already tracking announcing itself again — most
      // likely it dropped and rejoined with a fresh port. If a redial is
      // merely *scheduled* right now (still waiting out backoff) rather
      // than already in flight, there's no reason to keep waiting on
      // stale info now that fresher info just arrived: cancel the wait
      // and redial immediately instead. Confirmed against real hardware
      // (statemap-late_rejoining_peer-working_eventually.pcapng) that
      // without this, a scheduled retry can sit on backoff for up to
      // `retryMaxDelayMs` even after Discovery already told us the peer's
      // current port — only recovering once, by chance, some *later*
      // retry happened to fire after this same update had already landed.
      // If a dial is already in flight instead (no timer pending — see
      // `scheduleRedial`), there's nothing to cancel here; that attempt
      // still has to fail on its own before a redial (now with this fresh
      // `peer`, since `scheduleRedial` re-reads `knownPeers` when it
      // fires) gets scheduled.
      const retryTimer = this.retryTimers.get(key);
      if (retryTimer) {
        clearTimeout(retryTimer);
        this.retryTimers.delete(key);
        this.retryDelays.delete(key);
        void this.dialPeer(peer);
      }
      return;
    }
    this.seen.add(key);

    // Every peer gets the same warmupMs grace period before we dial it,
    // regardless of when it was discovered — confirmed against real
    // hardware that a peer which hasn't yet seen our own Discovery
    // announcement resets a Directory dial rather than replying to it
    // (see docs/PROTOCOL.md). A peer already known when start() was
    // called and one that joins the network an hour later are treated
    // identically here; there is no separate "startup batch" anymore.
    const timer = setTimeout(() => {
      this.warmupTimers.delete(key);
      this.handleWarmedPeer(peer);
    }, this.warmupMs);
    this.warmupTimers.set(key, timer);
  }

  private handleWarmedPeer(peer: DiscoveryPeer): void {
    const willDial = this.shouldDialPeer(peer, this.config.deviceId);
    this.emit('peerFound', { peer, willDial });
    if (willDial) void this.dialPeer(peer);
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
   * ever arriving. Either way, `scheduleRedial` retries rather than
   * treating one failed attempt as final.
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
      this.directoryConnectionsList.set(key, directory);

      directory.on('error', (error) => this.emit('dialError', { peer, error }));
      directory.on('service', (service) => {
        // An actual reply is the strongest signal this attempt genuinely
        // succeeded (unlike the TCP handshake alone — see this method's
        // doc comment) — forget any backoff so a *later* drop starts
        // retrying from retryBaseDelayMs again, not wherever it left off.
        this.retryDelays.delete(key);
        this.emit('serviceAvailable', { peer, serviceName: service.serviceName, port: service.port, directory });
      });
      directory.on('close', () => {
        this.directoryConnectionsList.delete(key);
        this.scheduleRedial(peer);
      });

      this.emit('directoryConnected', { peer, directory });
    } catch (error) {
      this.emit('dialError', { peer, error: error instanceof Error ? error : new Error(String(error)) });
      this.scheduleRedial(peer);
    }
  }

  /**
   * Retries a dial after a doubling backoff (`retryBaseDelayMs`, capped at
   * `retryMaxDelayMs`), but only if the peer is still known via Discovery
   * and we haven't been stopped — a peer that's left or a stopped `Peer`
   * has nothing worth retrying. Re-fetches `knownPeers` when the timer
   * actually *fires*, not when it's scheduled here — a snapshot taken at
   * schedule time would keep redialing a dead port even after a fresh
   * Discovery announcement (e.g. the peer restarted with a new one)
   * arrives before the backoff elapses. Confirmed against real hardware
   * (statemap-late_rejoining_peer-working_eventually.pcapng): exactly this
   * caused one retry to hammer a stale port for tens of seconds before, by
   * chance, a later attempt happened to fire after `knownPeers` had
   * already been refreshed. `handleDiscoveredPeer` also cancels a pending
   * retry and redials immediately the moment a fresh announcement for an
   * already-known peer arrives, so this re-fetch mainly matters for the
   * case where no such announcement happens to land before this timer
   * fires anyway.
   */
  private scheduleRedial(peer: DiscoveryPeer): void {
    const key = peer.deviceId.toUuid();
    if (this.stopped) return;
    if (!this.knownPeers.has(key)) return;

    const delay = this.retryDelays.get(key) ?? this.retryBaseDelayMs;
    this.retryDelays.set(key, Math.min(delay * 2, this.retryMaxDelayMs));

    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      const current = this.knownPeers.get(key);
      if (!current) return;
      void this.dialPeer(current);
    }, delay);
    this.retryTimers.set(key, timer);
  }
}
