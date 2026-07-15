import type { DeviceId } from './device-id.js';

/** A service a device offers: its name and the port it's reachable on. */
export interface RegisteredService {
  serviceName: string;
  port: number;
}

/**
 * The shared table of services known on the network, keyed by device.
 *
 * Two things populate this: a service registers itself under our own
 * DeviceId when it starts listening (so Directory can tell peers what we
 * offer — see `DirectoryServer.listen`), and `DirectoryConnection` mirrors
 * in whatever a peer announces about itself under *their* DeviceId. That
 * makes this the one place anything in the app — a future StateMap client
 * wanting peer X's FileTransfer port, say — can look a service up without
 * needing a reference to whichever connection first learned it.
 *
 * Deliberately dumb storage: no expiry, no validation, no notion of
 * "stale." `unregisterDevice` exists so a consumer can forget everything
 * about a device at once (e.g. on a Discovery `DISCOVERER_EXIT_`), but
 * deciding when that's warranted is a consumer's job, not this class's.
 */
export class ServiceRegistry {
  private readonly byDevice = new Map<string, Map<string, RegisteredService>>();

  register(deviceId: DeviceId, service: RegisteredService): void {
    const key = deviceId.toUuid();
    let services = this.byDevice.get(key);
    if (!services) {
      services = new Map();
      this.byDevice.set(key, services);
    }
    services.set(service.serviceName, service);
  }

  unregister(deviceId: DeviceId, serviceName: string): void {
    this.byDevice.get(deviceId.toUuid())?.delete(serviceName);
  }

  /** Forgets every service known for a device at once. */
  unregisterDevice(deviceId: DeviceId): void {
    this.byDevice.delete(deviceId.toUuid());
  }

  get(deviceId: DeviceId, serviceName: string): RegisteredService | undefined {
    return this.byDevice.get(deviceId.toUuid())?.get(serviceName);
  }

  has(deviceId: DeviceId, serviceName: string): boolean {
    return this.byDevice.get(deviceId.toUuid())?.has(serviceName) ?? false;
  }

  list(deviceId: DeviceId): RegisteredService[] {
    return [...(this.byDevice.get(deviceId.toUuid())?.values() ?? [])];
  }
}
