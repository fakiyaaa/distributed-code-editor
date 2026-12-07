/**
 * WebSocket collaboration server.
 *
 * Maintains per-room state: the set of connected clients, a monotonically
 * increasing sequence counter, and a sliding window op log. When a client
 * sends a batch of CRDT ops, the server stamps it with the next sequence
 * number and broadcasts it to all other clients in the room. Ordering and
 * merging are handled by the CRDT on each client; sequence numbers record
 * the room's history position for catch-up.
 *
 * The server also keeps its own CRDT replica of each room's document, so it
 * can hand the full document to late joiners and to clients whose missed
 * edits have already rolled out of the op log.
 */

import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { RGADoc, seedFor, type RemoteEditMessage, type RoomAccess, type ServerMessage } from '@dce/shared';
import { parseClientMessage } from './validate';

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// --- room state ---

// `id` is unique per connection; names are display-only and may repeat.
// `clientKey` is stable across reconnects (sent by the client), so ownership
// survives a dropped connection; it falls back to `id` for old clients.
interface ClientInfo { id: string; userName: string; roomId: string | null; clientKey: string }

// WeakMap keyed by WebSocket instance — when a socket is garbage collected
// after closing, its entry is automatically released without manual cleanup.
const clientInfo = new WeakMap<WebSocket, ClientInfo>();

// Active rooms: roomId → set of connected sockets. The per-room document
// state below outlives membership: if everyone drops and reconnects, the
// document is still here. In-memory only — lost on server restart.
const rooms = new Map<string, Set<WebSocket>>();

// Identifies this incarnation of a room's state (sent as serverEpoch). It is
// new whenever the state is created from scratch — after a server restart, or
// after an idle room was dropped — and clients that see it change push their
// replicas back, so the document is rebuilt either way.
const roomEpoch = new Map<string, string>();

// Who may edit: the first person to open a room owns it and can lock it, so
// that only their edits are accepted. Locking is plain access control on the
// server; it is not merged like the text. An edit already in flight when the
// lock lands is refused, and its sender resets to the server's copy.
interface Access { ownerKey: string; ownerName: string; locked: boolean }
const roomAccess = new Map<string, Access>();

function accessFor(roomId: string, info: ClientInfo): RoomAccess {
  const a = roomAccess.get(roomId)!;
  return { owner: a.ownerName, isOwner: a.ownerKey === info.clientKey, locked: a.locked };
}

// A room nobody has been in for this long is dropped to free memory.
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS ?? 60 * 60 * 1000);
const roomExpiry = new Map<string, NodeJS.Timeout>();

// Largest WebSocket message accepted (the ws default is 100 MiB). A full
// document restore is the biggest message: roughly 100 bytes per character.
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

// Monotonically increasing sequence counter per room.
// Every edit increments this and the value is stamped onto the outgoing op.
const roomSeq = new Map<string, number>();

// Sliding window of the last MAX_LOG_SIZE ops per room, kept in arrival order.
// Answers sync_request cheaply when the client is only slightly behind.
const roomLog = new Map<string, RemoteEditMessage[]>();

// opId → seqNum for recently sequenced batches, per room. Clients resend
// unacked batches, so the same opId can arrive several times; only the first
// is sequenced and broadcast, later copies are just re-acked.
const roomSeen = new Map<string, Map<string, number>>();
const MAX_SEEN = 1000;

// The server's own replica of each room's document, updated with every
// sequenced batch. Source of snapshots for joins and deep catch-up.
const roomDoc = new Map<string, RGADoc>();

// Maximum number of ops retained in the per-room log before the oldest is dropped.
// In-memory only — not persisted across server restarts.
const MAX_LOG_SIZE = 100;

/**
 * Sends a serialised message to every open socket in the room.
 * @param exclude - The sender's socket; omitted so they don't receive their own edit back.
 */
