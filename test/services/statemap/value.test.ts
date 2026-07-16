import { describe, expect, it } from 'vitest';
import { parseStateValue } from '../../../src/services/statemap/value.js';

// Samples below are drawn directly from a real player's state dump
// ("Player_States.txt") to make sure the shape-dispatch matches what
// devices actually send, not just a hand-picked example of each key.

describe('parseStateValue', () => {
  it('parses a boolean-shaped value (type 1)', () => {
    expect(parseStateValue('{"state":false,"type":1}')).toEqual({ kind: 'boolean', value: false, type: 1 });
  });

  it('parses a boolean-shaped value under a different type number (type 2)', () => {
    // /Engine/Deck1/Track/Bleep — same "state" key as type 1, different
    // number. The point of dispatching on the key: this still comes out
    // as a boolean without needing to know what "2" specifically means.
    expect(parseStateValue('{"state":false,"type":2}')).toEqual({ kind: 'boolean', value: false, type: 2 });
  });

  it('parses a boolean-shaped value under yet another type number (type 3)', () => {
    expect(parseStateValue('{"state":true,"type":3}')).toEqual({ kind: 'boolean', value: true, type: 3 });
  });

  it('parses a string-shaped value (type 4, an enum-like string)', () => {
    expect(parseStateValue('{"string":"Beat","type":4}')).toEqual({ kind: 'string', value: 'Beat', type: 4 });
  });

  it('parses a string-shaped value under a different type number (type 8)', () => {
    expect(parseStateValue('{"string":"WAKE AND BREAK (Original Mix)","type":8}')).toEqual({
      kind: 'string',
      value: 'WAKE AND BREAK (Original Mix)',
      type: 8,
    });
  });

  it('parses a number-shaped value (type 10, an integer)', () => {
    expect(parseStateValue('{"type":10,"value":2}')).toEqual({ kind: 'number', value: 2, type: 10 });
  });

  it('parses a number-shaped value with a long fractional part (type 14)', () => {
    expect(parseStateValue('{"type":14,"value":8002321.839100265}')).toEqual({
      kind: 'number',
      value: 8002321.839100265,
      type: 14,
    });
  });

  it('parses a number-shaped value (type 0, master tempo)', () => {
    expect(parseStateValue('{"type":0,"value":134}')).toEqual({ kind: 'number', value: 134, type: 0 });
  });

  it('parses a color-shaped value (type 16)', () => {
    expect(parseStateValue('{"color":"#fff9ce19","type":16}')).toEqual({
      kind: 'color',
      value: '#fff9ce19',
      type: 16,
    });
  });

  it('falls back to unknown for a type number with no recognized key, rather than throwing', () => {
    const result = parseStateValue('{"blob":"whatever","type":99}');
    expect(result).toEqual({ kind: 'unknown', type: 99, raw: { blob: 'whatever', type: 99 } });
  });

  it('falls back to unknown for JSON that is not an object at all', () => {
    expect(parseStateValue('42')).toEqual({ kind: 'unknown', type: NaN, raw: 42 });
    expect(parseStateValue('null')).toEqual({ kind: 'unknown', type: NaN, raw: null });
  });

  it('falls back to unknown, with type NaN, when the type field is missing', () => {
    const result = parseStateValue('{"state":true}');
    expect(result.type).toBeNaN();
  });
});
