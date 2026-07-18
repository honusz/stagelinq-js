import {
  decodeSyncingMessage,
  encodeSyncingBurstStart,
  encodeSyncingConnect,
  encodeSyncingHandoffAck,
  encodeSyncingUpdate,
  type SyncingMessage,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

const SYNCING_SERVICE_NAME = 'Syncing';

interface SyncingConnectionEvents extends EventMap {
  /** Fired once, when the dialing side's opening handshake tells us who they are. Only ever fires on an accepted connection — see `remoteDeviceId`. */
  connect: [DeviceId];
  /** The peer sent a beat/tempo tick — `burstStart` is true for the first tick of a new master handoff (see the class doc), false for every ordinary one after it. */
  update: [{ burstStart: boolean; clock: bigint; beat: number; bpm: number }];
  /** The peer acknowledged that we (or someone) just started a new burst — see the class doc's handoff description. */
  handoffAck: [];
  /**
   * A message this library doesn't understand arrived — not a decode
   * failure (that's `error`), just a real, well-formed frame whose meaning
   * hasn't been confirmed yet (see `decodeSyncingMessage`'s doc comment).
   * Surfaced here rather than dropped so callers can watch for these while
   * testing against real hardware.
   */
  unknown: [{ type: number; body: Buffer }];
  close: [];
  error: [Error];
}

/**
 * One live Syncing exchange with a peer, regardless of whether the
 * underlying connection was dialed out or accepted — same template as
 * `BeatInfoConnection`/`TimeSyncConnection`.
 *
 * Confirmed against a real capture of two SC6000 players (cross-checked
 * against a parallel StateMap capture of the same session): whichever
 * peer's deck currently has `DeckIsMaster: true` continuously sends
 * `update`s of its own beat position and tempo, roughly 8 times/second.
 * When mastership moves to the *other* deck, that side starts its own
 * burst (`startBurst`, sending `encodeSyncingBurstStart` immediately
 * followed by an ordinary `encodeSyncingUpdate` with the same values —
 * matching exactly what was observed on the wire), and the side that was
 * previously streaming answers with a bare handoff acknowledgment
 * (`sendHandoffAck`) and falls silent.
 *
 * Nothing here is automatic beyond the connect handshake and that
 * start-burst pairing — same stance as every other service in this
 * library: this class doesn't track "am I master," decide when to start
 * or stop streaming, or auto-acknowledge anything. That's real deck state
 * this library doesn't own; call `startBurst`/`sendUpdate`/`sendHandoffAck`
 * yourself, based on whatever your application considers its own master
 * status to be.
 */
export class SyncingConnection extends TypedEventEmitter<SyncingConnectionEvents> {
  private readonly connection: FrameConnection<SyncingMessage>;
  private knownRemoteDeviceId: DeviceId | undefined;

  /**
   * `remoteDeviceId` is only ever relevant here as a starting value for
   * the *dialing* side (see the class doc): an accepted connection always
   * learns it from the peer's own handshake instead, moments after this
   * constructor runs, which overwrites whatever was passed in here.
   */
  constructor(connection: FrameConnection<SyncingMessage>, remoteDeviceId?: DeviceId) {
    super();
    this.connection = connection;
    this.knownRemoteDeviceId = remoteDeviceId;

    this.connection.on('frame', (message) => {
      if (message.kind === 'connect') {
        this.knownRemoteDeviceId = message.deviceId;
        this.emit('connect', message.deviceId);
      } else if (message.kind === 'update') {
        this.emit('update', { burstStart: message.burstStart, clock: message.clock, beat: message.beat, bpm: message.bpm });
      } else if (message.kind === 'handoffAck') {
        this.emit('handoffAck');
      } else {
        this.emit('unknown', { type: message.type, body: message.body });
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

  /** Sends an ordinary tick — see `encodeSyncingUpdate`'s doc comment. */
  sendUpdate(clock: bigint, beat: number, bpm: number): void {
    this.connection.send(encodeSyncingUpdate(clock, beat, bpm));
  }

  /**
   * Announces "I'm the new master" by sending the burst-start marker
   * immediately followed by an ordinary update with the same values —
   * matching exactly the pair of frames observed on a real handoff, not
   * just the marker alone. See `encodeSyncingBurstStart`'s doc comment.
   */
  startBurst(clock: bigint, beat: number, bpm: number): void {
    this.connection.send(encodeSyncingBurstStart(clock, beat, bpm));
    this.connection.send(encodeSyncingUpdate(clock, beat, bpm));
  }

  /** Acknowledges a peer's new burst — see `encodeSyncingHandoffAck`'s doc comment. */
  sendHandoffAck(): void {
    this.connection.send(encodeSyncingHandoffAck());
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Dials out to a peer's Syncing port and wraps the connection.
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
  ): Promise<SyncingConnection> {
    const raw = await FrameConnection.connect(host, port, decodeSyncingMessage);
    raw.send(encodeSyncingConnect(ourDeviceId, raw.localPort ?? 0));
    return new SyncingConnection(raw, remoteDeviceId);
  }
}

interface SyncingServerEvents extends EventMap {
  connection: [SyncingConnection];
  error: [Error];
}

/**
 * Accepts incoming Syncing connections and wraps each one — the responder
 * half needed for peers that expect to be the one dialing out. Purely
 * transport: all Syncing behavior lives in {@link SyncingConnection}.
 */
export class SyncingServer extends TypedEventEmitter<SyncingServerEvents> {
  private readonly server: FrameServer<SyncingMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
  ) {
    super();
    this.server = new FrameServer<SyncingMessage>(decodeSyncingMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new SyncingConnection(raw));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers Syncing in the shared registry
   * under that port, same as `BeatInfoServer.listen` does for itself.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: SYNCING_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, SYNCING_SERVICE_NAME);
    return this.server.close();
  }
}
