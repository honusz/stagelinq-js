import { describe, expect, it } from 'vitest';
import { appendEnvLine, parseEnvFile } from '../../examples/env-file.js';

describe('parseEnvFile', () => {
  it('parses simple KEY=VALUE lines', () => {
    expect(parseEnvFile('FOO=bar\nBAZ=qux')).toEqual({ FOO: 'bar', BAZ: 'qux' });
  });

  it('ignores blank lines and comments', () => {
    const contents = ['# a comment', '', 'FOO=bar', '  # indented comment', 'BAZ=qux', ''].join('\n');
    expect(parseEnvFile(contents)).toEqual({ FOO: 'bar', BAZ: 'qux' });
  });

  it('trims whitespace around keys and values', () => {
    expect(parseEnvFile('  FOO  =  bar  ')).toEqual({ FOO: 'bar' });
  });

  it('strips matching surrounding quotes', () => {
    expect(parseEnvFile(`FOO="bar"\nBAZ='qux'`)).toEqual({ FOO: 'bar', BAZ: 'qux' });
  });

  it('handles values containing an "=" character', () => {
    expect(parseEnvFile('FOO=bar=baz')).toEqual({ FOO: 'bar=baz' });
  });

  it('ignores lines with no "="', () => {
    expect(parseEnvFile('not a valid line\nFOO=bar')).toEqual({ FOO: 'bar' });
  });

  it('returns an empty object for empty input', () => {
    expect(parseEnvFile('')).toEqual({});
  });
});

describe('appendEnvLine', () => {
  it('appends to empty contents without a leading blank line', () => {
    expect(appendEnvLine('', 'FOO', 'bar')).toBe('FOO=bar\n');
  });

  it('adds a newline before appending if the file does not already end with one', () => {
    expect(appendEnvLine('EXISTING=1', 'FOO', 'bar')).toBe('EXISTING=1\nFOO=bar\n');
  });

  it('does not add a duplicate newline if the file already ends with one', () => {
    expect(appendEnvLine('EXISTING=1\n', 'FOO', 'bar')).toBe('EXISTING=1\nFOO=bar\n');
  });

  it('round-trips through parseEnvFile', () => {
    const contents = appendEnvLine('EXISTING=1\n', 'FOO', 'bar');
    expect(parseEnvFile(contents)).toEqual({ EXISTING: '1', FOO: 'bar' });
  });
});
