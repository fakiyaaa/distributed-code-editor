/**
 * Launches N bots, each in its own process, and reports on them.
 *
 *   npm run bots                     # 5 bots via the chaos proxy (ws://localhost:4000)
 *   npm run bots -- --count 10
 *   npm run bots -- --url ws://localhost:3001     # straight to the server
 *
 * Prints a status line per bot every 2s. When every script has finished, it
 * waits for the replicas to settle, then checks that all of them hold
 * identical text (same hash) with nothing left unsent.
 */

import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { BotConfig, BotStatus } from './bot-process';
import { BOT_NAMES } from './script';

const arg = (flag: string, fallback: string) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const count = Math.min(Number(arg('--count', '5')), BOT_NAMES.length);
const url = arg('--url', 'ws://localhost:4000');
const room = arg('--room', `bots-${Date.now().toString(36)}`);
const seed = Number(arg('--seed', '42'));
const settleMs = Number(arg('--settle', '60000'));

const T0 = Date.now();
const clock = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(3)}s`;
const latest = new Map<string, BotStatus>();
const children: ChildProcess[] = [];

console.log(`launching ${count} bots → ${url}  room "${room}"  seed ${seed}\n`);
BOT_NAMES.slice(0, count).forEach((name, i) => {
  const cfg: BotConfig = { name, url, room, seed: seed * 1000 + i };
  const child = fork(path.join(__dirname, 'bot-process.js'), [], { env: { ...process.env, BOT_CONFIG: JSON.stringify(cfg) } });
  child.on('message', (m: BotStatus) => latest.set(m.name, m));
  children.push(child);
});

const line = (s: BotStatus) =>
  `${s.name.padEnd(6)} ${s.status.padEnd(12)} ${s.done ? 'done ' : 'typing'} ` +
  `len=${String(s.text.length).padStart(4)} hash=${s.hash} unsent=${s.unsent}`;

const ticker = setInterval(() => {
  console.log(`[${clock()}]`);
  for (const s of latest.values()) console.log(`       ${line(s)}`);
}, 2000);

const all = () => [...latest.values()];
const scriptsDone = () => latest.size === count && all().every((s) => s.done);
const settled = () => scriptsDone() &&
  all().every((s) => s.status === 'joined' && s.unsent === 0 && s.hash === all()[0].hash);

(async () => {
  while (!scriptsDone()) await new Promise((r) => setTimeout(r, 250));
  console.log(`[${clock()}] all scripts finished — waiting for replicas to settle`);
  const deadline = Date.now() + settleMs;
  while (!settled() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  clearInterval(ticker);

  const ok = settled();
  console.log(`\n[${clock()}] ${ok ? `ALL ${count} REPLICAS CONVERGED ✓` : 'replicas did NOT converge ✗'}\n`);
  for (const s of all()) {
    console.log(`  ${line(s)}  typed=${s.inserted} deleted=${s.deleted}` +
      (s.skipped.length ? `  skipped: ${s.skipped.map((t) => JSON.stringify(t)).join(', ')}` : ''));
  }
  console.log(`\nfinal document (${all()[0]?.name}):\n${'─'.repeat(60)}\n${all()[0]?.text}${'─'.repeat(60)}`);

  children.forEach((c) => c.send({ type: 'stop' }));
  setTimeout(() => process.exit(ok ? 0 : 1), 500);
})();
