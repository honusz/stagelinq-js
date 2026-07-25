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
  /**
   * Fired when the peer's bare self-introduction frame arrives — on the
   * accepted side this has usually already been auto-replied to with our
   * own self-intro + service list (see `announceDebounceMs`/`isPeerKnown`
   * on the constructor doc for the cases it isn't); on the dialing side
   * this fires too (it's the peer's reactive reply, indistinguishable on
   * the wire from a fresh ask — see the class doc) but is purely
   * informational, since a dialer never replies to anything.
   */
  request: [DeviceId];
  /** Fired after a TimeAlive keepalive has already been auto-replied to — purely for visibility. */
  timeAlive: [TimeAlivePing];
  close: [];
  error: [Error];
}

/**
 * Which side of the TCP connection an instance is playing. Never part of
 * the wire protocol itself (the frame shape is identical either way — see
 * the class doc) but needed here because the two roles behave
 * asymmetrically: confirmed against real hardware (`docs/PROTOCOL.md`,
 * "There is no request/response pair", and the no-Discovery-announce
 * capture referenced on `isPeerKnown` below), a dialer sends its bare
 * self-introduction proactively and then only ever *listens* — it never
 * reacts to anything arriving afterward by sending its own service list —
 * while an acceptor never speaks first, only reactively, the moment the
 * dialer's self-intro arrives. Set automatically by `connect()` (`'dial'`)
 * and `DirectoryServer` (`'accept'`); a `DirectoryConnection` built
 * directly defaults to `'accept'`, the more conservative of the two (never
 * speaks unprompted).
 */
export type DirectoryConnectionRole = 'dial' | 'accept';

/**
 * One live Directory exchange with a peer — the single place all of
 * Directory's protocol behavior lives, regardless of whether the
 * underlying connection was dialed out or accepted. There is no
 * client/server split in the frame *shape* itself (still one self-intro
 * frame doing double duty, per `encodeDirectoryRequest`'s doc comment),
 * but there is a real split in *behavior*, tracked by `role`: only the
 * accepted side ever reacts to an incoming self-intro-shaped frame by
 * replying with its own self-intro plus whatever `registry` currently
 * holds; the dialing side sends its own self-intro exactly once, right
 * after connecting (see `connect()`), and never again automatically. See
 * `docs/PROTOCOL.md` ("There is no request/response pair") for the full
 * derivation, including the confirmed, load-bearing consequence: a peer's
 * services can only ever be learned by dialing them, never by accepting
 * their connection, however long it's kept open — this class no longer
 * has both sides symmetrically learning each other's services on a single
 * connection the way it briefly did, since that behavior was never real
 * protocol behavior, just an artifact of both sides previously
 * self-introducing proactively. Same treatment as TimeAlive keepalives
 * already got — nothing outside this class has to know or care which side
 * initiated the TCP connection, beyond `role` itself. `FrameConnection.connect`/
 * `FrameServer` (dial vs accept) stay transport-only; this is the template
 * for how every other service (StateMap, FileTransfer, BeatInfo, ...)
 * should be structured too.
 *
 * `services` reflects everything announced so far; listen for `service`
 * to react as they arrive instead of assuming a fixed count or waiting
 * for the connection to close (Directory connections stay open
 * indefinitely — see `timeAlive`).
 */
export class DirectoryConnection extends TypedEventEmitter<DirectoryConnectionEvents> {
  private readonly connection: FrameConnection<DirectoryMessage>;
  private readonly ourDeviceId: DeviceId;
  private readonly registry: ServiceRegistry;
  private readonly announced = new Map<string, DirectoryServiceAnnouncement>();
  private readonly announceDebounceMs: number;
  private readonly role: DirectoryConnectionRole;
  private readonly isPeerKnown: ((deviceId: DeviceId) => boolean) | undefined;
  private hasResetRemoteRegistry = false;
  private lastAnnouncedAt = -Infinity;

