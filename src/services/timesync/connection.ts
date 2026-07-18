import {
  decodeTimeSyncMessage,
  encodeTimeSyncConnect,
  encodeTimeSyncPing,
  encodeTimeSyncPong,
  type TimeSyncMessage,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const TIMESYNC_SERVICE_NAME = 'TimeSynchronization';

interface TimeSyncConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** The peer sent a ping carrying their own clock reading — answer via `sendPong()`, if you want to. */
  ping: [{ clock: bigint }];
  /** The peer answered a ping of ours (or sent one unsolicited) with their own clock reading. */
  pong: [{ echoedClock: bigint; epoch: bigint }];
  close: [];
  error: [Error];
}

/**
 * One live TimeSync exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted — same template as
 * `DirectoryConnection`/`StateMapConnection`/`BeatInfoConnection`.
 *
 * In both real captures this library's reverse-engineering is based on
 * (see `codec.ts`'s doc comments), it was always the *dialing* side
 * sending `ping`s roughly 8 times/second and the accepting side (TimeCode
 * software, in both captures) answering every one with a `pong` — but
 * nothing here enforces that shape. Same stance as every other service in
 * this library: receiving a `ping` doesn't trigger an automatic `pong`,
 * because what this device's own idea of "wall-clock time" should be
 * isn't something this library can invent for you — call `sendPong()`
 * yourself, with whatever `epoch` you consider correct, if and when you
 * want to answer. Likewise, sending pings of your own means calling
 * `sendPing()`; nothing here starts a timer on your behalf.
 */
export class TimeSyncConnection extends TypedEventEmitter<TimeSyncConnectionEvents> {
  private readonly connection: FrameConnection<TimeSyncMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<TimeSyncMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => {
      if (message.kind === 'connect') {
        this.knownRemoteDeviceId = message.deviceId;
        this.emit('connect', message.deviceId);
      } else if (message.kind === 'ping') {
        this.emit('ping', { clock: message.clock });
      } else {
        this.emit('pong', { echoedClock: message.echoedClock, epoch: message.epoch });
      }
    });
    this.connection.on('close', () => this.emit('close'));
    this.connection.on('error', (error) => this.emit('error', error));
  }

  get remoteAddress(): string | undefined {
    return this.connection.remoteAddress;
  }

  /**
   * The peer's device id — same rules as `BeatInfoConnection.remoteDeviceId`:
   * learned from the peer's own handshake on an accepted connection, or
   * only populated on a dialed connection if the caller already knew who
   * they were dialing and passed it to `connect()`. Unset otherwise.
   */
  get remoteDeviceId(): DeviceId | undefined {
    return this.knownRemoteDeviceId;
  }

  /** Sends a ping carrying `clock` — see `encodeTimeSyncPing`'s doc comment for what's confirmed about its meaning. */
  sendPing(clock: bigint): void {
    this.connection.send(encodeTimeSyncPing(clock));
  }

  /** Replies to a ping (or sends one unsolicited), echoing `echoedClock` back and attaching `epoch` — see `encodeTimeSyncPong`'s doc comment. */
  sendPong(echoedClock: bigint, epoch: bigint): void {
    this.connection.send(encodeTimeSyncPong(echoedClock, epoch));
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's TimeSync port and wraps the connection.
   * Immediately sends the connection-opening handshake identifying
   * `ourDeviceId` — required on the dialing side; an accepting side never
   * sends one back.
   *
   * `remoteDeviceId` is optional, but worth passing whenever the caller
   * already knows it — see `BeatInfoConnection.connect`'s doc comment for
   * why (same reasoning applies here).
   */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    remoteDeviceId?: DeviceId,
  ): Promise<TimeSyncConnection> {
    const raw = await FrameConnection.connect(host, port, decodeTimeSyncMessage);
    raw.send(encodeTimeSyncConnect(ourDeviceId, raw.localPort ?? 0));
    return new TimeSyncConnection(raw, remoteDeviceId);
  }
}

interface TimeSyncServerEvents extends EventMap {
  connection: [TimeSyncConnection];
  error: [Error];
}

/**
 * Accepts incoming TimeSync connections and wraps each one — the
 * responder half needed for peers that expect to be the one dialing out
 * (TimeCode software, in both captures this is based on). Purely
 * transport: all TimeSync behavior lives in {@link TimeSyncConnection}.
 */
export class TimeSyncServer extends TypedEventEmitter<TimeSyncServerEvents> {
  private readonly server: FrameServer<TimeSyncMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<TimeSyncMessage>(decodeTimeSyncMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new TimeSyncConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers TimeSync in the shared registry
   * under that port, same as `BeatInfoServer.listen` does for itself.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: TIMESYNC_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, TIMESYNC_SERVICE_NAME);
    return this.server.close();
  }
}
