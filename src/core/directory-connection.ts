import {
  decodeDirectoryMessage,
  encodeDirectoryRequest,
  encodeServiceAnnouncement,
  type DirectoryMessage,
  type DirectoryServiceAnnouncement,
} from './directory.js';
import type { DeviceId } from './device-id.js';
import { FrameConnection, FrameServer } from './frame-connection.js';
import { TypedEventEmitter, type EventMap } from './typed-emitter.js';

interface DirectoryConnectionEvents extends EventMap {
  /** Fired once per announced service, as each one arrives. */
  service: [DirectoryServiceAnnouncement];
  /** Fired when the peer asks us for our own service list (accept side). */
  request: [DeviceId];
  close: [];
  error: [Error];
}

/**
 * One live Directory exchange with a peer.
 *
 * Directory connections are observed to stay open indefinitely after the
 * initial exchange — there's no known reason for this (no observed case of
 * a peer pushing updated announcements later), but this mirrors real
 * behavior rather than inventing a "done" signal the protocol doesn't
 * actually provide. `services` reflects everything announced so far;
 * listen for `service` to react as they arrive instead of assuming a
 * fixed count or waiting for the connection to close.
 */
export class DirectoryConnection extends TypedEventEmitter<DirectoryConnectionEvents> {
  private readonly connection: FrameConnection<DirectoryMessage>;
  private readonly announced = new Map<string, DirectoryServiceAnnouncement>();

  constructor(connection: FrameConnection<DirectoryMessage>) {
    super();
    this.connection = connection;
    this.connection.on('frame', (message) => {
      if (message.kind === 'announcement') {
        this.announced.set(message.announcement.serviceName, message.announcement);
        this.emit('service', message.announcement);
      } else {
        this.emit('request', message.deviceId);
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

  /** Asks the peer for its service list. */
  requestServices(ourDeviceId: DeviceId): void {
    this.connection.send(encodeDirectoryRequest(ourDeviceId));
  }

  /** Replies to a peer's request with our own service list. */
  announceServices(ourDeviceId: DeviceId, services: readonly Omit<DirectoryServiceAnnouncement, 'deviceId'>[]): void {
    // Same wire shape as a request (type 0x02 + our id) — real captures
    // show a responder prefixing its announcements with exactly this.
    this.connection.send(encodeDirectoryRequest(ourDeviceId));
    for (const service of services) {
      this.connection.send(encodeServiceAnnouncement({ ...service, deviceId: ourDeviceId }));
    }
  }

  close(): void {
    this.connection.close();
  }

  /** Dials out to a peer's Directory port and requests its service list. */
  static async connect(host: string, port: number, ourDeviceId: DeviceId): Promise<DirectoryConnection> {
    const raw = await FrameConnection.connect(host, port, decodeDirectoryMessage);
    const connection = new DirectoryConnection(raw);
    connection.requestServices(ourDeviceId);
    return connection;
  }
}

interface DirectoryServerEvents extends EventMap {
  connection: [DirectoryConnection];
  error: [Error];
}

/**
 * Accepts incoming Directory connections and replies with our own service
 * list — the responder half needed for peers that always expect to be the
 * one dialing out (e.g. the X1800, or software that deliberately uses a
 * near-zero DeviceId to win every initiator negotiation).
 */
export class DirectoryServer extends TypedEventEmitter<DirectoryServerEvents> {
  private readonly server: FrameServer<DirectoryMessage>;

  constructor(
    private readonly ourDeviceId: DeviceId,
    private readonly getServices: () => readonly Omit<DirectoryServiceAnnouncement, 'deviceId'>[],
  ) {
    super();
    this.server = new FrameServer<DirectoryMessage>(decodeDirectoryMessage);
    this.server.on('connection', (raw) => {
      const connection = new DirectoryConnection(raw);
      connection.on('request', () => connection.announceServices(this.ourDeviceId, this.getServices()));
      this.emit('connection', connection);
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /** Starts listening and resolves with the bound port (pass 0 for an OS-assigned ephemeral port). */
  listen(port = 0): Promise<number> {
    return this.server.listen(port);
  }

  close(): Promise<void> {
    return this.server.close();
  }
}
