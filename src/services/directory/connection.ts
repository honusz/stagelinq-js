import {
  decodeDirectoryMessage,
  encodeDirectoryRequest,
  encodeServiceAnnouncement,
  encodeTimeAlivePing,
  type DirectoryMessage,
  type DirectoryServiceAnnouncement,
  type TimeAlivePing,
} from './codec.js';
import type { DeviceId } from '../../core/device-id.js';
import { FrameConnection, FrameServer } from '../../core/frame-connection.js';
import { ServiceRegistry, type RegisteredService } from '../../core/service-registry.js';
import { TypedEventEmitter, type EventMap } from '../../core/typed-emitter.js';

/**
 * Directory listing itself (with its own port) in its own service list is
 * redundant but harmless — some real devices do it — and it's useful here
 * as the reference implementation of the pattern every other service's
 * server/listener should follow: register `{serviceName, port}` with the
 * shared `ServiceRegistry` once you're actually listening, so Directory
 * (and anything else reading the registry) picks it up automatically.
 */
const DIRECTORY_SERVICE_NAME = 'Directory';

interface DirectoryConnectionEvents extends EventMap {
  /** Fired once per announced service, as each one arrives. */
  service: [DirectoryServiceAnnouncement];
  /** Fired when the peer's bare self-introduction frame arrives — after it's usually already been auto-replied to with our own self-intro + service list (see `announceDebounceMs` on the class doc for the one case it isn't). */
  request: [DeviceId];
  /** Fired after a TimeAlive keepalive has already been auto-replied to — purely for visibility. */
  timeAlive: [TimeAlivePing];
  close: [];
  error: [Error];
}

/**
 * One live Directory exchange with a peer — the single place all of
 * Directory's protocol behavior lives, regardless of whether the
 * underlying connection was dialed out or accepted. There is no
 * client/server split in here: on construction this always sends our own
 * bare self-introduction (proactively, before we've heard anything from
 * the peer), and it always stands ready to reply in kind — our own
 * self-intro plus whatever `registry` currently holds — the moment the
 * peer's self-intro arrives. Those are the same frame shape used two
 * ways, not a request/response pair (see `encodeDirectoryRequest`'s doc
 * comment) — this class doesn't distinguish "asking" from "answering" any
 * more than the wire format does. Same treatment as TimeAlive keepalives
 * already got — nothing outside this class has to know or care which
 * side initiated the TCP connection.
 * `FrameConnection.connect`/`FrameServer` (dial vs accept) stay
 * transport-only; this is the template for how every other service
 * (StateMap, FileTransfer, BeatInfo, ...) should be structured too.
 *
 * `services` reflects everything announced so far; listen for `service`
 * to react as they arrive instead of assuming a fixed count or waiting
 * for the connection to close (Directory connections stay open
 * indefinitely — see `timeAlive`).
 *
 * Important asymmetry, confirmed against real SC6000-to-SC6000 traffic:
 * this class always sends a self-intro AND always stands ready to reply,
 * regardless of which side dialed — but that's *our* behavior, not a
 * property of the wire format. A real dialer only ever sends its own bare
 * self-intro (zero services attached) and never follows up with its own
 * list, no matter what the accepting side sends it afterward. So on an
 * *accepted* connection, `services`/`service` will only ever reflect
 * something if the peer's own implementation happens to reply anyway —
 * for a real device playing the dialer role, it won't. There is no way to
 * learn a specific peer's services except by being the one who dials
 * them; accepting their connection alone is not sufficient, however long
 * you wait.
 */
export class DirectoryConnection extends TypedEventEmitter<DirectoryConnectionEvents> {
  private readonly connection: FrameConnection<DirectoryMessage>;
  private readonly ourDeviceId: DeviceId;
  private readonly registry: ServiceRegistry;
  private readonly announced = new Map<string, DirectoryServiceAnnouncement>();
  private readonly announceDebounceMs: number;
  private hasResetRemoteRegistry = false;
  private lastAnnouncedAt = -Infinity;

  /**
   * `announceDebounceMs` guards against a self-inflicted ping-pong. There
   * is no separate "request" message at the wire level — a bare
   * self-introduction frame (see `encodeDirectoryRequest`'s doc comment)
   * is sent both proactively, by whoever dials, and reactively, leading
   * in whoever's reply (see `announceServices`). Those two uses are
   * byte-identical, so a peer has no way to tell "this is a fresh ask"
   * apart from "this is the self-intro leading in your own reply to what
   * I just sent you." Two symmetric peers, each reactively replying (with
   * its own self-intro + announcements) to every self-intro-shaped frame
   * it sees, would otherwise volley genuine replies back and forth
   * forever — each one's reply looks exactly like a fresh ask to the
   * other. Real devices don't seem to have this problem (their dialer and
   * acceptor roles appear to run different code paths entirely, rather
   * than reacting symmetrically the way this class does), but this
   * library's own two instances talking to each other would, absent
   * this. A short time-based debounce breaks the loop without needing to
   * solve the underlying ambiguity — a self-intro-shaped frame arriving
   * within `announceDebounceMs` of our own last announce is treated as
   * the other side's reply to that announce, not a fresh ask; anything
   * spaced further apart still gets a real reply.
   */
  constructor(
    connection: FrameConnection<DirectoryMessage>,
    ourDeviceId: DeviceId,
    registry: ServiceRegistry = new ServiceRegistry(),
    announceDebounceMs = 1000,
  ) {
    super();
    this.connection = connection;
    this.ourDeviceId = ourDeviceId;
    this.registry = registry;
    this.announceDebounceMs = announceDebounceMs;

    this.connection.on('frame', (message) => {
      if (message.kind === 'announcement') {
        this.resetRemoteRegistryOnce(message.announcement.deviceId);
        this.announced.set(message.announcement.serviceName, message.announcement);
        this.registry.register(message.announcement.deviceId, {
          serviceName: message.announcement.serviceName,
          port: message.announcement.port,
        });
        this.emit('service', message.announcement);
      } else if (message.kind === 'request') {
        this.resetRemoteRegistryOnce(message.deviceId);
        if (Date.now() - this.lastAnnouncedAt >= this.announceDebounceMs) {
          this.announceServices(this.registry.list(this.ourDeviceId));
        }
        this.emit('request', message.deviceId);
      } else {
        this.connection.send(
          encodeTimeAlivePing({
            subjectId: message.ping.subjectId,
            senderId: this.ourDeviceId,
            value: message.ping.value,
          }),
        );
        this.emit('timeAlive', message.ping);
      }
    });
    this.connection.on('close', () => this.emit('close'));
    this.connection.on('error', (error) => this.emit('error', error));

    this.requestServices();
  }

