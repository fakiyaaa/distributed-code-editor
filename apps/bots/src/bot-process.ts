/**
 * Entry point for one bot running in its own Node process (forked by run.ts).
 * Reads its configuration from BOT_CONFIG, runs its script, reports status to
 * the parent over IPC every 500ms, and keeps syncing after the script ends
 * until the parent says stop — so it still receives everyone else's edits.
 */

import { WebSocket } from 'ws';
import type { SocketLike } from '@dce/shared';
import { Bot } from './bot';
import { BOT_SCRIPTS } from './script';

export interface BotConfig { name: string; url: string; room: string; seed: number; charDelayMs?: [number, number] }

export interface BotStatus {
  type: 'status';
  name: string;
  status: string;                       // SyncClient status
  done: boolean;                        // script finished
  text: string;
  hash: string;
  unsent: number;
  inserted: number;
  deleted: number;
  skipped: string[];
}

/** FNV-1a 32-bit — a short fingerprint for comparing replicas at a glance. */
export function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

const cfg: BotConfig = JSON.parse(process.env.BOT_CONFIG ?? '{}');
const bot = new Bot({
  ...cfg,
  script: BOT_SCRIPTS[cfg.name] ?? [],
  createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
});

const report = () => {
  const text = bot.doc.toString();
  const status: BotStatus = {
    type: 'status', name: cfg.name, status: bot.sync.status, done: bot.done,
    text, hash: hash(text), unsent: bot.sync.unsent,
    inserted: bot.inserted, deleted: bot.deleted, skipped: bot.skipped,
  };
  process.send?.(status);
};

const timer = setInterval(report, 500);
process.on('message', (msg: { type: string }) => {
  if (msg.type !== 'stop') return;
  clearInterval(timer);
  report();
  bot.stop();
  setTimeout(() => process.exit(0), 100);
});
process.on('disconnect', () => process.exit(0));   // parent died

bot.run().catch((err) => { console.error(`[${cfg.name}]`, err); process.exit(1); });
