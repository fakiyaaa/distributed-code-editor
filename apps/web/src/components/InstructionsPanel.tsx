'use client';

import { useEffect, useRef } from 'react';
import dynamic from 'next/dynamic';
import { RGADoc, instructionsRoom, seedFor, type EditorChange } from '@dce/shared';
import { useSyncClient, type FaultInjector } from '@/hooks/useSyncClient';

const CodeEditor = dynamic(() => import('./CodeEditor'), { ssr: false });

interface InstructionsPanelProps {
  wsUrl: string;
  room: { roomId: string; userName: string } | null;   // null until the user joins
  clientKey: string;
  injectFault?: FaultInjector;
  onRejected: () => void;   // an edit arrived after the lock; the parent remounts this panel
  reset: boolean;           // just remounted after a rejection: tell the user why
}

/**
 * Shared instructions (e.g. the interview question), shown beside the code.
 * Everyone can edit it until the room's owner locks it; the owner can unlock
 * it again at any time. It is a second CRDT document synced over its own
 * companion room, so it gets the same offline, retry and catch-up behaviour
 * as the code editor.
 */
export default function InstructionsPanel({ wsUrl, room, clientKey, injectFault, onRejected, reset }: InstructionsPanelProps) {
  const docRef = useRef<RGADoc | null>(null);
  const roomId = room ? instructionsRoom(room.roomId) : '';
  if (!docRef.current) {
    const siteId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    docRef.current = new RGADoc(siteId, seedFor(instructionsRoom('')));
  }
  const doc = docRef.current;
  const applyRef = useRef<((changes: EditorChange[]) => void) | null>(null);

  const { status, access, join, leave, sendEdit, setLock } = useSyncClient(
    wsUrl, doc, (changes) => applyRef.current?.(changes), injectFault, { clientKey, onRejected },
  );

  useEffect(() => {
    if (!room) return;
    join(roomId, room.userName);
    return () => leave();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId, room?.userName]);

  const joined = room !== null && status !== 'idle';
  const readOnly = access.locked && !access.isOwner;

  return (
    <aside className="flex w-80 flex-col border-r border-gray-700 bg-gray-800">
      <div className="flex items-center justify-between border-b border-gray-700 px-3 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-gray-400">
          Instructions {access.locked && <span title="Locked">🔒</span>}
        </h2>
        {joined && access.isOwner && (
          <button
            className={`rounded px-2 py-0.5 text-xs font-medium ${
              access.locked ? 'border border-gray-600 text-gray-300 hover:border-blue-500' : 'bg-blue-600 hover:bg-blue-500'
            }`}
            onClick={() => setLock(!access.locked)}
            disabled={status !== 'joined'}
          >
            {access.locked ? 'Unlock' : 'Lock'}
          </button>
        )}
      </div>

      {joined ? (
        <>
          <p className="px-3 py-1.5 text-xs text-gray-500">
            {access.locked
              ? access.isOwner ? 'Locked: only you can edit.' : `Locked by ${access.owner}: read only.`
              : access.isOwner ? 'Everyone can edit. Lock it when it’s ready.' : `Everyone can edit until ${access.owner} locks it.`}
          </p>
          {reset && (
            <p className="mx-3 mb-1 rounded bg-yellow-900/40 px-2 py-1 text-xs text-yellow-300">
              Your last change arrived after the panel was locked, so it wasn’t saved.
            </p>
          )}
          <div className="flex-1 overflow-hidden">
            <CodeEditor
              doc={doc}
              onLocalOps={sendEdit}
              onReady={(apply) => { applyRef.current = apply; }}
              language="markdown"
              readOnly={readOnly}
              compact
            />
          </div>
        </>
      ) : (
        <p className="p-3 text-sm text-gray-500">
          Join a room to see and edit its instructions. Whoever opens a room first owns its panel.
        </p>
      )}
    </aside>
  );
}
