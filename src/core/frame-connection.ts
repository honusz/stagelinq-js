import net from 'node:net';
import { FrameStream, type FrameDecoder } from './frame-stream.js';
import { TypedEventEmitter, type EventMap } from './typed-emitter.js';

interface FrameConnectionEvents<T> extends EventMap {
  frame: [T];
  close: [];
  error: [Error];
}

/**
 * Pairs a raw TCP socket with a {@link FrameStream}, so every TCP-based
 * service (Directory, StateMap, FileTransfer, BeatInfo, ...) gets the same
 * "write encoded frames out, receive decoded frames in, don't worry about
 * partial or coalesced reads" behavior over its own connection — whether
 * that connection was dialed out or accepted. A decode error (a real
 * protocol violation, not just an incomplete read — see {@link FrameStream})
 * emits `error` and tears the connection down rather than leaving it in an
 * unrecoverable, desynced state.
 */
export class FrameConnection<T> extends TypedEventEmitter<FrameConnectionEvents<T>> {
  private readonly socket: net.Socket;
  private readonly stream: FrameStream<T>;

  constructor(socket: net.Socket, decode: FrameDecoder<T>) {
    super();
    this.socket = socket;
    this.stream = new FrameStream(decode);

    this.socket.on('data', (chunk: Buffer) => {
      let frames: T[];
      try {
        frames = this.stream.push(chunk);
      } catch (error) {
        this.emit('error', error instanceof Error ? error : new Error(String(error)));
        this.socket.destroy();
        return;
      }
      for (const frame of frames) this.emit('frame', frame);
    });
    this.socket.on('close', () => this.emit('close'));
    this.socket.on('error', (error) => this.emit('error', error));
  }

  get remoteAddress(): string | undefined {
    return this.socket.remoteAddress;
  }

  get remotePort(): number | undefined {
    return this.socket.remotePort;
  }

  /** This end's own local port for this connection (e.g. needed to mirror what a real StateMap/BeatInfo dialer sends in its opening handshake). */
  get localPort(): number | undefined {
    return this.socket.localPort;
  }

  send(buffer: Buffer): void {
    this.socket.write(buffer);
  }

  /** Closes gracefully once any pending writes have flushed. */
  close(): void {
    this.socket.end();
  }

  /** Closes immediately, discarding any pending data. */
  destroy(): void {
    this.socket.destroy();
  }

  /**
   * Dials out to a remote peer and wraps the resulting socket.
   *
   * `connectTimeoutMs`, if given, bounds only the connect *race* — nothing
   * past this method cares about it, and it's cleared the moment the
   * handshake completes, so it never becomes a general idle-connection
   * timeout (Directory connections in particular stay open indefinitely on
   * purpose — see `DirectoryConnection`'s class doc). Without this, a dial
   * against a port nothing is listening on anymore (e.g. a peer that
   * restarted with a new one) has to wait out the OS's own TCP connect
   * timeout, which can be dramatically longer than any real handshake ever
   * takes — confirmed against real hardware taking upwards of a minute
   * (see `docs/PROTOCOL.md`).
   */
  static async connect<T>(host: string, port: number, decode: FrameDecoder<T>, connectTimeoutMs?: number): Promise<FrameConnection<T>> {
    const socket = new net.Socket();
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        socket.removeListener('error', onError);
        socket.removeListener('timeout', onTimeout);
        socket.setTimeout(0);
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onTimeout = (): void => {
        cleanup();
        socket.destroy();
        const error = new Error(`connect ETIMEDOUT ${host}:${port}`);
        (error as NodeJS.ErrnoException).code = 'ETIMEDOUT';
        reject(error);
      };
      if (connectTimeoutMs !== undefined) socket.setTimeout(connectTimeoutMs, onTimeout);
      socket.once('error', onError);
      socket.connect(port, host, () => {
        cleanup();
        resolve();
      });
    });
    return new FrameConnection(socket, decode);
  }
}

interface FrameServerEvents<T> extends EventMap {
  connection: [FrameConnection<T>];
  error: [Error];
}

/** Accepts incoming TCP connections and wraps each as a {@link FrameConnection}. */
export class FrameServer<T> extends TypedEventEmitter<FrameServerEvents<T>> {
  private readonly server: net.Server;
  private readonly connections = new Set<FrameConnection<T>>();

  constructor(private readonly decode: FrameDecoder<T>) {
    super();
    this.server = net.createServer((socket) => {
      const connection = new FrameConnection(socket, this.decode);
      this.connections.add(connection);
      connection.on('close', () => this.connections.delete(connection));
      this.emit('connection', connection);
    });
    this.server.on('error', (error) => this.emit('error', error));
  }

  /** Starts listening and resolves with the bound port (pass 0 for an OS-assigned ephemeral port). */
  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      this.server.once('error', onError);
      this.server.listen(port, () => {
        this.server.removeListener('error', onError);
        resolve();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('FrameServer: server has no bound TCP address after listen()');
    }
    return address.port;
  }

  /**
   * Stops accepting new connections and closes every connection currently
   * accepted, rather than waiting indefinitely for each remote peer to
   * disconnect on its own first. Plain `net.Server.close()` only stops
   * accepting new connections — its callback doesn't fire until every
   * existing one has *also* ended, which never happens on its own if a
   * peer's process is gone, unreachable, or just never sends its own FIN;
   * confirmed as a real hang, not just theoretical, via `Peer.stop()`
   * blocking forever with a still-open dialed connection. Existing
   * connections are destroyed immediately (an abrupt RST, not a graceful
   * FIN) rather than given a chance to close on their own — the whole
   * point of this path is "actually stop soon," not "stop eventually."
   */
  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      for (const connection of this.connections) connection.destroy();
    });
  }
}
