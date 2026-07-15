/** A service we ourselves offer: its name and the port it's reachable on. */
export interface RegisteredService {
  serviceName: string;
  port: number;
}

/**
 * The shared table of services we currently offer.
 *
 * Decouples "who assembles the list of services we serve" from "who reads
 * it" — a service registers itself here when it starts listening, and
 * Directory (or anything else that needs to know) just reads whatever's
 * currently registered. Deliberately minimal: a static, synchronous table
 * is enough for now (nothing has needed to register/unregister at runtime
 * yet), so this is plain storage, not an event emitter.
 */
export class ServiceRegistry {
  private readonly services = new Map<string, RegisteredService>();

  register(service: RegisteredService): void {
    this.services.set(service.serviceName, service);
  }

  unregister(serviceName: string): void {
    this.services.delete(serviceName);
  }

  get(serviceName: string): RegisteredService | undefined {
    return this.services.get(serviceName);
  }

  has(serviceName: string): boolean {
    return this.services.has(serviceName);
  }

  list(): RegisteredService[] {
    return [...this.services.values()];
  }
}
