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
  /** How long to buffer discovered peers before dialing any of them, so they've had a chance to hear our own announcement first — see `docs/PROTOCOL.md` and `examples/directory.ts`'s history for why this matters. Default 2000ms. */
  warmupMs?: number;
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
  /** We've dialed a peer's Directory (per `shouldDialPeer`) and the connection is up. Kept open until `stop()`; see `docs/PROTOCOL.md`. */
  directoryConnected: [{ peer: DiscoveryPeer; directory: DirectoryConnection }];
  /** A peer we dialed announced one of its services. Fires once per service, whenever it arrives — no polling or fixed-name waiting required. */
  serviceAvailable: [{ peer: DiscoveryPeer; serviceName: string; port: number; directory: DirectoryConnection }];
  /** Dialing a specific peer's Directory failed (connection refused, etc.) — attributed to that peer, distinct from `error` below. */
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
 * decision per peer (`shouldDialPeer`), and keeping each dialed peer's
 * Directory connection open for its `serviceAvailable` events to keep
 * arriving. What it deliberately does NOT own: the actual protocol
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
  private readonly shouldDialPeer: (peer: DiscoveryPeer, ourDeviceId: DeviceId) => boolean;
  private readonly discoveryOptions: PeerOptions['discoveryOptions'];
  private readonly extraServers: PeerServiceServer[] = [];
  private readonly directoryConnectionsList: DirectoryConnection[] = [];
  private readonly seen = new Set<string>();
  private readonly knownPeers = new Map<string, DiscoveryPeer>();
  private pending: DiscoveryPeer[] = [];
  private warmedUp = false;
  private started = false;
  private stopped = false;
  private _discovery: Discovery | undefined;

  constructor(options: PeerOptions) {
    super();
    this.config = options.config;
    this.registry = options.registry ?? new ServiceRegistry();
    this.warmupMs = options.warmupMs ?? 2000;
    this.shouldDialPeer = options.shouldDialPeer ?? defaultShouldDialPeer;
    this.discoveryOptions = options.discoveryOptions;
    this.directoryServer = new DirectoryServer(this.config.deviceId, this.registry);
  }

  /** Every Directory connection we've dialed out and kept open. Mainly for inspection/debugging — `stop()` already closes these. */
  get directoryConnections(): readonly DirectoryConnection[] {
    return this.directoryConnectionsList;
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
   * advertises itself before it's actually able to answer. Buffers
   * discovered peers for `warmupMs` before dialing any of them, then
   * resolves once that warmup has elapsed (discovery keeps running, and
   * later-discovered peers are handled immediately from then on).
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

    await new Promise<void>((resolve) => setTimeout(resolve, this.warmupMs));
    this.warmedUp = true;
    const toFlush = this.pending;
    this.pending = [];
    for (const peer of toFlush) this.handleWarmedPeer(peer);
  }

  /**
   * Closes every dialed Directory connection, Discovery, and every
   * registered server (Directory, then whatever was added via
   * `addServer`). A no-op if `start()` was never called (or failed before
   * completing), or if `stop()` was already called — nothing left to close
   * in either case.
   */
  async stop(): Promise<void> {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    for (const directory of this.directoryConnectionsList) directory.close();
    this.directoryConnectionsList.length = 0;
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
      this.emit('peerLeft', peer);
      return;
    }

    // Kept up to date regardless of `seen`/warmup below (which only fire
    // once, to drive dialing) — getKnownPeer() should always reflect
    // whoever's currently on the network.
    this.knownPeers.set(key, peer);

    if (this.seen.has(key)) return;
    this.seen.add(key);

    if (this.warmedUp) {
      this.handleWarmedPeer(peer);
    } else {
      this.pending.push(peer);
    }
  }

  private handleWarmedPeer(peer: DiscoveryPeer): void {
    const willDial = this.shouldDialPeer(peer, this.config.deviceId);
    this.emit('peerFound', { peer, willDial });
    if (willDial) void this.dialPeer(peer);
  }

  private async dialPeer(peer: DiscoveryPeer): Promise<void> {
    try {
      const directory = await DirectoryConnection.connect(peer.address, peer.servicePort, this.config.deviceId, this.registry);
      this.directoryConnectionsList.push(directory);

      directory.on('error', (error) => this.emit('dialError', { peer, error }));
      directory.on('service', (service) => {
        this.emit('serviceAvailable', { peer, serviceName: service.serviceName, port: service.port, directory });
      });

      this.emit('directoryConnected', { peer, directory });
    } catch (error) {
      this.emit('dialError', { peer, error: error instanceof Error ? error : new Error(String(error)) });
    }
  }
}
