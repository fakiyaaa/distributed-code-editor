'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Outbox, SeqTracker, type ClientMessage, type Op, type ServerMessage, type User } from '@dce/shared';

export type RoomStatus = 'idle' | 'connecting' | 'joined' | 'error';

/** Wraps a network send or receive; may drop, delay or duplicate it (see useFaultSimulator). */
export type FaultInjector = (send: () => void) => void;

// How often the outbox and the sequence tracker are checked.
const RETRY_TICK_MS = 250;
// Heartbeat interval; each pong reports the room's latest seqNum.
const HEARTBEAT_MS = 2000;

/**
 * Manages the WebSocket connection to the collaboration server and relays
 * CRDT ops between the local document and the room.
 *
 * Outgoing edits go through an outbox: each batch is re-sent with backoff
 * until the server acks its opId, so edits survive message loss.
 * Incoming edits are tracked by seqNum: a gap that persists (or a heartbeat
 * showing the server ahead) triggers a sync_request, so missed edits are
 * recovered too. Joining applies the server's snapshot of the document.
 *
 * @param wsUrl - WebSocket server URL (e.g. ws://localhost:3001)
 * @param onRemoteEdit - Called with each batch of remote CRDT ops and the sender's name.
 * @param injectFault - Optional fault injector applied to messages in both directions.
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

  // Which seqNums we have; detects missed edits. Ordering itself is the
  // CRDT's job — it merges ops in any order and ignores duplicates.
  const tracker = useRef(new SeqTracker());

  /** Sends a message after joining, through the fault injector. */
  const sendFaulty = useCallback((msg: ClientMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !joinedRef.current) return;
    const payload = JSON.stringify(msg);
    // The socket may have closed by the time a delayed send fires.
    const send = () => { if (ws.readyState === WebSocket.OPEN) ws.send(payload); };
    (injectFaultRef.current ?? ((s) => s()))(send);
  }, []);

  /** Sends due outbox batches and, if we've fallen behind, a sync request. */
  const flush = useCallback(() => {
    if (!joinedRef.current) return;
    const now = Date.now();
    for (const { opId, ops } of outbox.current.takeDue(now)) sendFaulty({ type: 'edit', ops, opId });
    if (tracker.current.shouldRequestSync(now)) {
      sendFaulty({ type: 'sync_request', fromSeq: tracker.current.contiguous });
    }
  }, [sendFaulty]);

  // Retry timer and heartbeat.
  useEffect(() => {
    const retry = setInterval(flush, RETRY_TICK_MS);
    const beat  = setInterval(() => sendFaulty({ type: 'ping' }), HEARTBEAT_MS);
    return () => { clearInterval(retry); clearInterval(beat); };
  }, [flush, sendFaulty]);

  /** Handles messages that carry document data (subject to incoming faults). */
  const handleData = useCallback((msg: ServerMessage) => {
    const now = Date.now();
    if (msg.type === 'remote_edit') {
      onRemoteEditRef.current?.(msg.ops, msg.userName);
      tracker.current.observe(msg.seqNum, now);
    }
    if (msg.type === 'ack') {
      outbox.current.ack(msg.opId);
      setUnsent(outbox.current.size);
      tracker.current.observe(msg.seqNum, now);
    }
    if (msg.type === 'sync_response') {
      onRemoteEditRef.current?.(msg.ops, '');
      tracker.current.coveredUpTo(msg.seqNum, now);
    }
    if (msg.type === 'pong') tracker.current.heardOf(msg.seqNum, now);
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
        // Merge the server's document (CRDT merge — local edits are kept).
        onRemoteEditRef.current?.(msg.snapshot, '');
        tracker.current.reset(msg.seqNum);
        setUsers(msg.users);
        setStatus('joined');
        // Send anything typed before joining (or left unacked last session) now.
        joinedRef.current = true;
        outbox.current.resetTimers(Date.now());
        flush();
      }
      if (msg.type === 'user_joined') setUsers((prev) => [...prev, msg.user]);
      // Remove by connection id, not name — two users may share a display name.
      if (msg.type === 'user_left')   setUsers((prev) => prev.filter((u) => u.id !== msg.userId));
      if (msg.type === 'remote_edit' || msg.type === 'ack' ||
          msg.type === 'sync_response' || msg.type === 'pong') {
        (injectFaultRef.current ?? ((h) => h()))(() => handleData(msg));
      }
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;   // an older socket closing after a rejoin
      joinedRef.current = false;
      setStatus('idle');
      setUsers([]);
    };
    ws.onerror = () => setStatus('error');
  }, [wsUrl, handleData, flush]);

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
