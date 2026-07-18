/** UDP port every StageLinq peer broadcasts discovery frames to. */
export const DISCOVERY_PORT = 51337;

/** 4-byte ASCII magic that opens every discovery frame. */
export const DISCOVERY_MAGIC = 'airD';

/** Connection-type strings carried in a discovery frame. */
export const ConnectionType = {
  /** Peer is present and ready to receive service requests. */
  Announce: 'DISCOVERER_HOWDY_',
  /** Peer is leaving the network. */
  Disconnect: 'DISCOVERER_EXIT_',
} as const;

export type ConnectionType = (typeof ConnectionType)[keyof typeof ConnectionType];

/** Message type tags used in service-request/announcement frames. */
export const MessageType = {
  /**
   * A bare self-introduction (deviceId only, no service entries) — the
   * same frame shape whether it's whoever dialed announcing themselves
   * first, or whoever's dialed leading in their own reply with it. See
   * `encodeDirectoryRequest`'s doc comment for the full picture; there
   * isn't a real request/response pair at the wire level, just this one
   * shape used proactively or reactively.
   */
  ServicesRequest: 0x00000002,
  /** Announces a single service, in a services response or a subscribe. */
  ServiceAnnouncement: 0x00000000,
  /**
   * A fixed-size keepalive multiplexed onto an open Directory connection —
   * not a separate service. Carries a device id introducing/echoing a
   * peer plus an 8-byte value of uncertain meaning (possibly an uptime or
   * tick counter); real devices echo that value back unchanged in their
   * reply (confirmed via capture) — a reply is required to keep the
   * connection alive either way (observed: the mixer closes the connection
   * without one).
   */
  TimeAlive: 0x00000001,
} as const;

export type MessageType = (typeof MessageType)[keyof typeof MessageType];
