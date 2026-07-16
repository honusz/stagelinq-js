import type { DeviceId } from './device-id.js';

/** The minimal shape `connectToPeer` needs from an accepted connection: enough to match it back to the peer that opened it. */
export interface AcceptedConnection {
  readonly remoteAddress: string | undefined;
}

/** The minimal shape `connectToPeer` needs from a server: something that emits `connection` events, same as `FrameServer` and every service Server built on it (`DirectoryServer`, `StateMapServer`, ...). */
export interface ConnectionSource<TConnection extends AcceptedConnection> {
  on(event: 'connection', listener: (connection: TConnection) => void): unknown;
  off(event: 'connection', listener: (connection: TConnection) => void): unknown;
}

/** Thrown by `connectToPeer` when we're meant to be the passive side and the peer never dials in before `timeoutMs` elapses. */
export class PeerNeverConnectedError extends Error {
  constructor(address: string, timeoutMs: number) {
    super(`Timed out after ${timeoutMs}ms waiting for ${address} to connect to us`);
  }
}

/**
 * Decides which side of a connection we are, per the protocol's DeviceId-
 * based convention (see `DeviceId.initiatesConnectionTo`), and calls
 * whichever of `dial`/`waitForInbound` that implies — then resolves with a
 * connected, identified `TConnection` either way. Which TCP direction
 * actually happened is meant to be transparent to the caller: Directory
 * already behaves this way in every real capture we've checked (both
 * sides send their own `ServicesRequest` regardless of who dialed), and
 * there's no reason a future service's connection-establishment should
 * look any different to application code.
 *
 * This is intentionally service-agnostic — it knows nothing about
 * Directory, StateMap, or any other service's protocol, only that each
 * closure resolves to a connected `TConnection`. The same helper works
 * for any service's Connection/Server pair. Build `waitForInbound` with
 * {@link waitForConnectionFrom} against that service's own Server.
 *
 * (`dial` and `waitForInbound` are deliberately both plain
 * `() => Promise<TConnection>` closures, not `dial` plus a raw server
 * object: TypeScript can't reliably infer `TConnection` back out of a
 * generic server/event-emitter parameter, so passing one directly here
 * would silently widen every caller's connection type to
 * `AcceptedConnection`. Two same-shaped closures infer correctly instead.)
 */
export async function connectToPeer<TConnection>(
  peerDeviceId: DeviceId,
  ourDeviceId: DeviceId,
  dial: () => Promise<TConnection>,
  waitForInbound: () => Promise<TConnection>,
): Promise<TConnection> {
  return ourDeviceId.initiatesConnectionTo(peerDeviceId) ? dial() : waitForInbound();
}

/**
 * Resolves once a connection matching `address` arrives on `server`, or
 * rejects with {@link PeerNeverConnectedError} after `timeoutMs`. Give
 * this an explicit type argument at the call site (e.g.
 * `waitForConnectionFrom<DirectoryConnection>(directoryServer, peer.address)`) —
 * see the note on `connectToPeer` for why it can't be inferred.
 */
export function waitForConnectionFrom<TConnection extends AcceptedConnection>(
  server: ConnectionSource<TConnection>,
  address: string,
  timeoutMs = 5000,
): Promise<TConnection> {
  return new Promise((resolve, reject) => {
    const onConnection = (connection: TConnection): void => {
      if (connection.remoteAddress !== address) return;
      cleanup();
      resolve(connection);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new PeerNeverConnectedError(address, timeoutMs));
    }, timeoutMs);
    const cleanup = (): void => {
      server.off('connection', onConnection);
      clearTimeout(timer);
    };
    server.on('connection', onConnection);
  });
}
