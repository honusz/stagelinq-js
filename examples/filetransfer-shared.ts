/** Small pieces shared between the FileTransfer example scripts specifically — not part of the library's public API. */
import { createInterface } from 'node:readline/promises';
import type { DeviceId } from '../src/core/device-id.js';
import type { DiscoveryPeer } from '../src/core/discovery.js';
import type { Peer } from '../src/peer.js';
import { FileTransferConnection, type FileTransferServer } from '../src/services/filetransfer/index.js';
import { describePeer } from './shared.js';

/**
 * `process.argv.slice(2)`, but with any literal `--` tokens filtered out.
 *
 * `pnpm run <script> -- <args>` does NOT strip that `--` before handing
 * argv to the script the way a plain shell's own option-parsing convention
 * might suggest — confirmed directly: `pnpm example:x -- "a" "b"` hands
 * the script `process.argv = [node, script, '--', 'a', 'b']`, i.e.
 * `process.argv[2]` is the literal string `"--"`, not `"a"`. Reading
 * `process.argv[2]` directly (as an earlier version of these scripts did)
 * silently reads the separator token itself as if it were the first real
 * argument whenever invoked exactly as these scripts' own usage strings
 * recommend — this is what actually broke path parsing, not the space in
 * "Engine Library". Filtering out `--` here makes these scripts work the
 * same way whether or not that separator was included.
 */
export function scriptArgs(): string[] {
  return process.argv.slice(2).filter((arg) => arg !== '--');
}

/**
 * Every real captured path (see docs/FILETRANSFER_FINDINGS.md) is rooted
 * at a top-level *source* name — e.g. `/Engine_BETA (USB 1)/Engine
 * Library/Database2/m.db`, not a bare `/Engine Library/...` — and that
 * name isn't something a caller can guess or hardcode: it has to be
 * discovered by sending an empty-path `RequestList` first (per the
 * findings doc's "Generic path-based directory traversal" section, this
 * is exactly what a top-level browse looks like, just automated here
 * instead of interactive like `examples/filetransfer-browse.ts`).
 *
 * If more than one source is found, this just picks the first one and
 * says so loudly, unless `selector` narrows it down (an exact name match,
 * or a numeric index into the printed list).
 */
export async function resolveSourceName(connection: FileTransferConnection, label: string, selector?: string): Promise<string> {
  const operationId = connection.allocateOperationId();
  console.log(`\n[${label}] operationId=${operationId} — requestList: / (root, discovering available sources)`);
  const { entries, success } = await connection.requestList(operationId, '');

  if (!success) {
    throw new Error('RequestList for the root failed (EndOfListing flag = failure) — no sources to browse.');
  }
  if (entries.length === 0) {
    throw new Error('RequestList for the root came back empty — is a USB drive (or similar source) actually attached to this peer?');
  }

  entries.forEach((entry, index) => {
    console.log(`  [${index}] ${entry.isDirectory ? '<dir> ' : '<file>'} ${entry.name}`);
  });

  if (selector !== undefined) {
    const index = Number(selector);
    const match = Number.isInteger(index) ? entries[index] : entries.find((entry) => entry.name === selector);
    if (!match) {
      throw new Error(`Could not find a source matching "${selector}" (see the numbered list just printed above).`);
    }
    console.log(`  using source: ${match.name}`);
    return match.name;
  }

  const first = entries[0];
  if (!first) {
    throw new Error('RequestList for the root came back empty.');
  }
  if (entries.length > 1) {
    console.log(`  multiple sources found — using the first one (${first.name}). Pass a source name or index as an extra argument to pick a different one.`);
  } else {
    console.log(`  using source: ${first.name}`);
  }
  return first.name;
}

/** Joins a discovered source name with a caller-supplied subpath into the full path shape real captures show (e.g. `/Honusz (USB 1)/Engine Library/Database2/m.db`). */
export function buildSourcePath(sourceName: string, subPath: string): string {
  const normalizedSubPath = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `/${sourceName}${normalizedSubPath}`;
}

