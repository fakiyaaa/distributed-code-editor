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

export interface Room {
  id: string;
  name: string;
  createdAt: string;
}

// Heartbeat — used to keep the connection alive
export type WsMessageType = 'ping' | 'pong';
export interface WsMessage { type: WsMessageType }

// ---- Client → Server ------------------------------------------------

export interface JoinMessage {
  type: 'join';
  roomId: string;
  userName: string;
}

export interface LeaveMessage { type: 'leave' }

export interface EditMessage {
  type: 'edit';
  ops: Op[];        // CRDT operations produced by one local editor change
  opId: string;     // client-generated batch ID; resends reuse it so the server can de-duplicate
}

// Discriminated union — narrow with msg.type === '...'
export type ClientMessage = JoinMessage | LeaveMessage | EditMessage | WsMessage;

// ---- Server → Client ------------------------------------------------

export interface RoomStateMessage {
  type: 'room_state';
  users: User[];    // everyone currently in the room, including the joiner
  seqNum: number;   // current sequence position in the room
}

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

export type ServerMessage =
  | RoomStateMessage
  | AckMessage
  | UserJoinedMessage
  | UserLeftMessage
  | RemoteEditMessage
  | WsMessage;

// CRDT implementation (runtime code, not just types)
export * from './crdt';
export * from './outbox';
export * from './seed';
