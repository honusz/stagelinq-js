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

  constructor(connection: FrameConnection<StateMapMessage>) {
    super();
    this.connection = connection;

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
   * The peer's device id, learned from their opening handshake — only
   * ever populated on an *accepted* connection (the dialing side already
   * knows its own id; there's no equivalent handshake coming back the
   * other way, matching what real captures show).
   */
  get remoteDeviceId(): DeviceId | undefined {
    return this.knownRemoteDeviceId;
  }

  /** Asks the peer for a state's current value — also how you register interest in future updates to it. */
  request(name: string): void {
    this.connection.send(encodeStateMapRequest(name));
  }

  /** Convenience for subscribing to several states at once. */
  requestAll(names: readonly string[]): void {
    for (const name of names) this.request(name);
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
   */
  static async connect(host: string, port: number, ourDeviceId: DeviceId): Promise<StateMapConnection> {
    const raw = await FrameConnection.connect(host, port, decodeStateMapMessage);
    raw.send(encodeStateMapConnect(ourDeviceId, raw.localPort ?? 0));
    return new StateMapConnection(raw);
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