/**
 * Waits for an *accepted* connection's opening handshake to reveal who
 * dialed in — the accept-side equivalent of a dial-out path already
 * knowing a `DiscoveryPeer`'s `deviceId` up front (see `describePeer` in
 * `./shared.ts`). Needed because a peer whose `DeviceId` makes it always
 * the one to dial (per `DeviceId.initiatesConnectionTo` — e.g. a
 * `0x0000`-prefixed id) never shows up via `serviceAvailable`; the only
 * way this library ever talks to one is by accepting its connection, and
 * an accepted `FileTransferConnection` doesn't know whose it is until this
 * handshake arrives (see the `connect` event's own doc comment: it only
 * ever fires on an accepted connection, once).
 */
export function waitForAcceptedDeviceId(connection: FileTransferConnection): Promise<DeviceId> {
  return new Promise((resolve) => {
    connection.once('connect', (deviceId) => resolve(deviceId));
  });
}

export interface DownloadAllChunksResult {
  /** Every chunk's bytes, concatenated in order — the whole file. */
  data: Buffer;
  /**
   * The chunk size actually used by the peer, derived from the first
   * non-empty response — see `FileTransferConnection.requestChunk`'s doc
   * comment for why this isn't a protocol constant a caller can assume
   * ahead of time (varies by firmware). `undefined` only if the file was
   * zero bytes (no chunk ever carried data to derive it from).
   */
  chunkSize: bigint | undefined;
}

/**
 * Downloads a whole file's contents by calling `requestChunk` with an
 * increasing chunk index until `totalSize` bytes are collected — see
 * `FileTransferConnection.requestChunk`'s doc comment for why this
 * (increasing index, accumulate, stop at the known total) is the right way
 * to walk a whole file start to finish. Shared between
 * `filetransfer-download.ts` (the whole point of that script) and
 * `filetransfer-watch.ts` (which needs an initial full mirror before it can
 * start applying incremental `DataUpdate`-announced ranges on top of it).
 */
export async function downloadAllChunks(connection: FileTransferConnection, operationId: number, totalSize: bigint): Promise<DownloadAllChunksResult> {
  const chunks: Buffer[] = [];
  let received = 0n;
  let chunkIndex = 0n;
  let chunkSize: bigint | undefined;

  while (received < totalSize) {
    const { byteOffset, data } = await connection.requestChunk(operationId, chunkIndex);
    if (chunkSize === undefined && data.length > 0) chunkSize = BigInt(data.length);
    const expectedOffset = chunkSize !== undefined ? chunkIndex * chunkSize : byteOffset;
    if (byteOffset !== expectedOffset) {
      console.log(`\n  !! offset mismatch — expected chunkIndex(${chunkIndex}) * chunkSize(${chunkSize}) = ${expectedOffset}, got ${byteOffset}`);
    }
    chunks.push(data);
    received += BigInt(data.length);
    process.stdout.write(`\r  downloading... ${received}/${totalSize} bytes (chunk ${chunkIndex}, chunkSize=${chunkSize ?? '?'})   `);
    if (data.length === 0) {
      console.log('\n  !! got a zero-length chunk before reaching the expected total size — stopping to avoid looping forever.');
      break;
    }
    chunkIndex += 1n;
  }
  console.log(`\n  done — ${chunks.length} chunk(s), ${received} bytes total.`);
  return { data: Buffer.concat(chunks), chunkSize };
}

type FileTransferCandidate =
  | { key: string; label: string; deviceId: DeviceId; kind: 'connected'; connection: FileTransferConnection }
  | { key: string; label: string; deviceId: DeviceId; kind: 'discovered'; discoveredPeer: DiscoveryPeer; port: number };

export interface FileTransferPicker {
  /**
   * Prints every FileTransfer-capable peer known so far — both already
   * *connected* (accepted inbound) and merely *discovered* (learned via
   * Directory, not yet dialed) — and prompts for a selection. The very
   * first call waits `settleMs` (see `createFileTransferPicker`) before
   * printing anything, so the list isn't near-certainly empty the instant
   * it's shown — subsequent calls (e.g. re-picking after browsing one
   * peer) print immediately, since the candidate list is already live by
   * then. "r" reprints the list (more peers may have shown up since), "q"
   * returns `undefined` rather than forcing the process to exit (matches
   * every other example here: quitting is a `Ctrl+C` away, not something
   * this helper decides on a caller's behalf). Picking an already-connected
   * candidate returns it immediately; picking a merely-discovered one
   * dials it first — dialing is deferred until a candidate is actually
   * chosen, not done eagerly for every peer that might show up. Calling
   * `pick()` again later (e.g. after a caller finishes browsing one peer
   * and wants to switch to another) reuses the same live candidate list —
   * a peer already dialed or accepted keeps its open connection rather
   * than being redialed.
   */
  pick(): Promise<{ connection: FileTransferConnection; deviceId: DeviceId; label: string } | undefined>;
}

