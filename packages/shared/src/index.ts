import type { Op } from './crdt';

// Message protocol for the distributed code editor.
// Both apps/server and apps/web import from here — changing a type
// will surface type errors in both places immediately.

// A connected user. `id` is assigned by the server per connection, so two
// people with the same display name are still tracked separately.
export interface User {
  id: string;
  name: string;
}

// Heartbeat. Besides keeping the connection alive, pong carries the room's
// latest seqNum so a client can notice it missed the most recent edits even
// when no later message arrives to reveal the gap.
export interface PingMessage { type: 'ping' }
export interface PongMessage { type: 'pong'; seqNum: number }

// ---- Client → Server ------------------------------------------------

export interface JoinMessage {
  type: 'join';
  roomId: string;
  userName: string;
  // Stable random id for this browser (kept across reconnects and reloads,
  // unlike the per-connection user id). Identifies the room's owner.
  clientKey?: string;
}

// Owner only: closes (or reopens) the room for edits by everyone else.
export interface SetLockMessage { type: 'set_lock'; locked: boolean }

export interface LeaveMessage { type: 'leave' }

export interface EditMessage {
  type: 'edit';
  ops: Op[];        // CRDT operations produced by one local editor change
  opId: string;     // client-generated batch ID; resends reuse it so the server can de-duplicate
}

// Asks for everything after `fromSeq` (the client has every edit up to it).
export interface SyncRequestMessage { type: 'sync_request'; fromSeq: number }

// Discriminated union — narrow with msg.type === '...'
export type ClientMessage =
  | JoinMessage | LeaveMessage | EditMessage | SyncRequestMessage | PingMessage | SetLockMessage;

// ---- Server → Client ------------------------------------------------

export interface RoomStateMessage {
  type: 'room_state';
  users: User[];    // everyone currently in the room, including the joiner
  seqNum: number;   // current sequence position in the room
  snapshot: Op[];   // the full document as of seqNum (see RGADoc.snapshot)
  serverEpoch: string; // random per room incarnation; a change means the server lost the room (restart or idle cleanup)
  access: RoomAccess;
}

// Who may edit. The first person to open a room owns it; while it is locked,
// only the owner's edits are accepted.
export interface RoomAccess {
  owner: string;      // owner's display name
  isOwner: boolean;   // whether the receiving client is the owner
  locked: boolean;
}

// Broadcast when the owner locks or unlocks the room.
export interface LockStateMessage { type: 'lock_state'; locked: boolean }

// Reply to an edit the server refused because the room is locked. The sender
// already applied it locally, so its replica must be reset to the server's.
export interface RejectedMessage { type: 'rejected'; opId: string }

export interface UserJoinedMessage { type: 'user_joined'; user: User }
export interface UserLeftMessage   { type: 'user_left';   userId: string }

export interface RemoteEditMessage {
  type: 'remote_edit';
  ops: Op[];         // CRDT operations from the sending client
  userName: string;  // who sent it
  opId: string;      // matches the originating EditMessage
  seqNum: number;    // server-assigned, monotonically increasing per room
}

// Sent only to the editor's sender once the batch is sequenced (or was
// already sequenced — duplicates are re-acked with their original seqNum).
export interface AckMessage {
  type: 'ack';
  opId: string;
  seqNum: number;
}

// Reply to sync_request: the missed ops (from the log, or a full snapshot if
// the log no longer reaches back far enough), covering everything up to seqNum.
export interface SyncResponseMessage {
  type: 'sync_response';
  ops: Op[];
  seqNum: number;
}

export type ServerMessage =
  | RoomStateMessage
  | AckMessage
  | SyncResponseMessage
  | UserJoinedMessage
  | UserLeftMessage
  | RemoteEditMessage
  | PongMessage
  | LockStateMessage
  | RejectedMessage;

// CRDT implementation (runtime code, not just types)
export * from './crdt';
export * from './outbox';
export * from './seed';
export * from './seq-tracker';
export * from './backoff';
export * from './transport';
export * from './sync-client';
