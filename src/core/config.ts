import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceId } from './device-id.js';
import { appendEnvLine, parseEnvFile } from './env-file.js';

const ENV_KEYS = {
  deviceId: 'STAGELINQ_DEVICE_ID',
  deviceName: 'STAGELINQ_DEVICE_NAME',
  softwareName: 'STAGELINQ_SOFTWARE_NAME',
  softwareVersion: 'STAGELINQ_SOFTWARE_VERSION',
} as const satisfies Record<string, string>;

type ConfigKey = keyof typeof ENV_KEYS;

/** Identity and discovery metadata this peer presents to the network. */
export interface StageLinqConfig {
  /** This device's persistent identity. Generated once, then reused forever. */
  deviceId: DeviceId;
  deviceName: string;
  softwareName: string;
  softwareVersion: string;
}

export interface LoadConfigOptions {
  /** Path to the .env file. Defaults to `.env` in the current working directory. */
  envPath?: string;
  /** Bypasses process.env and the .env file for the given keys — mainly for tests. */
  overrides?: Partial<Record<ConfigKey, string>>;
}

function readOwnPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const packageJsonPath = join(here, '..', '..', 'package.json');
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Loads this peer's identity/config, in priority order: explicit
 * `overrides`, then real process env vars, then the .env file, then
 * built-in defaults.
 *
 * `deviceId` is the one value that must be *stable* across runs — it's
 * this device's persistent identity, reused verbatim in discovery frames
 * and in net:// paths. If it isn't set anywhere, one is generated here and
 * appended to the .env file so future runs of this same install reuse it.
 */
export function loadConfig(options: LoadConfigOptions = {}): StageLinqConfig {
  const envPath = options.envPath ?? join(process.cwd(), '.env');
  const overrides = options.overrides ?? {};

  const fileContents = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const fileValues = parseEnvFile(fileContents);

  const resolve = (key: ConfigKey): string | undefined =>
    overrides[key] ?? process.env[ENV_KEYS[key]] ?? fileValues[ENV_KEYS[key]];

  let deviceId: DeviceId;
  const deviceIdValue = resolve('deviceId');
  if (deviceIdValue !== undefined) {
    deviceId = DeviceId.fromUuid(deviceIdValue);
    if (!deviceId.hasValidTopBit()) {
      // Was persisted before this was understood/fixed — real devices
      // silently reset Directory connections opened with an id like this.
      console.warn(
        `[node-stagelinq] ${ENV_KEYS.deviceId} in ${envPath} has an invalid top bit and will be rejected by ` +
          'real devices. Delete that line and rerun to generate a valid one.',
      );
    }
  } else {
    deviceId = DeviceId.random();
    writeFileSync(envPath, appendEnvLine(fileContents, ENV_KEYS.deviceId, deviceId.toUuid()), 'utf8');
  }

  return {
    deviceId,
    deviceName: resolve('deviceName') ?? hostname(),
    softwareName: resolve('softwareName') ?? 'node-stagelinq',
    softwareVersion: resolve('softwareVersion') ?? readOwnPackageVersion(),
  };
}