/**
 * Sets up (but doesn't yet prompt for) an interactive picker over every
 * FileTransfer-capable peer this process knows about, from *either*
 * direction — see `FileTransferPicker.pick`'s doc comment for the
 * selection UI itself.
 *
 * Why this exists: some real hardware is configured with a `DeviceId` that
 * makes this software always the numerically higher side (see
 * `DeviceId.initiatesConnectionTo`), which means this process never dials
 * *anyone* — every peer, including auxiliary processes like a companion
 * OfflineAnalyzer, dials *us* instead. In that setup there's no
 * Directory-learned list to show before anything connects, only whichever
 * accepted connections have shown up so far, and often more than one at
 * once. Rather than silently auto-picking whichever happened to resolve
 * first (this library's earlier behavior), this combines both sources
 * into one list a caller actually chooses from: `fileTransferServer`'s own
 * accepted connections (already live) and `peer`'s `serviceAvailable`
 * events for peers this process dialed out to and could still reach that
 * way (still just a name/address until actually selected).
 *
 * Call this *before* `peer.start()`, so listener registration can't race
 * a connection or announcement that arrives during Discovery's warmup.
 * `pick()` itself can be awaited whenever convenient — it just prompts
 * over whatever the shared candidate list already has, kept live by the
 * listeners this attaches.
 *
 * An accepted connection's own handshake reveals a `deviceId` immediately,
 * but that alone isn't enough to show a useful label — until Discovery has
 * also seen this device's own broadcast (`peer.getKnownPeer(deviceId)`),
 * all this process actually knows about it is a raw uuid. Rather than list
 * a bare uuid and then have it silently relabel itself moments later, an
 * accepted connection is held back until `getKnownPeer` resolves (checked
 * immediately, and again on every subsequent `peerFound`), so every entry
 * in the list always has a real name. In practice both SC6000 players and
 * companion OfflineAnalyzer processes broadcast Discovery announcements
 * regardless of dial direction, so this hasn't been seen to matter — but a
 * device that somehow dials in over FileTransfer while never once being
 * seen via Discovery's UDP broadcast would never appear here at all.
 *
 * `settleMs` (default 1500) is how long the very first `pick()` call waits
 * before printing anything at all — without it, the prompt lands the
 * instant this process starts, well before Discovery/Directory have had a
 * chance to find anyone, so the first thing a user sees is always an empty
 * list. In practice peers show up fast enough that this short, fixed wait
 * covers it; later `pick()` calls (see that function's own doc comment)
 * never wait, since the candidate list is already live by then.
 */