  /**
   * `announceDebounceMs` guards against a self-inflicted ping-pong: a
   * self-intro-shaped frame is byte-identical whether it's a fresh ask or
   * the lead-in to a reply (see `docs/PROTOCOL.md`), so a peer has no
   * wire-level way to tell them apart. This mattered more before `role`
   * existed — with both sides reacting symmetrically, two instances of
   * this library talking to each other would volley genuine replies back
   * and forth forever, each one's reply looking exactly like a fresh ask
   * to the other. Now that only the accepted side ever reacts, a single
   * dialer talking to a single acceptor no longer needs it at all — but
   * it's kept as cheap defense against a peer (or application code) that
   * calls `requestServices()` more than once in quick succession, so
   * `announceServices()` doesn't fire a fresh reply for each one.
   *
   * `isPeerKnown`, checked only on the accepted side (`role === 'accept'`),
   * gates whether an incoming self-intro is replied to at all: confirmed
   * against real hardware (a device dialed before it's heard our own
   * Discovery announcement resets the connection outright rather than
   * replying — see `docs/PROTOCOL.md`), a peer we don't yet recognize via
   * Discovery gets the same treatment here — the connection is closed
   * without ever announcing anything back, rather than replying to a
   * dialer we can't yet vouch for. Left `undefined` (the default), every
   * self-intro gets a reply regardless of Discovery state, same as before
   * this gate existed.
   */
  constructor(
    connection: FrameConnection<DirectoryMessage>,
    ourDeviceId: DeviceId,
    registry: ServiceRegistry = new ServiceRegistry(),
    announceDebounceMs = 1000,
    role: DirectoryConnectionRole = 'accept',
    isPeerKnown?: (deviceId: DeviceId) => boolean,
  ) {
    super();
    this.connection = connection;
    this.ourDeviceId = ourDeviceId;
    this.registry = registry;
    this.announceDebounceMs = announceDebounceMs;
    this.role = role;
    this.isPeerKnown = isPeerKnown;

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
        if (this.role === 'accept' && this.isPeerKnown && !this.isPeerKnown(message.deviceId)) {
          // Matches confirmed real-hardware behavior for a dialer we
          // haven't yet heard announce itself via Discovery: no reply,
          // connection dropped — see this constructor's doc comment.
          this.close();
          return;
        }
        this.resetRemoteRegistryOnce(message.deviceId);
        if (this.role === 'accept' && Date.now() - this.lastAnnouncedAt >= this.announceDebounceMs) {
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
   * treat it as "they want my list" and reply — though only if they're
   * playing the accepted side of *their* connection to us (see `role`'s
   * doc comment); a peer already playing the dialer role never reacts to
   * this regardless. Called automatically once by `connect()`, right
   * after connecting; safe to call again, e.g. from an accepted
   * connection wanting to learn its peer's services too — see
   * `DirectoryServer`'s class doc for why that's not automatic.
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

  /**
   * Dials out to a peer's Directory port and wraps the connection, playing
   * the dialer role (see `role`'s doc comment) — sends our bare
   * self-introduction once, immediately, and never reacts to whatever
   * comes back by announcing anything of our own. `connectTimeoutMs`
   * bounds only the TCP connect itself — see `FrameConnection.connect`'s
   * doc comment.
   */
  static async connect(
    host: string,
    port: number,
    ourDeviceId: DeviceId,
    registry?: ServiceRegistry,
    announceDebounceMs?: number,
    connectTimeoutMs?: number,
  ): Promise<DirectoryConnection> {
    const raw = await FrameConnection.connect(host, port, decodeDirectoryMessage, connectTimeoutMs);
    const connection = new DirectoryConnection(raw, ourDeviceId, registry, announceDebounceMs, 'dial');
    connection.requestServices();
    return connection;
  }
}

interface DirectoryServerEvents extends EventMap {
  connection: [DirectoryConnection];
  error: [Error];
}

/**
 * Accepts incoming Directory connections and wraps each one, playing the
 * accepted role (see `DirectoryConnection`'s `role` doc comment) — the
 * responder half needed for peers that always expect to be the one
 * dialing out (e.g. the X1800, or software that deliberately uses a
 * near-zero DeviceId to win every initiator negotiation). Purely
 * transport plus role assignment: all Directory behavior lives in {@link
 * DirectoryConnection}.
 *
 * `isPeerKnown`, if supplied, is passed straight through to every accepted
 * `DirectoryConnection` — see that class's constructor doc for what it
 * gates. Note that an accepted connection never learns its peer's
 * services just by being accepted (real protocol behavior — see
 * `DirectoryConnection`'s class doc); an application that wants to know a
 * peer who dialed it can always dial that peer back, the same as any
 * other peer, e.g. via `getKnownPeer`'s address/port once identified.
 */
export class DirectoryServer extends TypedEventEmitter<DirectoryServerEvents> {
  private readonly server: FrameServer<DirectoryMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly registry: ServiceRegistry = new ServiceRegistry(),
    private readonly announceDebounceMs?: number,
    private readonly isPeerKnown?: (deviceId: DeviceId) => boolean,
  ) {
    super();
    this.server = new FrameServer<DirectoryMessage>(decodeDirectoryMessage);
    this.server.on('connection', (raw) => {
      this.emit(
        'connection',
        new DirectoryConnection(raw, this.ourDeviceId, this.registry, this.announceDebounceMs, 'accept', this.isPeerKnown),
      );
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
