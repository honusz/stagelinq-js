/** Maps an event name to the tuple of argument types its listeners receive. */
export type EventMap = Record<string, unknown[]>;

/**
 * A thin, strongly-typed event emitter — deliberately *not* built on
 * Node's `EventEmitter`.
 *
 * Every service module needs typed events (a peer was discovered, a state
 * changed, a beat message arrived, ...). Composing over Node's
 * `EventEmitter` (rather than merging a typed interface into a subclass,
 * which `@typescript-eslint/no-unsafe-declaration-merging` flags for good
 * reason) was the original motivation for this class. But `EventEmitter`
 * has a second, sharper edge for a networked library like this one: it
 * special-cases the string `'error'` — if an `'error'` event is emitted
 * with no listener attached, it throws instead of dropping the event,
 * which crashes the whole process. That's reasonable for something like a
 * raw socket, but it's a bad default here: a DirectoryConnection or
 * FrameConnection can hit ECONNRESET/EPIPE/etc. as a routine, expected
 * event (a peer went offline, the network hiccuped) any time a consumer
 * forgets to attach an `'error'` listener. Implementing storage directly
 * on a `Map` sidesteps that special case entirely — every event, including
 * `'error'`, behaves the same way: no listeners means the event is
 * silently dropped, not a crash.
 */
export class TypedEventEmitter<Events extends EventMap> {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  on<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    this.bucket(event).add(listener as (...args: unknown[]) => void);
    return this;
  }

  once<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    const bucket = this.bucket(event);
    const wrapped = (...args: unknown[]): void => {
      bucket.delete(wrapped);
      (listener as (...args: unknown[]) => void)(...args);
    };
    bucket.add(wrapped);
    return this;
  }

  off<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    this.listeners.get(event)?.delete(listener as (...args: unknown[]) => void);
    return this;
  }

  listenerCount<E extends keyof Events & string>(event: E): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  protected emit<E extends keyof Events & string>(event: E, ...args: Events[E]): boolean {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.size === 0) return false;
    // Snapshot first: a listener may unsubscribe itself (`once`) or another
    // listener while we're iterating.
    for (const listener of [...bucket]) listener(...args);
    return true;
  }

  private bucket(event: string): Set<(...args: unknown[]) => void> {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    return set;
  }
}
