import {
  decodeBeatInfoMessage,
  encodeBeatInfoConnect,
  encodeBeatInfoMessage,
  encodeBeatInfoStart,
  type BeatInfoDeck,
  type BeatInfoMessage,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const BEATINFO_SERVICE_NAME = 'BeatInfo';

interface BeatInfoConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** The peer asked us to start streaming beat updates — answer via `sendBeat()`, for as long as you want to keep sending them. */
  start: [];
  /** The peer pushed a beat-clock snapshot, presumably because we asked via `start()`. */
  beat: [{ id: number; clock: bigint; decks: readonly BeatInfoDeck[] }];
  close: [];
  error: [Error];
}

/**
 * One live BeatInfo exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted — same template as
 * `DirectoryConnection`/`StateMapConnection`.
 *
 * Nothing here is automatic beyond the connect handshake: receiving
 * `start` doesn't trigger any reply of our own, because this library
 * doesn't track or invent real deck state (same stance as StateMap)  —
 * whether and what to stream back is entirely up to the caller, via
 * `sendBeat()`. Likewise, wanting a peer's beat clock means calling
 * `start()` yourself; nothing subscribes on your behalf just because a
 * connection opened.
 */
export class BeatInfoConnection extends TypedEventEmitter<BeatInfoConnectionEvents> {
  private readonly connection: FrameConnection<BeatInfoMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<BeatInfoMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => {
      if (message.kind === 'connect') {
        this.knownRemoteDeviceId = message.deviceId;
        this.emit('connect', message.deviceId);
      } else if (message.kind === 'start') {
        this.emit('start');
      } else {
        this.emit('beat', { id: message.id, clock: message.clock, decks: message.decks });
      }
    });
    this.connection.on('close', () => this.emit('close'));
    this.connection.on('error', (error) => this.emit('error', error));
  }

  get remoteAddress(): string | undefined {
    return this.connection.remoteAddress;
  }

  /**
   * The peer's device id — same rules as `StateMapConnection.remoteDeviceId`:
   * learned from the peer's own handshake on an accepted connection, or
   * only populated on a dialed connection if the caller already knew who
   * they were dialing and passed it to `connect()`. Unset otherwise.
   */
  get remoteDeviceId(): DeviceId | undefined {
    return this.knownRemoteDeviceId;
  }

  /** Asks the peer to start streaming their beat clock to us. */
  start(): void {
    this.connection.send(encodeBeatInfoStart());
  }

  /** Pushes a beat-clock snapshot to the peer — meaningful once they've asked via `start`, though nothing here enforces that ordering. */
  sendBeat(id: number, clock: bigint, decks: readonly BeatInfoDeck[]): void {
    this.connection.send(encodeBeatInfoMessage(id, clock, decks));
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's BeatInfo port and wraps the connection.
   * Immediately sends the connection-opening handshake identifying
   * `ourDeviceId` — required on the dialing side; an accepting side never
   * sends one back.
   *
   * `remoteDeviceId` is optional, but worth passing whenever the caller
   * already knows it — see `StateMapConnection.connect`'s doc comment for
   * why (same reasoning applies here).
   */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    remoteDeviceId?: DeviceId,
  ): Promise<BeatInfoConnection> {
    const raw = await FrameConnection.connect(host, port, decodeBeatInfoMessage);
    raw.send(encodeBeatInfoConnect(ourDeviceId, raw.localPort ?? 0));
    return new BeatInfoConnection(raw, remoteDeviceId);
  }
}

interface BeatInfoServerEvents extends EventMap {
  connection: [BeatInfoConnection];
  error: [Error];
}

/**
 * Accepts incoming BeatInfo connections and wraps each one — the
 * responder half needed for peers that expect to be the one dialing out.
 * Purely transport: all BeatInfo behavior lives in {@link BeatInfoConnection}.
 */
export class BeatInfoServer extends TypedEventEmitter<BeatInfoServerEvents> {
  private readonly server: FrameServer<BeatInfoMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<BeatInfoMessage>(decodeBeatInfoMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new BeatInfoConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers BeatInfo in the shared registry
   * under that port, same as `StateMapServer.listen` does for itself.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: BEATINFO_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, BEATINFO_SERVICE_NAME);
    return this.server.close();
  }
}
