import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/core/config.js';
import { DeviceId } from '../../src/core/device-id.js';

const ENV_VARS = [
  'STAGELINQ_DEVICE_ID',
  'STAGELINQ_DEVICE_NAME',
  'STAGELINQ_SOFTWARE_NAME',
  'STAGELINQ_SOFTWARE_VERSION',
] as const;

let dir: string;
let envPath: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stagelinq-config-test-'));
  envPath = join(dir, '.env');
  for (const key of ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_VARS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('loadConfig', () => {
  it('generates and persists a device id when none is configured anywhere', () => {
    const config = loadConfig({ envPath });
    expect(config.deviceId).toBeInstanceOf(DeviceId);

    const fileContents = readFileSync(envPath, 'utf8');
    expect(fileContents).toContain(`STAGELINQ_DEVICE_ID=${config.deviceId.toUuid()}`);
  });

  it('reuses the same device id on subsequent loads instead of regenerating it', () => {
    const first = loadConfig({ envPath });
    const second = loadConfig({ envPath });
    expect(second.deviceId.equals(first.deviceId)).toBe(true);

    const fileContents = readFileSync(envPath, 'utf8');
    const occurrences = fileContents.split('STAGELINQ_DEVICE_ID=').length - 1;
    expect(occurrences).toBe(1);
  });

  it('falls back to sensible defaults for device name, software name, and version', () => {
    const config = loadConfig({ envPath });
    expect(config.deviceName.length).toBeGreaterThan(0);
    expect(config.softwareName).toBe('node-stagelinq');
    expect(config.softwareVersion.length).toBeGreaterThan(0);
  });

  it('reads deviceName/softwareName/softwareVersion from the .env file', () => {
    loadConfig({ envPath }); // creates the file with a device id
    const existing = readFileSync(envPath, 'utf8');
    writeFileSync(
      envPath,
      `${existing}STAGELINQ_DEVICE_NAME=MyRig\nSTAGELINQ_SOFTWARE_NAME=CustomApp\nSTAGELINQ_SOFTWARE_VERSION=9.9.9\n`,
    );

    const config = loadConfig({ envPath });
    expect(config.deviceName).toBe('MyRig');
    expect(config.softwareName).toBe('CustomApp');
    expect(config.softwareVersion).toBe('9.9.9');
  });

  it('lets a real process.env var override the .env file', () => {
    loadConfig({ envPath });
    process.env.STAGELINQ_DEVICE_NAME = 'FromProcessEnv';
    const config = loadConfig({ envPath });
    expect(config.deviceName).toBe('FromProcessEnv');
  });

  it('lets explicit overrides win over process.env and the file', () => {
    process.env.STAGELINQ_DEVICE_NAME = 'FromProcessEnv';
    const config = loadConfig({ envPath, overrides: { deviceName: 'FromOverride' } });
    expect(config.deviceName).toBe('FromOverride');
  });

  it('accepts a pre-existing device id from the .env file as-is', () => {
    const explicitId = DeviceId.random();
    writeFileSync(envPath, `STAGELINQ_DEVICE_ID=${explicitId.toUuid()}\n`);

    const config = loadConfig({ envPath });
    expect(config.deviceId.equals(explicitId)).toBe(true);
  });

  it('warns when a persisted device id has an invalid top bit', () => {
    // Generated before DeviceId.random() clamped the top bit — real
    // devices silently ECONNRESET a Directory connection opened with one
    // of these, so loadConfig should flag it rather than load it quietly.
    writeFileSync(envPath, 'STAGELINQ_DEVICE_ID=80000000-0000-0000-8000-00b4be19a3d1\n');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = loadConfig({ envPath });

    expect(config.deviceId.hasValidTopBit()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('invalid top bit');
    warn.mockRestore();
  });

  it('does not warn for a valid persisted device id', () => {
    loadConfig({ envPath }); // generates a valid one and persists it
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    loadConfig({ envPath });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
