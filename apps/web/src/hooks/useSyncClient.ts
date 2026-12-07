'use client';

import { useEffect, useReducer, useRef } from 'react';
import { SyncClient, type EditorChange, type FaultInjector, type RGADoc, type SocketLike } from '@dce/shared';

export type { FaultInjector };
export type RoomStatus = SyncClient['status'];

/**
 * React wrapper around SyncClient, which implements the sync protocol
 * (outbox retransmission, catch-up, heartbeat). This hook only owns the
 * client's lifetime and re-renders when its state changes.
 *
 * @param wsUrl - WebSocket server URL (e.g. ws://localhost:3001)
 * @param doc - This tab's CRDT replica.
 * @param onRemoteChanges - Called with visible changes from remote ops, for the editor.
 * @param injectFault - Optional fault injector applied to messages in both directions.
 * @param options - clientKey (stable id, identifies the room owner) and onRejected
 *   (an edit was refused because the room is locked).
 * @returns status, user list, unsent batch count, reconnect attempt, access
 *   (owner / lock), and join/leave/sendEdit/setLock.
 */
export function useSyncClient(
  wsUrl: string,
  doc: RGADoc,
  onRemoteChanges?: (changes: EditorChange[]) => void,
  injectFault?: FaultInjector,
  options: { clientKey?: string; onRejected?: () => void } = {},
) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  // Latest callbacks, read through refs so the client is created only once.
  const onRemoteChangesRef = useRef(onRemoteChanges);
  onRemoteChangesRef.current = onRemoteChanges;
  const injectFaultRef = useRef(injectFault);
  injectFaultRef.current = injectFault;
  const onRejectedRef = useRef(options.onRejected);
  onRejectedRef.current = options.onRejected;

  const clientRef = useRef<SyncClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new SyncClient({
      url: wsUrl,
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      doc,
      onRemoteChanges: (changes) => onRemoteChangesRef.current?.(changes),
      onStateChange: rerender,
      injectFault: (deliver) => (injectFaultRef.current ?? ((d) => d()))(deliver),
      clientKey: options.clientKey,
      onRejected: () => onRejectedRef.current?.(),
    });
  }
  const client = clientRef.current;

  // Close the connection on unmount. join() restarts the client's timers, so
  // React StrictMode's mount → unmount → mount in development is harmless.
  useEffect(() => () => client.destroy(), [client]);

  // Skip the backoff wait when the browser says the network is back or the
  // tab becomes visible again (e.g. the laptop woke up).
  useEffect(() => {
    const retry = () => { if (document.visibilityState === 'visible') client.reconnectNow(); };
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [client]);

  return {
    status:   client.status,
    users:    client.users,
    unsent:   client.unsent,
    attempt:  client.attempt,
    access:   client.access,
    setLock:  (locked: boolean) => client.setLock(locked),
    join:     (roomId: string, userName: string) => client.join(roomId, userName),
    leave:    () => client.leave(),
    sendEdit: client.sendEdit.bind(client),
  };
}
