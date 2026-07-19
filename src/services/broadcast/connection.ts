import { decodeBroadcastMessage, encodeBroadcastConnect, encodeBroadcastUpdate, type BroadcastMessage } from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const BROADCAST_SERVICE_NAME = 'Broadcast';

interface BroadcastConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** The peer's database changed — see `encodeBroadcastUpdate`'s doc comment for the confirmed key/value shapes and the dotted-key caveat. This library doesn't interpret `key` or `value`; that's the consuming application's job. */
  update: [{ key: string; value: unknown }];
  close: [];
  error: [Error];
}

/**
 * One live Broadcast exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted — same template as
 * every other service in this library. Simpler than most: confirmed
 * against two real captures, this is just "either side pushes an
 * `update` whenever its own database changes," no request/reply and no
 * fixed direction — see `codec.ts`'s doc comments for the full wire-format
 * derivation.
 *
 * Nothing here is automatic beyond the connect handshake — same stance as
 * every other service: this class doesn't track a local database or
 * decide when something has "changed." Call `sendUpdate()` yourself,
 * whenever your application has something worth telling a peer about.
 */
export class BroadcastConnection extends TypedEventEmitter<BroadcastConnectionEvents> {
  private readonly connection: FrameConnection<BroadcastMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<BroadcastMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => {
      if (message.kind === 'connect') {
        this.knownRemoteDeviceId = message.deviceId;
        this.emit('connect', message.deviceId);
      } else {
        this.emit('update', { key: message.key, value: message.value });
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

  /** Sends an update — see `encodeBroadcastUpdate`'s doc comment. */
  sendUpdate(key: string, value: unknown): void {
    this.connection.send(encodeBroadcastUpdate(key, value));
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's Broadcast port and wraps the connection.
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
  ): Promise<BroadcastConnection> {
    const raw = await FrameConnection.connect(host, port, decodeBroadcastMessage);
    raw.send(encodeBroadcastConnect(ourDeviceId, raw.localPort ?? 0));
    return new BroadcastConnection(raw, remoteDeviceId);
  }
}

interface BroadcastServerEvents extends EventMap {
  connection: [BroadcastConnection];
  error: [Error];
}

/**
 * Accepts incoming Broadcast connections and wraps each one — the
 * responder half needed for peers that expect to be the one dialing out.
 * Purely transport: all Broadcast behavior lives in {@link BroadcastConnection}.
 */
export class BroadcastServer extends TypedEventEmitter<BroadcastServerEvents> {
  private readonly server: FrameServer<BroadcastMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<BroadcastMessage>(decodeBroadcastMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new BroadcastConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers Broadcast in the shared
   * registry under that port, same as `BeatInfoServer.listen` does for
   * itself.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: BROADCAST_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, BROADCAST_SERVICE_NAME);
    return this.server.close();
  }
}
