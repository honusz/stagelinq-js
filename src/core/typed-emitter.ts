import { EventEmitter } from 'node:events';

/** Maps an event name to the tuple of argument types its listeners receive. */
export type EventMap = Record<string, unknown[]>;

/**
 * A thin, strongly-typed wrapper around Node's `EventEmitter`.
 *
 * Every service module needs typed events (a peer was discovered, a state
 * changed, a beat message arrived, ...). The usual way to get that in
 * TypeScript — a class extending `EventEmitter` merged with an interface
 * of the same name declaring typed `on`/`once` overloads — is flagged by
 * `@typescript-eslint/no-unsafe-declaration-merging` for good reason: it
 * lets the interface half claim overloads the class never actually
 * implements. Composing over `EventEmitter` instead of merging into it
 * avoids that trap, and gives every service the same typed-event shape for
 * free.
 */
export class TypedEventEmitter<Events extends EventMap> {
  private readonly emitter = new EventEmitter();

  on<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  once<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off<E extends keyof Events & string>(event: E, listener: (...args: Events[E]) => void): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  listenerCount<E extends keyof Events & string>(event: E): number {
    return this.emitter.listenerCount(event);
  }

  protected emit<E extends keyof Events & string>(event: E, ...args: Events[E]): boolean {
    return this.emitter.emit(event, ...args);
  }
}
