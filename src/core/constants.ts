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
   * `docs/PROTOCOL.md` ("There is no request/response pair") or
   * `encodeDirectoryRequest`'s doc comment for the full picture.
   */
  ServicesRequest: 0x00000002,
  /** Announces a single service, in a services response or a subscribe — also the shape every non-Directory service's connect handshake reuses, see `docs/PROTOCOL.md`. */
  ServiceAnnouncement: 0x00000000,
  /**
   * A fixed-size keepalive multiplexed onto an open Directory connection —
   * not a separate service. See `docs/PROTOCOL.md`'s "TimeAlive keepalive"
   * section. A reply is required to keep the connection alive (observed:
   * the mixer closes the connection without one).
   */
  TimeAlive: 0x00000001,
} as const;

export type MessageType = (typeof MessageType)[keyof typeof MessageType];
