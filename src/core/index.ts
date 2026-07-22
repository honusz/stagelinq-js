// Core primitives: wire codec, discovery, connection/role negotiation.
// No application state, no filesystem access — that's left to services and the app.

export * from './codec.js';
export * from './device-id.js';
export * from './constants.js';
export * from './typed-emitter.js';
export * from './discovery.js';
export * from './frame-stream.js';
export * from './frame-connection.js';
export * from './service-registry.js';
