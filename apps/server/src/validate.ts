/**
 * Checks that an incoming WebSocket message has the shape the protocol
 * promises before the server acts on it. The server is public, so anything
 * can arrive: TypeScript types say nothing about what a client really sent.
 * A malformed op that reached the server's CRDT replica would end up in every
 * snapshot it hands out, so bad messages are rejected here, whole.
 */

import type { CharId, ClientMessage, Op } from '@dce/shared';

export const LIMITS = {
  roomId: 120,          // characters (100 typed + a suffix like #instructions)
  userName: 50,
  opId: 100,
  clientKey: 100,
  siteId: 100,
  opsPerMessage: 200_000,   // a full-document restore after a server restart is one message
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number, min = 1): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function isCharId(v: unknown): v is CharId {
  return isObj(v) && isStr(v.site, LIMITS.siteId) && isCount(v.clock);
}

function isOp(v: unknown): v is Op {
  if (!isObj(v) || !isCharId(v.id)) return false;
  if (v.type === 'delete') return true;
  // One UTF-16 code unit per insert, as RGADoc produces them.
  return v.type === 'insert' && isStr(v.value, 1) && (v.after === null || isCharId(v.after));
}

/** Parses and checks a raw message; returns null if it isn't a valid ClientMessage. */
export function parseClientMessage(raw: string): ClientMessage | null {
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!isObj(m)) return null;

  switch (m.type) {
    case 'join':
      if (!isStr(m.roomId, LIMITS.roomId) || !isStr(m.userName, LIMITS.userName)) return null;
      if (m.clientKey !== undefined && !isStr(m.clientKey, LIMITS.clientKey)) return null;
      return { type: 'join', roomId: m.roomId, userName: m.userName, ...(m.clientKey ? { clientKey: m.clientKey } : {}) };
    case 'edit':
      return isStr(m.opId, LIMITS.opId) && Array.isArray(m.ops) &&
        m.ops.length <= LIMITS.opsPerMessage && m.ops.every(isOp)
        ? { type: 'edit', opId: m.opId, ops: m.ops } : null;
    case 'set_lock':
      return typeof m.locked === 'boolean' ? { type: 'set_lock', locked: m.locked } : null;
    case 'sync_request':
      return isCount(m.fromSeq) ? { type: 'sync_request', fromSeq: m.fromSeq } : null;
    case 'leave':
    case 'ping':
      return { type: m.type };
    default:
      return null;
  }
}