function broadcast(room: Set<WebSocket>, msg: ServerMessage, exclude?: WebSocket) {
  const payload = JSON.stringify(msg);
  room.forEach((ws) => {
    if (ws !== exclude && ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
}

/** Forgets everything about a room. */
function dropRoom(roomId: string) {
  for (const m of [roomDoc, roomSeq, roomLog, roomSeen, roomEpoch, roomExpiry, roomAccess]) m.delete(roomId);
  console.log(`[room] ${roomId} dropped after ${ROOM_TTL_MS / 1000}s idle`);
}

/**
 * Removes a client from their current room and notifies remaining members.
 * An empty room loses its membership set but keeps its document state until
 * it has been empty for ROOM_TTL_MS.
 */
function leaveRoom(ws: WebSocket) {
  const info = clientInfo.get(ws);
  if (!info?.roomId) return;

  const room = rooms.get(info.roomId);
  if (room) {
    room.delete(ws);
    if (room.size === 0) {
      rooms.delete(info.roomId);
      const roomId = info.roomId;
      roomExpiry.set(roomId, setTimeout(() => { if (!rooms.has(roomId)) dropRoom(roomId); }, ROOM_TTL_MS).unref());
    } else {
      broadcast(room, { type: 'user_left', userId: info.id });
    }
  }
  info.roomId = null;
}

// --- WebSocket ---

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MESSAGE_BYTES });

// Ghost cleanup: a client that vanished without closing its connection (lost
// network, sleeping laptop) would otherwise stay in its room's user list
// forever. Every interval, terminate sockets that didn't answer the previous
// protocol-level ping (browsers and `ws` reply automatically); terminating
// fires 'close', which runs leaveRoom.
const PING_INTERVAL_MS = 15_000;
const alive = new WeakMap<WebSocket, boolean>();
const pinger = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (alive.get(ws) === false) { ws.terminate(); return; }
    alive.set(ws, false);
    ws.ping();
  });
}, PING_INTERVAL_MS);
wss.on('close', () => clearInterval(pinger));

