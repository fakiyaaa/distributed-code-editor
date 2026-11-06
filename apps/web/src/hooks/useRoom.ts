'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMessage, RemoteEditMessage, ServerMessage, User } from '@dce/shared';

export type RoomStatus = 'idle' | 'connecting' | 'joined' | 'error';

/**
 * Manages the WebSocket connection to the collaboration server.
 *
 * @param wsUrl - WebSocket server URL (e.g. ws://localhost:3001)
 * @param onRemoteEdit - Called with each remote document snapshot and the sender's name.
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

  // Highest server sequence number seen. No longer used to gate delivery:
  // the sender never received its own seq numbers, so gating stalled every
  // client that had typed. Kept for catch-up after gaps or reconnects.
  const latestSeq = useRef<number>(0);

  /**
   * Entry point for every incoming remote_edit.
   */
  const handleRemoteEdit = useCallback((op: RemoteEditMessage) => {
    latestSeq.current = Math.max(latestSeq.current, op.seqNum);
    onRemoteEditRef.current?.(op.content, op.userName);
  }, []);

  /**
   * Opens a new WebSocket connection and joins the specified room.
   * Closes any existing connection first.
   */
  const join = useCallback((roomId: string, userName: string) => {
    wsRef.current?.close();

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    setStatus('connecting');

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', roomId, userName } satisfies ClientMessage));
    };

    ws.onmessage = (event) => {
      const msg: ServerMessage = JSON.parse(event.data as string);

      if (msg.type === 'room_state') {
        latestSeq.current = msg.seqNum;
        setUsers(msg.users);
        setStatus('joined');
      }
      if (msg.type === 'user_joined') setUsers((prev) => [...prev, msg.user]);
      // Remove by connection id, not name — two users may share a display name.
      if (msg.type === 'user_left')   setUsers((prev) => prev.filter((u) => u.id !== msg.userId));
      if (msg.type === 'remote_edit') handleRemoteEdit(msg);
    };

    ws.onclose = () => { setStatus('idle'); setUsers([]); };
    ws.onerror = () => setStatus('error');
  }, [wsUrl, handleRemoteEdit]);

  const leave = useCallback(() => {
    if (!wsRef.current) return;
    wsRef.current.send(JSON.stringify({ type: 'leave' } satisfies ClientMessage));
    wsRef.current.close();
  }, []);

  /**
   * Sends a full document snapshot to the server.
   * opId is a client-generated batch ID; the server will use it to discard
   * duplicates once acknowledgements are added (Step 2).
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
