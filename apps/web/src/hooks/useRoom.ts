'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMessage, RemoteEditMessage, ServerMessage, User } from '@dce/shared';

export type RoomStatus = 'idle' | 'connecting' | 'joined' | 'error';

/**
 * Manages the WebSocket connection to the collaboration server and implements
 * the client-side ordering protocol.
 *
 * @param wsUrl - WebSocket server URL (e.g. ws://localhost:3001)
 * @param onRemoteEdit - Called whenever a remote edit should be applied to the
 *   local document. Receives the full document snapshot and the sender's name.
 * @returns status, current user list, and functions to join, leave, and send edits.
 */
export function useRoom(
  wsUrl: string,
  onRemoteEdit?: (content: string, from: string) => void,
) {
  const [status, setStatus] = useState<RoomStatus>('idle');
  const [users,  setUsers]  = useState<User[]>([]);
  const wsRef               = useRef<WebSocket | null>(null);

  // Stored in a ref so that handleRemoteEdit (memoised via useCallback) always
  // calls the latest version of the callback without needing to be recreated
  // every render — avoids stale closure issues.
  const onRemoteEditRef     = useRef(onRemoteEdit);
  onRemoteEditRef.current   = onRemoteEdit;

  // Sequence number of the last operation applied to the local document.
  // Seeded from room_state on join so we don't replay ops that arrived before us.
  const lastAppliedSeq = useRef<number>(0);

  // Holds operations that arrived out of order (gap detected).
  // Keyed by sequence number so they can be looked up and applied in order once the gap is filled.
  const buffer = useRef<Map<number, RemoteEditMessage>>(new Map());

  /**
   * Applies a single operation to the local document and advances lastAppliedSeq.
   * flushBuffer depends on lastAppliedSeq being updated here as a side effect.
   */
  const applyOp = useCallback((op: RemoteEditMessage) => {
    lastAppliedSeq.current = op.seqNum;
    onRemoteEditRef.current?.(op.content, op.userName);
  }, []);

  /**
   * After applying an in-order op, drain any buffered ops that are now
   * consecutive. Re-reads lastAppliedSeq.current + 1 on each iteration
   * rather than using a local counter, because applyOp updates the ref
   * as a side effect inside the loop.
   */
  const flushBuffer = useCallback(() => {
    let next = lastAppliedSeq.current + 1;
    while (buffer.current.has(next)) {
      applyOp(buffer.current.get(next)!);
      buffer.current.delete(next);
      next = lastAppliedSeq.current + 1;
    }
  }, [applyOp]);

  /**
   * Entry point for every incoming remote_edit. Three cases:
   *   1. seqNum <= lastApplied  → duplicate (already seen), discard silently.
   *   2. seqNum === lastApplied + 1 → next expected op, apply immediately then
   *      flush any ops that were waiting behind it.
   *   3. seqNum > lastApplied + 1 → gap, buffer until missing ops arrive.
   */
  const handleRemoteEdit = useCallback((op: RemoteEditMessage) => {
    if (op.seqNum <= lastAppliedSeq.current) return;          // duplicate — ignore

    if (op.seqNum === lastAppliedSeq.current + 1) {
      applyOp(op);
      flushBuffer();
    } else {
      buffer.current.set(op.seqNum, op);                      // gap — hold until in order
    }
  }, [applyOp, flushBuffer]);

  /**
   * Opens a new WebSocket connection and joins the specified room.
   * Closes any existing connection first and clears the buffer so stale ops
   * from a previous session are not replayed into the new one.
   */
  const join = useCallback((roomId: string, userName: string) => {
    wsRef.current?.close();
    buffer.current.clear();

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    setStatus('connecting');

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', roomId, userName } satisfies ClientMessage));
    };

    ws.onmessage = (event) => {
      const msg: ServerMessage = JSON.parse(event.data as string);

      if (msg.type === 'room_state') {
        // Seeds lastAppliedSeq to the room's current sequence position so the
        // buffer ignores any ops that were applied before this client joined.
        lastAppliedSeq.current = msg.seqNum;
        setUsers(msg.users);
        setStatus('joined');
      }
      if (msg.type === 'user_joined') setUsers((prev) => [...prev, msg.user]);
      // Remove by connection id, not name — two users may share a display name.
      if (msg.type === 'user_left')   setUsers((prev) => prev.filter((u) => u.id !== msg.userId));
      if (msg.type === 'remote_edit') handleRemoteEdit(msg);
    };

    ws.onclose = () => { setStatus('idle'); setUsers([]); buffer.current.clear(); };
    ws.onerror = () => setStatus('error');
  }, [wsUrl, handleRemoteEdit]);

  const leave = useCallback(() => {
    if (!wsRef.current) return;
    wsRef.current.send(JSON.stringify({ type: 'leave' } satisfies ClientMessage));
    wsRef.current.close();
  }, []);

  /**
   * Sends a full document snapshot to the server.
   * opId is a client-generated unique ID used by the server for duplicate
   * detection — if the same opId arrives twice, the second is discarded.
   */
  const sendEdit = useCallback((content: string) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      const opId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      ws.send(JSON.stringify({ type: 'edit', content, opId } satisfies ClientMessage));
    }
  }, []);

  // Close the WebSocket when the component unmounts to prevent memory leaks
  // and dangling connections.
  useEffect(() => () => { wsRef.current?.close(); }, []);

  return { status, users, join, leave, sendEdit };
}
