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
  /** Requests a peer's service list; also prefixes that peer's reply. */
  ServicesRequest: 0x00000002,
  /** Announces a single service, in a services response or a subscribe. */
  ServiceAnnouncement: 0x00000000,
} as const;

export type MessageType = (typeof MessageType)[keyof typeof MessageType];
