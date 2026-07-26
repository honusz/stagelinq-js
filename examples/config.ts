/**
 * Loads (and persists) this peer's identity from `.env`/`process.env` —
 * moved here from `src/core` on purpose: this was the one place the core
 * library touched the filesystem at all, and `Peer.config` deciding how
 * to load/persist a device identity isn't really a protocol-library
 * concern — it's an application policy choice (a real application might
 * load it from a database, a different file format, a hardcoded
 * per-deployment value, or generate a fresh one every run). `Peer` itself
 * now just requires a `StageLinqConfig` to be handed to it (see
 * `src/peer.ts`) and does nothing further with it; this module is that
 * policy choice made concretely for these example scripts specifically.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceId, type DeviceIdTier } from '../src/core/device-id.js';
import type { StageLinqConfig } from '../src/peer.js';
import { appendEnvLine, parseEnvFile } from './env-file.js';

const ENV_KEYS = {
  deviceId: 'STAGELINQ_DEVICE_ID',
  deviceName: 'STAGELINQ_DEVICE_NAME',
  softwareName: 'STAGELINQ_SOFTWARE_NAME',
  softwareVersion: 'STAGELINQ_SOFTWARE_VERSION',
} as const satisfies Record<string, string>;

const IGNORE_SOFTWARE_ENV_KEY = 'STAGELINQ_IGNORE_PEER_SOFTWARE';

type ConfigKey = keyof typeof ENV_KEYS;

export interface LoadConfigOptions {
  /** Path to the .env file. Defaults to `.env` in the current working directory. */
  envPath?: string;
  /** Bypasses process.env and the .env file for the given keys — mainly for tests. */
  overrides?: Partial<Record<ConfigKey, string>>;
  /**
   * Which `DeviceId` tier (see `src/core/device-id.ts`) to generate *if*
   * no device id is already configured anywhere. Defaults to `'mid'`, an
   * ordinary per-unit random id — pass `'high'`/`'low'` if this example
   * needs to always be dialed, or always dial out, rather than leaving
   * that to chance. Has no effect once a device id exists (in
   * `overrides`, `process.env`, or the `.env` file) — that value is
   * always used as-is, whatever its shape. To hardcode a specific id
   * instead of generating one at all, skip this and set
   * `STAGELINQ_DEVICE_ID` directly (in `.env`, `process.env`, or
   * `overrides.deviceId`).
   */
  deviceIdTier?: DeviceIdTier;
}

function readOwnPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const packageJsonPath = join(here, '..', 'package.json');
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
 * and in net:// paths. If it isn't set anywhere, one is generated here
 * (see `deviceIdTier` on `LoadConfigOptions` to pick which kind) and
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
  } else {
    deviceId = DeviceId.random(options.deviceIdTier ?? 'mid');
    writeFileSync(envPath, appendEnvLine(fileContents, ENV_KEYS.deviceId, deviceId.toUuid()), 'utf8');
  }

  return {
    deviceId,
    deviceName: resolve('deviceName') ?? hostname(),
    softwareName: resolve('softwareName') ?? 'stagelinq-js',
    softwareVersion: resolve('softwareVersion') ?? readOwnPackageVersion(),
  };
}

export interface LoadIgnoredSoftwareOptions {
  /** Path to the .env file. Defaults to `.env` in the current working directory — the same file `loadConfig()` reads. */
  envPath?: string;
  /** Bypasses process.env and the .env file entirely — mainly for tests. */
  override?: string;
}

/**
 * Parses `STAGELINQ_IGNORE_PEER_SOFTWARE` (comma-separated `softwareName`
 * values, e.g. `"OfflineAnalyzer,JM08"`) into a set for `examples/shared.ts`'s
 * `makeShouldDialPeer()`/`closeIgnoredAcceptedConnections()` — a debugging
 * aid for these example scripts, not a `Peer` option (see `Peer`'s class doc
 * for why that behavior doesn't live on `Peer` itself) — in the same
 * `override` → `process.env` → `.env` file priority order `loadConfig()`
 * uses for everything it resolves. Unlike `loadConfig()`, there's nothing
 * here to generate or persist across runs — this only ever reads, never
 * writes.
 */
export function loadIgnoredSoftware(options: LoadIgnoredSoftwareOptions = {}): Set<string> {
  const envPath = options.envPath ?? join(process.cwd(), '.env');
  const fileContents = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const fileValues = parseEnvFile(fileContents);

  const raw = options.override ?? process.env[IGNORE_SOFTWARE_ENV_KEY] ?? fileValues[IGNORE_SOFTWARE_ENV_KEY];
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0),
  );
}
