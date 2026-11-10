'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Outbox, type ClientMessage, type Op, type RemoteEditMessage, type ServerMessage, type User } from '@dce/shared';

export type RoomStatus = 'idle' | 'connecting' | 'joined' | 'error';

/** Wraps a network send; may drop, delay or duplicate it (see useFaultSimulator). */
export type FaultInjector = (send: () => void) => void;

// How often the outbox is checked for batches due to be (re)sent.
const RETRY_TICK_MS = 250;

/**
 * Manages the WebSocket connection to the collaboration server and relays
 * CRDT ops between the local document and the room.
 *
 * Outgoing edits go through an outbox: each batch is re-sent with backoff
 * until the server acks its opId, so edits survive message loss.
 *
 * @param wsUrl - WebSocket server URL (e.g. ws://localhost:3001)
 * @param onRemoteEdit - Called with each batch of remote CRDT ops and the sender's name.
 * @param injectFault - Optional fault injector applied to every edit put on the wire.
 * @returns status, user list, unsent batch count, and join/leave/sendEdit.
 */
export function useRoom(
  wsUrl: string,
  onRemoteEdit?: (ops: Op[], from: string) => void,
  injectFault?: FaultInjector,
) {
  const [status, setStatus] = useState<RoomStatus>('idle');
  const [users,  setUsers]  = useState<User[]>([]);
  const [unsent, setUnsent] = useState(0);
  const wsRef               = useRef<WebSocket | null>(null);
  const joinedRef           = useRef(false);

  // Stored in refs so memoised callbacks always see the latest versions.
  const onRemoteEditRef     = useRef(onRemoteEdit);
  onRemoteEditRef.current   = onRemoteEdit;
  const injectFaultRef      = useRef(injectFault);
  injectFaultRef.current    = injectFault;

  // Unacknowledged edit batches. Survives leave/rejoin, so nothing typed is lost.
  const outbox = useRef(new Outbox());

  // Highest server sequence number seen. Not used to gate delivery: the CRDT
  // merges ops in any order and buffers ones whose dependency is missing.
  // Kept for catch-up after gaps or reconnects (Step 3).
  const latestSeq = useRef<number>(0);

  /** Sends every outbox batch that is due, through the fault injector. */
  const flush = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !joinedRef.current) return;
    for (const { opId, ops } of outbox.current.takeDue(Date.now())) {
      const payload = JSON.stringify({ type: 'edit', ops, opId } satisfies ClientMessage);
      // The socket may have closed by the time a delayed send fires.
      const send = () => { if (ws.readyState === WebSocket.OPEN) ws.send(payload); };
      (injectFaultRef.current ?? ((s) => s()))(send);
    }
  }, []);

  // Retry timer: resends unacked batches whose backoff has expired.
  useEffect(() => {
    const t = setInterval(flush, RETRY_TICK_MS);
    return () => clearInterval(t);
  }, [flush]);

  /**
   * Entry point for every incoming remote_edit. Passes the ops straight to the
   * CRDT — duplicates and out-of-order arrivals are safe there.
   */
  const handleRemoteEdit = useCallback((op: RemoteEditMessage) => {
    latestSeq.current = Math.max(latestSeq.current, op.seqNum);
    onRemoteEditRef.current?.(op.ops, op.userName);
  }, []);

  /**
   * Opens a new WebSocket connection and joins the specified room.
   * Closes any existing connection first.
   */
  const join = useCallback((roomId: string, userName: string) => {
    wsRef.current?.close();
    joinedRef.current = false;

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
        // Send anything typed before joining (or left unacked last session) now.
        joinedRef.current = true;
        outbox.current.resetTimers(Date.now());
        flush();
      }
      if (msg.type === 'ack') {
        latestSeq.current = Math.max(latestSeq.current, msg.seqNum);
        outbox.current.ack(msg.opId);
        setUnsent(outbox.current.size);
      }
      if (msg.type === 'user_joined') setUsers((prev) => [...prev, msg.user]);
      // Remove by connection id, not name — two users may share a display name.
      if (msg.type === 'user_left')   setUsers((prev) => prev.filter((u) => u.id !== msg.userId));
      if (msg.type === 'remote_edit') handleRemoteEdit(msg);
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;   // an older socket closing after a rejoin
      joinedRef.current = false;
      setStatus('idle');
      setUsers([]);
    };
    ws.onerror = () => setStatus('error');
  }, [wsUrl, handleRemoteEdit, flush]);

  const leave = useCallback(() => {
    if (!wsRef.current) return;
    wsRef.current.send(JSON.stringify({ type: 'leave' } satisfies ClientMessage));
    wsRef.current.close();
  }, []);

  /**
   * Queues a batch of CRDT ops in the outbox and sends it if connected.
   * opId is a client-generated batch ID; resends reuse it so the server can
   * discard duplicates.
   */
  const sendEdit = useCallback((ops: Op[]) => {
    const opId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    outbox.current.add(opId, ops, Date.now());
    setUnsent(outbox.current.size);
    flush();
  }, [flush]);

  // Close the WebSocket when the component unmounts to prevent memory leaks
  // and dangling connections.
  useEffect(() => () => { wsRef.current?.close(); }, []);

  return { status, users, unsent, join, leave, sendEdit };
}
