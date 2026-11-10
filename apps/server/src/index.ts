/**
 * WebSocket collaboration server.
 *
 * Maintains per-room state: the set of connected clients, a monotonically
 * increasing sequence counter, and a sliding window op log. When a client
 * sends a batch of CRDT ops, the server stamps it with the next sequence
 * number and broadcasts it to all other clients in the room. Ordering and
 * merging are handled by the CRDT on each client; sequence numbers record
 * the room's history position for catch-up.
 */

import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { randomUUID } from 'crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { ClientMessage, RemoteEditMessage, ServerMessage } from '@dce/shared';

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// --- room state ---

// `id` is unique per connection; names are display-only and may repeat.
interface ClientInfo { id: string; userName: string; roomId: string | null }

// WeakMap keyed by WebSocket instance — when a socket is garbage collected
// after closing, its entry is automatically released without manual cleanup.
const clientInfo = new WeakMap<WebSocket, ClientInfo>();

// Active rooms: roomId → set of connected sockets.
const rooms = new Map<string, Set<WebSocket>>();

// Monotonically increasing sequence counter per room.
// Every edit increments this and the value is stamped onto the outgoing op.
const roomSeq = new Map<string, number>();

// Sliding window of the last MAX_LOG_SIZE ops per room, kept in arrival order.
// Not currently used for replay but available for future catch-up on reconnect.
const roomLog = new Map<string, RemoteEditMessage[]>();

// opId → seqNum for recently sequenced batches, per room. Clients resend
// unacked batches, so the same opId can arrive several times; only the first
// is sequenced and broadcast, later copies are just re-acked.
const roomSeen = new Map<string, Map<string, number>>();
const MAX_SEEN = 1000;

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

/**
 * Removes a client from their current room and notifies remaining members.
 * Cleanup cascade: remove socket from room set → if room is now empty, delete
 * all room state (rooms, roomSeq, roomLog); otherwise broadcast user_left so
 * other clients update their user lists.
 */
function leaveRoom(ws: WebSocket) {
  const info = clientInfo.get(ws);
  if (!info?.roomId) return;

  const room = rooms.get(info.roomId);
  if (room) {
    room.delete(ws);
    if (room.size === 0) {
      rooms.delete(info.roomId);
      roomSeq.delete(info.roomId);
      roomLog.delete(info.roomId);
      roomSeen.delete(info.roomId);
    } else {
      broadcast(room, { type: 'user_left', userId: info.id });
    }
  }
  info.roomId = null;
}

// --- WebSocket ---

const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  clientInfo.set(ws, { id: randomUUID(), userName: '', roomId: null });
  console.log('[ws] client connected');

  ws.on('message', (data) => {
    try {
      const msg: ClientMessage = JSON.parse(data.toString());

      if (msg.type === 'join') {
        // leaveRoom first so the same socket can switch rooms without leaking
        // its old membership.
        leaveRoom(ws);
        const info = clientInfo.get(ws)!;
        info.userName = msg.userName;
        info.roomId   = msg.roomId;

        if (!rooms.has(msg.roomId)) {
          rooms.set(msg.roomId, new Set());
          roomSeq.set(msg.roomId, 0);
          roomLog.set(msg.roomId, []);
          roomSeen.set(msg.roomId, new Map());
        }
        const room = rooms.get(msg.roomId)!;
        room.add(ws);

        // The joiner is already in the room Set, so users includes them.
        // seqNum tells the client where the room's history stands.
        const users  = [...room].map((c) => {
          const { id, userName } = clientInfo.get(c)!;
          return { id, name: userName };
        });
        const seqNum = roomSeq.get(msg.roomId) ?? 0;
        ws.send(JSON.stringify({ type: 'room_state', users, seqNum } satisfies ServerMessage));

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

      // Keepalive: some proxies and load balancers close idle WebSocket
      // connections. Clients send ping periodically; server replies with pong
      // to prove the connection is still alive.
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' } satisfies ServerMessage));
      }
    } catch {
      // Ignore malformed messages — don't crash the server on bad input.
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
