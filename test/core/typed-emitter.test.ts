import { describe, expect, it, vi } from 'vitest';
import { TypedEventEmitter, type EventMap } from '../../src/core/typed-emitter.js';

interface TestEvents extends EventMap {
  ping: [string];
  error: [Error];
}

class Emitter extends TypedEventEmitter<TestEvents> {
  fire<E extends keyof TestEvents & string>(event: E, ...args: TestEvents[E]): boolean {
    return this.emit(event, ...args);
  }
}

describe('TypedEventEmitter', () => {
  it('delivers events to a registered listener', () => {
    const emitter = new Emitter();
    const listener = vi.fn();
    emitter.on('ping', listener);
    emitter.fire('ping', 'hello');
    expect(listener).toHaveBeenCalledWith('hello');
  });

  it('delivers to multiple listeners on the same event', () => {
    const emitter = new Emitter();
    const a = vi.fn();
    const b = vi.fn();
    emitter.on('ping', a).on('ping', b);
    emitter.fire('ping', 'hi');
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });

  it('once() only fires a single time', () => {
    const emitter = new Emitter();
    const listener = vi.fn();
    emitter.once('ping', listener);
    emitter.fire('ping', 'first');
    emitter.fire('ping', 'second');
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith('first');
  });

  it('off() removes a listener', () => {
    const emitter = new Emitter();
    const listener = vi.fn();
    emitter.on('ping', listener);
    emitter.off('ping', listener);
    emitter.fire('ping', 'hello');
    expect(listener).not.toHaveBeenCalled();
  });

  it('listenerCount reflects current registrations', () => {
    const emitter = new Emitter();
    const listener = (): void => {};
    expect(emitter.listenerCount('ping')).toBe(0);
    emitter.on('ping', listener);
    expect(emitter.listenerCount('ping')).toBe(1);
    emitter.off('ping', listener);
    expect(emitter.listenerCount('ping')).toBe(0);
  });

  it('emit returns whether anyone was listening', () => {
    const emitter = new Emitter();
    expect(emitter.fire('ping', 'nobody home')).toBe(false);
    emitter.on('ping', () => {});
    expect(emitter.fire('ping', 'somebody home')).toBe(true);
  });

  it('never throws when an "error" event has no listener (regression: node:events crashes on this)', () => {
    const emitter = new Emitter();
    expect(() => emitter.fire('error', new Error('boom'))).not.toThrow();
    expect(emitter.fire('error', new Error('boom'))).toBe(false);
  });

  it('still delivers "error" events normally once someone is listening', () => {
    const emitter = new Emitter();
    const listener = vi.fn();
    emitter.on('error', listener);
    const error = new Error('boom');
    emitter.fire('error', error);
    expect(listener).toHaveBeenCalledWith(error);
  });

  it('lets a listener safely unsubscribe itself mid-emit', () => {
    const emitter = new Emitter();
    const self: (value: string) => void = (value) => {
      emitter.off('ping', self);
      calls.push(value);
    };
    const calls: string[] = [];
    emitter.on('ping', self);
    emitter.fire('ping', 'a');
    emitter.fire('ping', 'b');
    expect(calls).toEqual(['a']);
  });
});
