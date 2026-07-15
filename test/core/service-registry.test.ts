import { describe, expect, it } from 'vitest';
import { ServiceRegistry } from '../../src/core/service-registry.js';

describe('ServiceRegistry', () => {
  it('starts empty', () => {
    const registry = new ServiceRegistry();
    expect(registry.list()).toEqual([]);
  });

  it('registers and lists services', () => {
    const registry = new ServiceRegistry();
    registry.register({ serviceName: 'StateMap', port: 11111 });
    registry.register({ serviceName: 'FileTransfer', port: 22222 });

    expect(registry.list()).toEqual([
      { serviceName: 'StateMap', port: 11111 },
      { serviceName: 'FileTransfer', port: 22222 },
    ]);
  });

  it('gets a single service by name', () => {
    const registry = new ServiceRegistry();
    registry.register({ serviceName: 'StateMap', port: 11111 });

    expect(registry.get('StateMap')).toEqual({ serviceName: 'StateMap', port: 11111 });
    expect(registry.get('BeatInfo')).toBeUndefined();
  });

  it('reports whether a service is registered', () => {
    const registry = new ServiceRegistry();
    registry.register({ serviceName: 'StateMap', port: 11111 });

    expect(registry.has('StateMap')).toBe(true);
    expect(registry.has('BeatInfo')).toBe(false);
  });

  it('re-registering the same service name overwrites the previous entry', () => {
    const registry = new ServiceRegistry();
    registry.register({ serviceName: 'StateMap', port: 11111 });
    registry.register({ serviceName: 'StateMap', port: 22222 });

    expect(registry.list()).toEqual([{ serviceName: 'StateMap', port: 22222 }]);
  });

  it('unregisters a service', () => {
    const registry = new ServiceRegistry();
    registry.register({ serviceName: 'StateMap', port: 11111 });
    registry.unregister('StateMap');

    expect(registry.list()).toEqual([]);
    expect(registry.has('StateMap')).toBe(false);
  });

  it('unregistering an unknown service is a no-op', () => {
    const registry = new ServiceRegistry();
    expect(() => registry.unregister('DoesNotExist')).not.toThrow();
  });
});
