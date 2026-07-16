/**
 * A StateMap value, converted from its wire JSON into a JS-native shape.
 *
 * The JSON payloads observed so far all carry a numeric `type` field, but
 * that number doesn't determine the JS shape on its own — several
 * different numbers (1, 2, 3) all carry a boolean under `state`, and (4, 8)
 * both carry a string under `string`. What actually determines the shape
 * is which key is present, and only four have been observed: `state`,
 * `string`, `value`, and `color`. Dispatching on the key rather than the
 * number means this stays correct (falling into `unknown` rather than
 * throwing or silently misclassifying) for any `type` number not yet seen
 * — of which there are confirmed gaps (5, 6, 7, 9, 11, 12, 13, 15 have
 * never shown up in a capture). The numeric `type` is still carried
 * through on every variant in case the finer distinction it encodes ever
 * turns out to matter to a caller.
 */
export type StateValue =
  | { kind: 'boolean'; value: boolean; type: number }
  | { kind: 'string'; value: string; type: number }
  | { kind: 'number'; value: number; type: number }
  | { kind: 'color'; value: string; type: number }
  | { kind: 'unknown'; type: number; raw: unknown };

/** Parses a StateMap response's raw JSON text into a {@link StateValue}. */
export function parseStateValue(json: string): StateValue {
  const parsed: unknown = JSON.parse(json);

  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'unknown', type: NaN, raw: parsed };
  }

  const record = parsed as Record<string, unknown>;
  const type = typeof record.type === 'number' ? record.type : NaN;

  if (typeof record.state === 'boolean') {
    return { kind: 'boolean', value: record.state, type };
  }
  if (typeof record.color === 'string') {
    return { kind: 'color', value: record.color, type };
  }
  if (typeof record.string === 'string') {
    return { kind: 'string', value: record.string, type };
  }
  if (typeof record.value === 'number') {
    return { kind: 'number', value: record.value, type };
  }

  return { kind: 'unknown', type, raw: parsed };
}
