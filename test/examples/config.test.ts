import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, loadIgnoredSoftware } from '../../examples/config.js';
import { DeviceId } from '../../src/core/device-id.js';

const ENV_VARS = [
  'STAGELINQ_DEVICE_ID',
  'STAGELINQ_DEVICE_NAME',
  'STAGELINQ_SOFTWARE_NAME',
  'STAGELINQ_SOFTWARE_VERSION',
  'STAGELINQ_IGNORE_PEER_SOFTWARE',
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
    expect(config.softwareName).toBe('stagelinq-js');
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

  it('accepts a persisted device id with the top bit set (confirmed working against real hardware — see DeviceId\'s class doc)', () => {
    const explicitId = 'ffff0000-0000-0000-8000-00b4be19a3d1';
    writeFileSync(envPath, `STAGELINQ_DEVICE_ID=${explicitId}\n`);

    const config = loadConfig({ envPath });
    expect(config.deviceId.toUuid()).toBe(explicitId);
  });

  describe('deviceIdTier', () => {
    it('defaults to a mid-tier id when unset', () => {
      const config = loadConfig({ envPath });
      expect(config.deviceId.toBuffer().subarray(0, 6)).not.toEqual(Buffer.alloc(6, 0xff));
      expect(config.deviceId.toBuffer().subarray(0, 6)).not.toEqual(Buffer.alloc(6, 0x00));
    });

    it('generates a high-tier id when requested', () => {
      const config = loadConfig({ envPath, deviceIdTier: 'high' });
      expect(config.deviceId.toBuffer().subarray(0, 6)).toEqual(Buffer.alloc(6, 0xff));
    });

    it('generates a low-tier id when requested', () => {
      const config = loadConfig({ envPath, deviceIdTier: 'low' });
      expect(config.deviceId.toBuffer().subarray(0, 6)).toEqual(Buffer.alloc(6, 0x00));
    });

    it('has no effect once a device id is already configured', () => {
      const explicitId = DeviceId.random('low');
      writeFileSync(envPath, `STAGELINQ_DEVICE_ID=${explicitId.toUuid()}\n`);

      const config = loadConfig({ envPath, deviceIdTier: 'high' });
      expect(config.deviceId.equals(explicitId)).toBe(true);
    });
  });
});

describe('loadIgnoredSoftware', () => {
  it('returns an empty set when unset anywhere', () => {
    expect(loadIgnoredSoftware({ envPath })).toEqual(new Set());
  });

  it('returns an empty set when set to an empty string', () => {
    expect(loadIgnoredSoftware({ override: '' })).toEqual(new Set());
  });

  it('parses a single software name', () => {
    expect(loadIgnoredSoftware({ override: 'OfflineAnalyzer' })).toEqual(new Set(['OfflineAnalyzer']));
  });

  it('parses multiple comma-separated software names, trimming whitespace around each', () => {
    expect(loadIgnoredSoftware({ override: 'OfflineAnalyzer, JM08 ,  JP13' })).toEqual(new Set(['OfflineAnalyzer', 'JM08', 'JP13']));
  });

  it('drops empty entries from stray/trailing commas', () => {
    expect(loadIgnoredSoftware({ override: 'OfflineAnalyzer,,JM08,' })).toEqual(new Set(['OfflineAnalyzer', 'JM08']));
  });

  it('reads from the .env file, same as loadConfig() does for its own keys', () => {
    writeFileSync(envPath, 'STAGELINQ_IGNORE_PEER_SOFTWARE=OfflineAnalyzer,JM08\n');
    expect(loadIgnoredSoftware({ envPath })).toEqual(new Set(['OfflineAnalyzer', 'JM08']));
  });

  it('lets a real process.env var override the .env file', () => {
    writeFileSync(envPath, 'STAGELINQ_IGNORE_PEER_SOFTWARE=FromFile\n');
    process.env.STAGELINQ_IGNORE_PEER_SOFTWARE = 'FromProcessEnv';
    expect(loadIgnoredSoftware({ envPath })).toEqual(new Set(['FromProcessEnv']));
  });

  it('lets an explicit override win over process.env and the file', () => {
    writeFileSync(envPath, 'STAGELINQ_IGNORE_PEER_SOFTWARE=FromFile\n');
    process.env.STAGELINQ_IGNORE_PEER_SOFTWARE = 'FromProcessEnv';
    expect(loadIgnoredSoftware({ envPath, override: 'FromOverride' })).toEqual(new Set(['FromOverride']));
  });

  it('does not persist anything or write to the .env file', () => {
    loadIgnoredSoftware({ envPath, override: 'OfflineAnalyzer' });
    expect(() => readFileSync(envPath, 'utf8')).toThrow();
  });
});
