'use client';

import { useRef } from 'react';
import dynamic from 'next/dynamic';
import RoomPanel from '@/components/RoomPanel';
import { useRoom } from '@/hooks/useRoom';
import { useFaultSimulator } from '@/hooks/useFaultSimulator';
import { RGADoc, type EditorChange } from '@dce/shared';

const CodeEditor = dynamic(() => import('@/components/CodeEditor'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-gray-400">
      Loading editor...
    </div>
  ),
});

const WS_URL = process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:3001';

const INITIAL_CODE = `// Distributed Code Editor
// Collaborative editing powered by an RGA CRDT.

function greet(name: string): string {
  return \`Hello, \${name}!\`;
}

console.log(greet("world"));
`;

export default function Home() {
  // This tab's replica of the document. Every tab seeds INITIAL_CODE with the
  // same reserved ids, so the starting text merges instead of duplicating.
  // The site id is random per tab and keeps ids unique across replicas.
  const docRef = useRef<RGADoc | null>(null);
  if (!docRef.current) {
    const siteId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    docRef.current = new RGADoc(siteId, INITIAL_CODE);
  }
  const doc = docRef.current;

  // Set by CodeEditor once Monaco is mounted; replays CRDT changes into it.
  const applyToEditorRef = useRef<((changes: EditorChange[]) => void) | null>(null);

  // Faults are injected at the socket inside useRoom, beneath the outbox, so
  // dropped edits are recovered by retransmission.
  const { injectFault, config, setConfig } = useFaultSimulator();

  const { status, users, unsent, join, leave, sendEdit } = useRoom(WS_URL, (ops) => {
    const changes = doc.applyRemote(ops);
    applyToEditorRef.current?.(changes);
  }, injectFault);

  return (
    <div className="flex h-screen flex-col bg-gray-900 text-white">
      <header className="flex items-center border-b border-gray-700 px-4 py-2">
        <span className="font-mono text-sm font-semibold text-gray-200">
          Distributed Code Editor
        </span>
      </header>
      <div className="flex flex-1 overflow-hidden">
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
          onJoin={join}
          onLeave={leave}
          faultConfig={config}
          onFaultChange={setConfig}
        />
      </div>
    </div>
  );
}