export function createFileTransferPicker(peer: Peer, fileTransferServer: FileTransferServer, settleMs = 1500): FileTransferPicker {
  const candidates = new Map<string, FileTransferCandidate>();
  // Accepted connections whose deviceId Discovery hasn't confirmed yet —
  // see this function's doc comment for why these are held back rather
  // than listed immediately.
  const pendingAccepted = new Map<string, FileTransferConnection>();
  let hasWaitedToSettle = false;

  function addConnectedCandidate(deviceId: DeviceId, connection: FileTransferConnection): void {
    const key = deviceId.toUuid();
    candidates.set(key, { key, label: describePeer(peer, deviceId), deviceId, kind: 'connected', connection });
    // A 'connected' candidate's own connection is what should decide when
    // it disappears from here, not peerLeft (see that handler below) — its
    // health is independent of whatever's happening on a separate
    // Directory dial to the same peer. The identity check guards against a
    // stale listener from a since-replaced connection (e.g. this same peer
    // reconnecting later under the same key) undoing bookkeeping that's
    // already moved on.
    const forget = (): void => {
      const current = candidates.get(key);
      if (current?.kind === 'connected' && current.connection === connection) candidates.delete(key);
    };
    connection.on('close', forget);
    connection.on('error', forget);
  }

  fileTransferServer.on('connection', (connection) => {
    waitForAcceptedDeviceId(connection).then((deviceId) => {
      const key = deviceId.toUuid();
      if (peer.getKnownPeer(deviceId)) {
        addConnectedCandidate(deviceId, connection);
        return;
      }
      pendingAccepted.set(key, connection);
      // Discovery might never confirm this one, or might take a while —
      // if the connection itself ends first, there's nothing left to wait
      // for it to be promoted into (same reasoning as addConnectedCandidate).
      const forgetPending = (): void => {
        if (pendingAccepted.get(key) === connection) pendingAccepted.delete(key);
      };
      connection.on('close', forgetPending);
      connection.on('error', forgetPending);
    });
  });

  peer.on('peerFound', ({ peer: discoveredPeer }) => {
    const key = discoveredPeer.deviceId.toUuid();
    const pendingConnection = pendingAccepted.get(key);
    if (pendingConnection) {
      pendingAccepted.delete(key);
      addConnectedCandidate(discoveredPeer.deviceId, pendingConnection);
    }
  });

  peer.on('serviceAvailable', ({ peer: discoveredPeer, serviceName, port }) => {
    if (serviceName !== 'FileTransfer') return;
    const key = discoveredPeer.deviceId.toUuid();
    if (candidates.has(key)) return; // already an accepted connection, or already listed
    candidates.set(key, {
      key,
      label: describePeer(peer, discoveredPeer.deviceId),
      deviceId: discoveredPeer.deviceId,
      kind: 'discovered',
      discoveredPeer,
      port,
    });
  });

  peer.on('peerLeft', (left) => {
    // Only a 'discovered' (not yet dialed) candidate's info can actually go
    // stale here — an already-connected one, or one still waiting in
    // pendingAccepted to be confirmed, has its own independent connection
    // whose own close/error is what should decide when it disappears (see
    // addConnectedCandidate and the fileTransferServer 'connection' handler
    // above). A Directory-only signal like this isn't evidence that
    // connection is unhealthy.
    const key = left.deviceId.toUuid();
    if (candidates.get(key)?.kind === 'discovered') candidates.delete(key);
  });

  return {
    async pick() {
      if (!hasWaitedToSettle) {
        hasWaitedToSettle = true;
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        for (;;) {
          const list = [...candidates.values()];
          console.log('\nFileTransfer peers known so far:');
          if (list.length === 0) {
            console.log('  (none yet — waiting for a peer to connect or announce FileTransfer)');
          } else {
            list.forEach((candidate, index) => console.log(`  [${index}] ${candidate.label}`));
          }

          const answer = (await rl.question('\nEnter an index to select, "r" to refresh, or "q" to quit: ')).trim().toLowerCase();
          if (answer === 'q') return undefined;
          if (answer === 'r') continue;

          const index = Number(answer);
          const chosen = Number.isInteger(index) ? list[index] : undefined;
          if (!chosen) {
            console.log('  invalid selection');
            continue;
          }

          if (chosen.kind === 'connected') {
            return { connection: chosen.connection, deviceId: chosen.deviceId, label: chosen.label };
          }

          console.log(`\nDialing ${chosen.label}...`);
          const connection = await FileTransferConnection.connect(
            chosen.discoveredPeer.address,
            chosen.port,
            peer.config.deviceId,
            chosen.discoveredPeer.deviceId,
          );
          // Upgrade the candidate in place — picking this same peer again
          // later (e.g. after browsing another one) should reuse this
          // connection rather than dialing a second, redundant one. Routed
          // through addConnectedCandidate so this connection's own
          // close/error is tracked the same way as any other 'connected'
          // candidate (see that function's doc comment).
          addConnectedCandidate(chosen.deviceId, connection);
          return { connection, deviceId: chosen.deviceId, label: chosen.label };
        }
      } finally {
        rl.close();
      }
    },
  };
}
