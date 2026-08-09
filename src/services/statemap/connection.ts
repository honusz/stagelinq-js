import {
  decodeStateMapMessage,
  encodeStateMapConnect,
  encodeStateMapRequest,
  encodeStateMapResponse,
  type StateMapMessage,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const STATEMAP_SERVICE_NAME = 'StateMap';

interface StateMapConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** A peer asked us for a state we may or may not own — answer via `respond()`/`reject()`. */
  request: [string];
  /** A peer answered one of our requests, or pushed an update for a state we're watching. `json` is `null` if they don't have it. */
  response: [{ name: string; json: string | null }];
  close: [];
  error: [Error];
}

/**
 * One live StateMap exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted — same template
 * Directory established: transport (`FrameConnection`/`FrameServer`) stays
 * separate from protocol behavior, and this class is the only place that
 * behavior lives.
 *
 * Unlike Directory, there's no auto-request on construction: Directory's
 * "give me your whole service list" is a sensible universal default, but
 * StateMap has no such thing — which states you care about is a choice
 * only the caller can make, via `request()`/`requestAll()`. There's also
 * no internal cache of "what do I currently believe this state is" —
 * that's real application state (deck play state, loaded track, ...),
 * which this library deliberately doesn't track. When a peer asks for a
 * state, this only emits `request`; answering it is on the caller.
 *
 * One thing *is* automatic, and asymmetric: `connect()` sends the
 * connection-opening handshake identifying the dialing side, since real
 * StateMap traffic shows only the dialer ever does this (see
 * `encodeStateMapConnect`). An accepted connection just waits for it and
 * surfaces the result via `remoteDeviceId`/`connect` — there's nothing
 * for the constructor itself to send.
 */
export class StateMapConnection extends TypedEventEmitter<StateMapConnectionEvents> {
  private readonly connection: FrameConnection<StateMapMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<StateMapMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => {
      if (message.kind === 'connect') {
        this.knownRemoteDeviceId = message.deviceId;
        this.emit('connect', message.deviceId);
      } else if (message.kind === 'request') {
        this.emit('request', message.name);
      } else {
        this.emit('response', { name: message.name, json: message.json });
      }
    });
    this.connection.on('close', () => this.emit('close'));
    this.connection.on('error', (error) => this.emit('error', error));
  }

  get remoteAddress(): string | undefined {
    return this.connection.remoteAddress;
  }

  /**
   * The peer's device id. On an accepted connection, this is learned from
   * their opening handshake — there's no equivalent handshake sent back
   * to a connection we dialed ourselves, so on that side it's only ever
   * populated if the caller already knew who they were dialing and passed
   * it to `connect()` (which almost every real caller does: the address
   * and port came from Discovery/Directory in the first place, and both
   * carry the peer's deviceId right alongside them). Unset otherwise.
   */
  get remoteDeviceId(): DeviceId | undefined {
    return this.knownRemoteDeviceId;
  }

  /**
   * Asks the peer for a state's current value — also how you register
   * interest in future updates to it. `minIntervalMs` throttles how often
   * the peer pushes further updates for this state once subscribed
   * (default `0`: no minimum, push on every change) — see
   * `encodeStateMapRequest`'s doc comment for the real-hardware evidence
   * behind this.
   */
  request(name: string, minIntervalMs = 0): void {
    this.connection.send(encodeStateMapRequest(name, minIntervalMs));
  }

  /** Convenience for subscribing to several states at once, all with the same `minIntervalMs` (see `request`). */
  requestAll(names: readonly string[], minIntervalMs = 0): void {
    for (const name of names) this.request(name, minIntervalMs);
  }

  /** Answers a peer's request for a state we own, or pushes an unprompted update for one. */
  respond(name: string, json: string): void {
    this.connection.send(encodeStateMapResponse(name, json));
  }

  /** Tells the peer we don't have this state. */
  reject(name: string): void {
    this.connection.send(encodeStateMapResponse(name, null));
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's StateMap port and wraps the connection.
   *
   * Immediately sends the connection-opening handshake identifying
   * `ourDeviceId` — required on the dialing side (see the class doc and
   * `encodeStateMapConnect`); an accepting side never sends one back.
   *
   * `remoteDeviceId` is optional, but worth passing whenever the caller
   * already knows it (typically true — see `remoteDeviceId`'s doc
   * comment): there's no wire-level way for a dialed connection to learn
   * it otherwise, so without this, `remoteDeviceId` would stay unset for
   * the connection's entire lifetime.
   */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    remoteDeviceId?: DeviceId,
  ): Promise<StateMapConnection> {
    const raw = await FrameConnection.connect(host, port, decodeStateMapMessage);
    raw.send(encodeStateMapConnect(ourDeviceId, raw.localPort ?? 0));
    return new StateMapConnection(raw, remoteDeviceId);
  }
}

interface StateMapServerEvents extends EventMap {
  connection: [StateMapConnection];
  error: [Error];
}

/**
 * Accepts incoming StateMap connections and wraps each one — the
 * responder half needed for peers that expect to be the one dialing out.
 * Purely transport: all StateMap behavior lives in {@link StateMapConnection}.
 */
export class StateMapServer extends TypedEventEmitter<StateMapServerEvents> {
  private readonly server: FrameServer<StateMapMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<StateMapMessage>(decodeStateMapMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new StateMapConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers StateMap in the shared registry
   * under that port, same as `DirectoryServer.listen` does for itself.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: STATEMAP_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, STATEMAP_SERVICE_NAME);
    return this.server.close();
  }
}
