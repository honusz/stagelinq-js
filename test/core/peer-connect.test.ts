import { describe, expect, it, vi } from 'vitest';
import { DeviceId } from '../../src/core/device-id.js';
import {
  connectToPeer,
  waitForConnectionFrom,
  PeerNeverConnectedError,
  type ConnectionSource,
} from '../../src/core/peer-connect.js';

// Fixed, deterministic ids rather than DeviceId.random() + DeviceId.compare
// dances: LOW is numerically lower than HIGH, full stop, matching
// initiatesConnectionTo's own contract.
const LOW = DeviceId.fromUuid('00000000-0000-4000-8000-000000000001');
const HIGH = DeviceId.fromUuid('ffffffff-ffff-4000-8000-000000000001');

interface FakeConnection {
  readonly remoteAddress: string | undefined;
}

/** Minimal stand-in for a FrameServer-derived Server: just enough to drive `waitForConnectionFrom`. */
class FakeServer implements ConnectionSource<FakeConnection> {
  private readonly listeners = new Set<(connection: FakeConnection) => void>();

  on(_event: 'connection', listener: (connection: FakeConnection) => void): this {
    this.listeners.add(listener);
    return this;
  }

  off(_event: 'connection', listener: (connection: FakeConnection) => void): this {
    this.listeners.delete(listener);
    return this;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  accept(connection: FakeConnection): void {
    for (const listener of [...this.listeners]) listener(connection);
  }
}

describe('connectToPeer', () => {
  it('dials out when our id is the numerically lower one', async () => {
    const dial = vi.fn().mockResolvedValue({ remoteAddress: '10.0.0.1' } satisfies FakeConnection);
    const waitForInbound = vi.fn().mockResolvedValue({ remoteAddress: '10.0.0.1' } satisfies FakeConnection);

    const connection = await connectToPeer(HIGH, LOW, dial, waitForInbound);

    expect(dial).toHaveBeenCalledOnce();
    expect(waitForInbound).not.toHaveBeenCalled();
    expect(connection).toEqual({ remoteAddress: '10.0.0.1' });
  });

  it('waits for the peer to dial in when our id is the numerically higher one', async () => {
    const dial = vi.fn().mockResolvedValue({ remoteAddress: '10.0.0.1' } satisfies FakeConnection);
    const waitForInbound = vi.fn().mockResolvedValue({ remoteAddress: '10.0.0.1' } satisfies FakeConnection);

    const connection = await connectToPeer(LOW, HIGH, dial, waitForInbound);

    expect(waitForInbound).toHaveBeenCalledOnce();
    expect(dial).not.toHaveBeenCalled();
    expect(connection).toEqual({ remoteAddress: '10.0.0.1' });
  });

  it('propagates a dial failure without touching waitForInbound', async () => {
    const dial = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const waitForInbound = vi.fn();

    await expect(connectToPeer(HIGH, LOW, dial, waitForInbound)).rejects.toThrow('ECONNREFUSED');
    expect(waitForInbound).not.toHaveBeenCalled();
  });
});

describe('waitForConnectionFrom', () => {
  it('resolves with the connection matching the given address', async () => {
    const server = new FakeServer();
    const promise = waitForConnectionFrom<FakeConnection>(server, '10.0.0.5');

    server.accept({ remoteAddress: '10.0.0.5' });

    expect(await promise).toEqual({ remoteAddress: '10.0.0.5' });
  });

  it('ignores connections from a different address and keeps waiting', async () => {
    const server = new FakeServer();
    const promise = waitForConnectionFrom<FakeConnection>(server, '10.0.0.5');

    server.accept({ remoteAddress: '10.0.0.9' });
    server.accept({ remoteAddress: '10.0.0.5' });

    expect(await promise).toEqual({ remoteAddress: '10.0.0.5' });
  });

  it('removes its listener once resolved', async () => {
    const server = new FakeServer();
    const promise = waitForConnectionFrom<FakeConnection>(server, '10.0.0.5');
    expect(server.listenerCount).toBe(1);

    server.accept({ remoteAddress: '10.0.0.5' });
    await promise;

    expect(server.listenerCount).toBe(0);
  });

  it('rejects with PeerNeverConnectedError if nothing matches before the timeout', async () => {
    const server = new FakeServer();

    await expect(waitForConnectionFrom<FakeConnection>(server, '10.0.0.5', 20)).rejects.toThrow(
      PeerNeverConnectedError,
    );
    expect(server.listenerCount).toBe(0);
  });

  it('does not resolve or throw again if a matching connection arrives after already timing out', async () => {
    const server = new FakeServer();

    await expect(waitForConnectionFrom<FakeConnection>(server, '10.0.0.5', 20)).rejects.toThrow(
      PeerNeverConnectedError,
    );

    // No listener left to react to this — mainly asserting it doesn't throw.
    expect(() => server.accept({ remoteAddress: '10.0.0.5' })).not.toThrow();
  });
});
