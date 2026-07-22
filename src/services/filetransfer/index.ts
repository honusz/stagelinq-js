// FileTransfer: browsing, stat'ing, reading (and, less confidently, writing) files a peer exposes.
// Confirmed and live-tested end to end — see docs/PROTOCOL.md's "FileTransfer" section for what's settled.
// docs/FILETRANSFER_FINDINGS.md remains the detailed, capture-by-capture evidence trail underneath that;
// a few flows (notably push/write-back — see PushChunkData/PushComplete) are still genuinely unconfirmed.

export * from './codec.js';
export * from './connection.js';
