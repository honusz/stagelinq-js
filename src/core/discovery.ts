import dgram from 'node:dgram';
import { ByteReader, ByteWriter } from './codec.js';
import { ConnectionType, DISCOVERY_MAGIC, DISCOVERY_PORT } from './constants.js';
import { DeviceId } from './device-id.js';
import { TypedEventEmitter, type EventMap } from './typed-emitter.js';

/** The fields we broadcast about ourselves in a discovery frame. */
export interface DiscoveryFrame {
  deviceId: DeviceId;
  deviceName: string;
  connectionType: ConnectionType;
  softwareName: string;
  softwareVersion: string;
  /** TCP port other peers should connect to for our service list. */
  servicePort: number;
}

/** A discovery frame as received from the network, plus where it came from. */
export interface DiscoveryPeer extends DiscoveryFrame {
  address: string;
}

/** Encodes a discovery frame to its wire representation. */
export function encodeDiscoveryFrame(frame: DiscoveryFrame): Buffer {
  return new ByteWriter()
    .writeAscii(DISCOVERY_MAGIC)
    .writeBytes(frame.deviceId.toBuffer())
    .writeNetworkString(frame.deviceName)
    .writeNetworkString(frame.connectionType)
    .writeNetworkString(frame.softwareName)
    .writeNetworkString(frame.softwareVersion)
    .writeUInt16(frame.servicePort)
    .toBuffer();
}

/**
 * Decodes a discovery frame off the wire. Returns `null` (rather than
 * throwing) for anything that isn't a well-formed discovery frame, since
 * this runs directly against unsolicited UDP broadcast traffic — malformed
 * or unrelated packets on this port are an expected occurrence, not a bug.
 */
export function decodeDiscoveryFrame(buffer: Buffer): DiscoveryFrame | null {
  try {
    const reader = new ByteReader(buffer);
    if (reader.readAscii(4) !== DISCOVERY_MAGIC) return null;

    return {
      deviceId: DeviceId.fromBuffer(reader.readBytes(16)),
      deviceName: reader.readNetworkString(),
      connectionType: reader.readNetworkString() as ConnectionType,
      softwareName: reader.readNetworkString(),
      softwareVersion: reader.readNetworkString(),
      servicePort: reader.readUInt16(),
    };
  } catch {
    return null;
  }
}

export interface DiscoveryOptions {
  deviceId: DeviceId;
  deviceName: string;
  softwareName: string;
  softwareVersion: string;
  servicePort: number;
  /** UDP port to bind for receiving. Defaults to the real StageLinq port (51337). */
  port?: number;
  /**
   * UDP port to send announce frames to. Defaults to `port` — on a real
   * network every peer binds and broadcasts to the same well-known port,
   * so this only needs to differ from `port` in same-host test setups
   * where multiple sockets can't usefully share one port.
   */
  destinationPort?: number;
  /** Destination address for announce frames. Defaults to the subnet broadcast address. */
  broadcastAddress?: string;
  /** Interval between repeated announce frames, in ms. Real devices use ~1000ms. */
  announceIntervalMs?: number;
}

type ResolvedDiscoveryOptions = Required<DiscoveryOptions>;

interface DiscoveryEvents extends EventMap {
  peer: [DiscoveryPeer];
  error: [Error];
}

/**
 * UDP discovery for StageLinq peers.
 *
 * `listen()` and `announce()` are deliberately separate: some applications
 * want to passively observe the network — see who's already there — before
 * ever broadcasting their own presence. Calling `announce()` without
 * `listen()` first still works (it binds a socket implicitly), but the two
 * are independent operations, not one combined "start".
 */
export class Discovery extends TypedEventEmitter<DiscoveryEvents> {
  private readonly options: ResolvedDiscoveryOptions;
  private socket: dgram.Socket | undefined;
  private announceTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: DiscoveryOptions) {
    super();
    const port = options.port ?? DISCOVERY_PORT;
    this.options = {
      broadcastAddress: '255.255.255.255',
      announceIntervalMs: 1000,
      ...options,
      port,
      destinationPort: options.destinationPort ?? port,
    };
  }

  /** Starts listening for discovery frames from other peers. Idempotent. */
  async listen(): Promise<void> {
    await this.ensureSocket();
  }

  /** Starts broadcasting our own presence periodically. Idempotent. */
  async announce(): Promise<void> {
    if (this.announceTimer) return;
    const socket = await this.ensureSocket();
    const send = (connectionType: ConnectionType): void => {
      this.sendFrame(socket, connectionType);
    };
    send(ConnectionType.Announce);
    this.announceTimer = setInterval(() => send(ConnectionType.Announce), this.options.announceIntervalMs);
  }

  /** Stops broadcasting and sends a best-effort goodbye frame. */
  stopAnnouncing(): void {
    if (!this.announceTimer) return;
    clearInterval(this.announceTimer);
    this.announceTimer = undefined;
    if (this.socket) this.sendFrame(this.socket, ConnectionType.Disconnect);
  }

  /**
   * Stops announcing (if active) and closes the underlying socket.
   *
   * Deliberately doesn't just call `stopAnnouncing()` then close: that
   * queues the goodbye frame's `socket.send()` and closes the socket in
   * the same tick, with nothing guaranteeing the OS has actually flushed
   * the packet before the socket goes away — confirmed as a real, silent
   * drop (not just theoretical) via a `Peer` test that closes one side
   * mid-connection and never sees the other side's `peer` event for it.
   * Waiting for `send()`'s own callback before closing fixes it.
   */
  async close(): Promise<void> {
    const socket = this.socket;
    if (socket && this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = undefined;
      await new Promise<void>((resolve) => {
        this.sendFrame(socket, ConnectionType.Disconnect, () => resolve());
      });
    }
    this.socket = undefined;
    if (!socket) return;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  private sendFrame(socket: dgram.Socket, connectionType: ConnectionType, callback?: () => void): void {
    const frame = encodeDiscoveryFrame({
      deviceId: this.options.deviceId,
      deviceName: this.options.deviceName,
      connectionType,
      softwareName: this.options.softwareName,
      softwareVersion: this.options.softwareVersion,
      servicePort: this.options.servicePort,
    });
    socket.send(frame, this.options.destinationPort, this.options.broadcastAddress, callback);
  }

  private async ensureSocket(): Promise<dgram.Socket> {
    if (this.socket) return this.socket;

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (message, remote) => {
      const frame = decodeDiscoveryFrame(message);
      if (!frame) return;
      if (frame.deviceId.equals(this.options.deviceId)) return; // ignore our own broadcasts
      const peer: DiscoveryPeer = { ...frame, address: remote.address };
      this.emit('peer', peer);
    });
    socket.on('error', (error) => this.emit('error', error));

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      socket.once('error', onError);
      socket.bind(this.options.port, () => {
        socket.removeListener('error', onError);
        socket.setBroadcast(true);
        resolve();
      });
    });

    this.socket = socket;
    return socket;
  }
}
