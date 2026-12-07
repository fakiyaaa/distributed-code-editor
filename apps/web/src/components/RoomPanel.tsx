'use client';

import { useEffect, useState } from 'react';
import type { RoomStatus } from '@/hooks/useSyncClient';
import type { FaultConfig } from '@/hooks/useFaultSimulator';
import type { User } from '@dce/shared';
import FaultSimulator from './FaultSimulator';

const statusLabel: Record<RoomStatus, string> = {
  idle:       'Not connected',
  connecting: 'Connecting…',
  joined:     'Connected',
  reconnecting: 'Reconnecting…',
};

interface RoomPanelProps {
  status:        RoomStatus;
  users:         User[];
  unsent:        number;           // edit batches not yet acknowledged by the server
  attempt:       number;           // reconnect attempt, while reconnecting
  room:          { roomId: string; userName: string } | null;   // the room we're in
  prefill:       { roomId: string; userName: string };          // from the invite link / last visit
  onJoin:        (roomId: string, userName: string) => void;
  onLeave:       () => void;
  faultConfig:   FaultConfig;
  onFaultChange: (config: FaultConfig) => void;
}

export default function RoomPanel({ status, users, unsent, attempt, room, prefill, onJoin, onLeave, faultConfig, onFaultChange }: RoomPanelProps) {
  const [roomId,   setRoomId]   = useState('');
  const [userName, setUserName] = useState('');
  const [copied,   setCopied]   = useState(false);
  useEffect(() => {
    setRoomId(prefill.roomId);
    setUserName(prefill.userName);
  }, [prefill]);

  const copyInvite = async () => {
    const url = new URL(window.location.href);
    url.searchParams.set('room', room!.roomId);
    await navigator.clipboard.writeText(url.toString());
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleJoin = () => {
    if (roomId.trim() && userName.trim()) onJoin(roomId.trim(), userName.trim());
  };

  return (
    <aside className="flex w-56 flex-col gap-4 border-l border-gray-700 bg-gray-800 p-4">
      <h2 className="text-xs font-semibold uppercase tracking-widest text-gray-400">
        Room
      </h2>

      {/* While reconnecting we stay in the room view: editing continues offline. */}
      {status === 'idle' || status === 'connecting' ? (
        <div className="flex flex-col gap-2">
          <input
            className="rounded bg-gray-700 px-2 py-1 text-sm text-white placeholder-gray-500 outline-none focus:ring-1 focus:ring-blue-500"
            placeholder="Room ID"
            maxLength={100}
            value={roomId}
            onChange={(e) => setRoomId(e.target.value)}
          />
          <input
            className="rounded bg-gray-700 px-2 py-1 text-sm text-white placeholder-gray-500 outline-none focus:ring-1 focus:ring-blue-500"
            placeholder="Your name"
            maxLength={50}
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleJoin()}
          />
          <button
            className="rounded bg-blue-600 py-1 text-sm font-medium hover:bg-blue-500 disabled:opacity-40"
            onClick={handleJoin}
            disabled={status === 'connecting'}
          >
            {status === 'connecting' ? 'Joining…' : 'Join'}
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <p className="text-xs text-gray-400">
              <span className="font-medium text-white">{room?.roomId}</span>
              {room && <span className="text-gray-500"> as {room.userName}</span>}
            </p>
            <button
              className="self-start text-xs text-blue-400 hover:text-blue-300"
              onClick={copyInvite}
            >
              {copied ? 'Link copied ✓' : 'Copy invite link'}
            </button>
            {status === 'reconnecting' ? (
              <p className="text-xs text-yellow-400">
                {statusLabel[status]} (attempt {attempt}) — edits are kept
              </p>
            ) : (
              <p className="text-xs text-green-400">{statusLabel[status]}</p>
            )}
            <p className={`text-xs ${unsent > 0 ? 'text-yellow-400' : 'text-gray-500'}`}>
              Unsent edits: {unsent}
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium uppercase tracking-widest text-gray-400">
              Users ({users.length})
            </p>
            {users.map((u) => (
              <p key={u.id} className="truncate text-sm text-gray-200">{u.name}</p>
            ))}
          </div>

          <button
            className="mt-auto rounded border border-gray-600 py-1 text-xs text-gray-400 hover:border-red-500 hover:text-red-400"
            onClick={onLeave}
          >
            Leave room
          </button>
        </>
      )}

      <FaultSimulator config={faultConfig} onChange={onFaultChange} />
    </aside>
  );
}
