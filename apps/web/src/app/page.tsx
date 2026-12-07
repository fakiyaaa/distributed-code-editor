'use client';

import { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import RoomPanel from '@/components/RoomPanel';
import InstructionsPanel from '@/components/InstructionsPanel';
import { useSyncClient } from '@/hooks/useSyncClient';
import { useFaultSimulator } from '@/hooks/useFaultSimulator';
import { RGADoc, SEED_TEXT, type EditorChange } from '@dce/shared';

const CodeEditor = dynamic(() => import('@/components/CodeEditor'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-gray-400">
      Loading editor...
    </div>
  ),
});

const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:3001';

// Stable id for this tab, kept across reloads (sessionStorage is per tab, so
// two tabs act as two people). The server uses it to recognise a room's owner.
function tabKey(): string {
  if (typeof window === 'undefined') return '';
  let key = sessionStorage.getItem('dce-client-key');
  if (!key) {
    key = crypto.randomUUID();
    sessionStorage.setItem('dce-client-key', key);
  }
  return key;
}

// The room lives in the address bar (?room=…) and the name in localStorage,
// so a reload rejoins automatically and the address doubles as an invite link.
const NAME_KEY = 'dce-name';
function setRoomInUrl(roomId: string | null) {
  const url = new URL(window.location.href);
  if (roomId) url.searchParams.set('room', roomId); else url.searchParams.delete('room');
  window.history.replaceState(null, '', url);
}

export default function Home() {
  // This tab's replica of the document. Every replica (tabs, server, bots)
  // seeds SEED_TEXT with the same reserved ids, so it merges instead of duplicating.
  // The site id is random per tab and keeps ids unique across replicas.
  const docRef = useRef<RGADoc | null>(null);
  if (!docRef.current) {
    const siteId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    docRef.current = new RGADoc(siteId, SEED_TEXT);
  }
  const doc = docRef.current;

  // Set by CodeEditor once Monaco is mounted; replays CRDT changes into it.
  const applyToEditorRef = useRef<((changes: EditorChange[]) => void) | null>(null);

  // Faults are injected at the socket inside SyncClient, beneath the outbox, so
  // dropped edits are recovered by retransmission.
  const { injectFault, config, setConfig } = useFaultSimulator();

  const [clientKey] = useState(tabKey);
  const { status, users, unsent, attempt, join, leave, sendEdit } = useSyncClient(
    WS_URL, doc, (changes) => applyToEditorRef.current?.(changes), injectFault, { clientKey },
  );

  // The instructions panel joins the same room's companion room. If one of
  // its edits is refused (it arrived after the lock), the panel is remounted
  // with a fresh replica, which loads the server's copy.
  const [room, setRoom] = useState<{ roomId: string; userName: string } | null>(null);
  const [panelGeneration, setPanelGeneration] = useState(0);
  const [panelReset, setPanelReset] = useState(false);
  const handleJoin = (roomId: string, userName: string) => {
    join(roomId, userName);
    setRoom({ roomId, userName });
    localStorage.setItem(NAME_KEY, userName);
    setRoomInUrl(roomId);
  };
  const handleLeave = () => {
    leave();
    setRoom(null);
    setRoomInUrl(null);
  };

  // On load: rejoin if the address names a room and we know the user's name;
  // with only a room (an invite link), prefill it and let them type a name.
  const [prefill, setPrefill] = useState({ roomId: '', userName: '' });
  useEffect(() => {
    const roomId = new URLSearchParams(window.location.search).get('room')?.trim() ?? '';
    const userName = localStorage.getItem(NAME_KEY) ?? '';
    setPrefill({ roomId, userName });
    if (roomId && userName) handleJoin(roomId, userName);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleRejected = () => {
    setPanelGeneration((g) => g + 1);
    setPanelReset(true);
    setTimeout(() => setPanelReset(false), 6000);
  };

  return (
    <div className="flex h-screen flex-col bg-gray-900 text-white">
      <header className="flex items-center border-b border-gray-700 px-4 py-2">
        <span className="font-mono text-sm font-semibold text-gray-200">
          Distributed Code Editor
        </span>
      </header>
      <div className="flex flex-1 overflow-hidden">
        <InstructionsPanel
          key={panelGeneration}
          wsUrl={WS_URL}
          room={room}
          clientKey={clientKey}
          injectFault={injectFault}
          onRejected={handleRejected}
          reset={panelReset}
        />
        <main className="flex-1 overflow-hidden">
          <CodeEditor
            doc={doc}
            onLocalOps={sendEdit}
            onReady={(apply) => { applyToEditorRef.current = apply; }}
          />
        </main>
        <RoomPanel
          status={status}
          users={users}
          unsent={unsent}
          attempt={attempt}
          room={room}
          prefill={prefill}
          onJoin={handleJoin}
          onLeave={handleLeave}
          faultConfig={config}
          onFaultChange={setConfig}
        />
      </div>
    </div>
  );
}