  /** Everything announced on this connection so far, keyed by service name. */
  get services(): ReadonlyMap<string, DirectoryServiceAnnouncement> {
    return this.announced;
  }

  get remoteAddress(): string | undefined {
    return this.connection.remoteAddress;
  }

  /**
   * Sends our bare self-introduction — the proactive half of the one
   * frame shape this protocol has (see `encodeDirectoryRequest`'s doc
   * comment); this is what makes a peer that hasn't heard from us yet
   * treat it as "they want my list" and reply. Called automatically on
   * construction; safe to call again.
   */
  requestServices(): void {
    this.connection.send(encodeDirectoryRequest(this.ourDeviceId));
  }

  /**
   * Sends our own self-introduction followed by our service list (the
   * reactive half of the same frame shape `requestServices` sends
   * proactively — see `encodeDirectoryRequest`'s doc comment). Called
   * automatically in reply to a peer's self-intro (subject to
   * `announceDebounceMs`, see the class doc); safe to call unprompted
   * too. Records when this happened either way, since that's what the
   * debounce is timed from.
   */
  announceServices(services: readonly RegisteredService[]): void {
    this.lastAnnouncedAt = Date.now();
    // Same wire shape as a request (type 0x02 + our id) — real captures
    // show a responder prefixing its announcements with exactly this.
    this.connection.send(encodeDirectoryRequest(this.ourDeviceId));
    for (const service of services) {
      this.connection.send(encodeServiceAnnouncement({ ...service, deviceId: this.ourDeviceId }));
    }
  }

  close(): void {
    this.connection.close();
  }

  /**
   * Wipes whatever this registry previously held for `deviceId`, once per
   * connection, the first time a message carrying that id arrives.
   *
   * A fresh Directory session is the only trustworthy signal we get that a
   * peer's announced service list is current — the peer may have power-
   * cycled and come back with different ports, and not every device sends
   * a Discovery `DISCOVERER_EXIT_` on its way out, so nothing upstream can
   * be relied on to have cleared stale entries already. Triggering on the
   * first message of *either* kind (not just `announcement`) also covers
   * the edge case of a peer that currently offers zero services: it still
   * sends the request-echo header real responders prefix their (possibly
   * empty) announcement with, so this still fires and correctly leaves the
   * registry empty rather than stuck on stale data.
   */
  private resetRemoteRegistryOnce(deviceId: DeviceId): void {
    if (this.hasResetRemoteRegistry) return;
    this.hasResetRemoteRegistry = true;
    this.registry.unregisterDevice(deviceId);
  }

  /** Dials out to a peer's Directory port and wraps the connection. */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    registry?: ServiceRegistry,
    announceDebounceMs?: number,
  ): Promise<DirectoryConnection> {
    const raw = await FrameConnection.connect(host, port, decodeDirectoryMessage);
    return new DirectoryConnection(raw, ourDeviceId, registry, announceDebounceMs);
  }
}

interface DirectoryServerEvents extends EventMap {
  connection: [DirectoryConnection];
  error: [Error];
}

/**
 * Accepts incoming Directory connections and wraps each one — the
 * responder half needed for peers that always expect to be the one
 * dialing out (e.g. the X1800, or software that deliberately uses a
 * near-zero DeviceId to win every initiator negotiation). Purely
 * transport: all Directory behavior lives in {@link DirectoryConnection}.
 */
export class DirectoryServer extends TypedEventEmitter<DirectoryServerEvents> {
  private readonly server: FrameServer<DirectoryMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
    private readonly announceDebounceMs?: number,
  ) {
    super();
    this.server = new FrameServer<DirectoryMessage>(decodeDirectoryMessage);
    this.server.on('connection', (raw) => {
      this.emit('connection', new DirectoryConnection(raw, this.ourDeviceId, this.registry, this.announceDebounceMs));
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /**
   * Starts listening and resolves with the bound port (pass 0 for an
   * OS-assigned ephemeral port). Registers Directory itself in the shared
   * registry under that port, so it shows up in our own service list like
   * any other service.
   */
  async listen(port = 0): Promise<number> {
    const boundPort = await this.server.listen(port);
    this.registry.register(this.ourDeviceId, { serviceName: DIRECTORY_SERVICE_NAME, port: boundPort });
    return boundPort;
  }

  close(): Promise<void> {
    this.registry.unregister(this.ourDeviceId, DIRECTORY_SERVICE_NAME);
    return this.server.close();
  }
}
