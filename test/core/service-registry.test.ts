import { describe, expect, it } from 'vitest';
import { DeviceId } from '../../src/core/device-id.js';
import { ServiceRegistry } from '../../src/core/service-registry.js';

describe('ServiceRegistry', () => {
  it('starts empty for any device', () => {
    const registry = new ServiceRegistry();
    expect(registry.list(DeviceId.random())).toEqual([]);
  });

  it('registers and lists services for a device', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 11111 });
    registry.register(deviceId, { serviceName: 'FileTransfer', port: 22222 });

    expect(registry.list(deviceId)).toEqual([
      { serviceName: 'StateMap', port: 11111 },
      { serviceName: 'FileTransfer', port: 22222 },
    ]);
  });

  it('keeps different devices\' services separate', () => {
    const registry = new ServiceRegistry();
    const deviceA = DeviceId.random();
    const deviceB = DeviceId.random();
    registry.register(deviceA, { serviceName: 'StateMap', port: 1 });
    registry.register(deviceB, { serviceName: 'StateMap', port: 2 });

    expect(registry.list(deviceA)).toEqual([{ serviceName: 'StateMap', port: 1 }]);
    expect(registry.list(deviceB)).toEqual([{ serviceName: 'StateMap', port: 2 }]);
  });

  it('gets a single service by device and name', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 11111 });

    expect(registry.get(deviceId, 'StateMap')).toEqual({ serviceName: 'StateMap', port: 11111 });
    expect(registry.get(deviceId, 'BeatInfo')).toBeUndefined();
    expect(registry.get(DeviceId.random(), 'StateMap')).toBeUndefined();
  });

  it('reports whether a service is registered for a device', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 11111 });

    expect(registry.has(deviceId, 'StateMap')).toBe(true);
    expect(registry.has(deviceId, 'BeatInfo')).toBe(false);
    expect(registry.has(DeviceId.random(), 'StateMap')).toBe(false);
  });

  it('re-registering the same service name for a device overwrites the previous entry', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 11111 });
    registry.register(deviceId, { serviceName: 'StateMap', port: 22222 });

    expect(registry.list(deviceId)).toEqual([{ serviceName: 'StateMap', port: 22222 }]);
  });

  it('unregisters a single service for a device', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 11111 });
    registry.register(deviceId, { serviceName: 'FileTransfer', port: 22222 });
    registry.unregister(deviceId, 'StateMap');

    expect(registry.list(deviceId)).toEqual([{ serviceName: 'FileTransfer', port: 22222 }]);
    expect(registry.has(deviceId, 'StateMap')).toBe(false);
  });

  it('unregistering an unknown service, or for an unknown device, is a no-op', () => {
    const registry = new ServiceRegistry();
    const deviceId = DeviceId.random();
    registry.register(deviceId, { serviceName: 'StateMap', port: 1 });

    expect(() => registry.unregister(deviceId, 'DoesNotExist')).not.toThrow();
    expect(() => registry.unregister(DeviceId.random(), 'StateMap')).not.toThrow();
    expect(registry.list(deviceId)).toEqual([{ serviceName: 'StateMap', port: 1 }]);
  });

  it('unregisterDevice forgets every service for that device at once', () => {
    const registry = new ServiceRegistry();
    const deviceA = DeviceId.random();
    const deviceB = DeviceId.random();
    registry.register(deviceA, { serviceName: 'StateMap', port: 1 });
    registry.register(deviceA, { serviceName: 'FileTransfer', port: 2 });
    registry.register(deviceB, { serviceName: 'StateMap', port: 3 });

    registry.unregisterDevice(deviceA);

    expect(registry.list(deviceA)).toEqual([]);
    expect(registry.list(deviceB)).toEqual([{ serviceName: 'StateMap', port: 3 }]);
  });

  it('unregisterDevice for an unknown device is a no-op', () => {
    const registry = new ServiceRegistry();
    expect(() => registry.unregisterDevice(DeviceId.random())).not.toThrow();
  });
});