wss.on('connection', (ws) => {
  const id = randomUUID();
  clientInfo.set(ws, { id, userName: '', roomId: null, clientKey: id });
  alive.set(ws, true);
  ws.on('pong', () => alive.set(ws, true));
  // Protocol errors (oversized or malformed frames) are emitted here; without
  // a listener Node treats them as uncaught and the whole server exits. ws
  // closes the offending connection itself.
  ws.on('error', (err) => console.warn('[ws] connection error:', err.message));
  console.log('[ws] client connected');

  ws.on('message', (data) => {
    try {
      const msg = parseClientMessage(data.toString());
      if (!msg) {
        console.warn('[ws] ignored invalid message');
        return;
      }

      if (msg.type === 'join') {
        // leaveRoom first so the same socket can switch rooms without leaking
        // its old membership.
        leaveRoom(ws);
        const info = clientInfo.get(ws)!;
        info.userName = msg.userName;
        info.roomId   = msg.roomId;
        info.clientKey = msg.clientKey ?? info.id;

        clearTimeout(roomExpiry.get(msg.roomId));
        roomExpiry.delete(msg.roomId);
        if (!rooms.has(msg.roomId)) rooms.set(msg.roomId, new Set());
        if (!roomDoc.has(msg.roomId)) {
          roomEpoch.set(msg.roomId, randomUUID());
          roomDoc.set(msg.roomId, new RGADoc('server', seedFor(msg.roomId)));
          roomSeq.set(msg.roomId, 0);
          roomLog.set(msg.roomId, []);
          roomSeen.set(msg.roomId, new Map());
          roomAccess.set(msg.roomId, { ownerKey: info.clientKey, ownerName: msg.userName, locked: false });
        }
        const room = rooms.get(msg.roomId)!;
        room.add(ws);

        // The joiner is already in the room Set, so users includes them.
        // seqNum tells the client where the room's history stands; the
        // snapshot gives late joiners the document as of that point.
        const users  = [...room].map((c) => {
          const { id, userName } = clientInfo.get(c)!;
          return { id, name: userName };
        });
        const seqNum = roomSeq.get(msg.roomId) ?? 0;
        const snapshot = roomDoc.get(msg.roomId)!.snapshot();
        ws.send(JSON.stringify({
          type: 'room_state', users, seqNum, snapshot, serverEpoch: roomEpoch.get(msg.roomId)!,
          access: accessFor(msg.roomId, info),
        } satisfies ServerMessage));

        // Notify existing members that a new user has arrived.
        broadcast(room, { type: 'user_joined', user: { id: info.id, name: msg.userName } }, ws);
        console.log(`[room] ${msg.userName} joined ${msg.roomId}`);
      }

      if (msg.type === 'leave') leaveRoom(ws);

      if (msg.type === 'edit') {
        const info = clientInfo.get(ws)!;
        if (!info.roomId) return;
        const room = rooms.get(info.roomId);
        if (room) {
          const seen = roomSeen.get(info.roomId)!;
          const prior = seen.get(msg.opId);
          if (prior !== undefined) {
            // Duplicate (a resend whose ack was lost, or a network duplicate):
            // don't sequence or broadcast again, just re-acknowledge.
            ws.send(JSON.stringify({ type: 'ack', opId: msg.opId, seqNum: prior } satisfies ServerMessage));
            return;
          }

          if (!accessFor(info.roomId, info).isOwner && roomAccess.get(info.roomId)!.locked) {
            ws.send(JSON.stringify({ type: 'rejected', opId: msg.opId } satisfies ServerMessage));
            return;
          }

          // Increment the room counter and stamp the op with the new sequence
          // number, establishing a total order over all edits in this room.
          const seq = (roomSeq.get(info.roomId) ?? 0) + 1;
          roomSeq.set(info.roomId, seq);
          const op: RemoteEditMessage = {
            type: 'remote_edit',
            ops:      msg.ops,
            userName: info.userName,
            opId:     msg.opId,
            seqNum:   seq,
          };

          roomDoc.get(info.roomId)!.applyRemote(msg.ops);

          // Sliding window log: oldest op is evicted once the cap is reached.
          const log = roomLog.get(info.roomId)!;
          log.push(op);
          if (log.length > MAX_LOG_SIZE) log.shift();

          // Broadcast to all other clients — the sender already applied the
          // edit locally and does not need it echoed back.
          broadcast(room, op, ws);

          // Remember the opId (bounded: Map keeps insertion order, evict oldest)
          // and acknowledge so the sender can drop it from its outbox.
          seen.set(msg.opId, seq);
          if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
          ws.send(JSON.stringify({ type: 'ack', opId: msg.opId, seqNum: seq } satisfies ServerMessage));
        }
      }

      if (msg.type === 'set_lock') {
        const info = clientInfo.get(ws)!;
        const room = info.roomId ? rooms.get(info.roomId) : undefined;
        if (!room || !accessFor(info.roomId!, info).isOwner) return;
        roomAccess.get(info.roomId!)!.locked = msg.locked;
        broadcast(room, { type: 'lock_state', locked: msg.locked });
        console.log(`[room] ${info.roomId} ${msg.locked ? 'locked' : 'unlocked'} by ${info.userName}`);
      }

      // Catch-up: replay from the log if it still covers everything after
      // fromSeq, otherwise send the full document. Either way the CRDT on the
      // client ignores anything it already has.
      if (msg.type === 'sync_request') {
        const roomId = clientInfo.get(ws)!.roomId;
        if (!roomId) return;
        const log = roomLog.get(roomId)!;
        const coveredByLog = log.length === 0 || log[0].seqNum <= msg.fromSeq + 1;
        const ops = coveredByLog
          ? log.filter((e) => e.seqNum > msg.fromSeq).flatMap((e) => e.ops)
          : roomDoc.get(roomId)!.snapshot();
        const seqNum = roomSeq.get(roomId)!;
        ws.send(JSON.stringify({ type: 'sync_response', ops, seqNum } satisfies ServerMessage));
      }

      // Heartbeat: keeps idle connections open and tells the client the
      // room's latest seqNum, so it can detect edits it missed.
      if (msg.type === 'ping') {
        const roomId = clientInfo.get(ws)!.roomId;
        const seqNum = roomId ? roomSeq.get(roomId) ?? 0 : 0;
        ws.send(JSON.stringify({ type: 'pong', seqNum } satisfies ServerMessage));
      }
    } catch (err) {
      // Don't crash the server on bad input, but leave a trace.
      console.error('[ws] failed to handle message:', err);
    }
  });

  // leaveRoom handles notifying other clients and cleaning up room state,
  // so a normal disconnect is indistinguishable from an explicit leave.
  ws.on('close', (code) => {
    leaveRoom(ws);
    console.log(`[ws] client disconnected (code ${code})`);
  });
});

const PORT = process.env.PORT ?? 3001;
httpServer.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
  console.log(`Health endpoint: http://localhost:${PORT}/health`);
});
