// End-to-end reliability test: real server, several clients, lossy network.
//
// Each client types a script at random positions while its outgoing edits are
// dropped / delayed / duplicated and the server's acks back to it are dropped.
// Passes when every outbox drains and all replicas hold identical text that
// contains every character every client typed.
//
//   npm run test:e2e                 # with retransmission (should PASS)
//   npm run test:e2e -- --no-retry   # send-once baseline (shows text loss)

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const WebSocket = require(path.join(root, 'node_modules/ws'));
const { RGADoc, Outbox } = require(path.join(root, 'packages/shared/dist'));

const PORT = 3990 + Math.floor(Math.random() * 9);
const NO_RETRY = process.argv.includes('--no-retry');
const FAULTS = { drop: 0.5, dup: 0.2, maxDelayMs: 200, ackDrop: 0.5 };
const SEED = 'function main() {\n}\n';
const SCRIPTS = {
  alice: 'const a = 1;\n',
  bob:   'let total = 0;\n',
  carol: '// TODO: refactor\n',
  dave:  'return total + a;\n',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer() {
  const proc = spawn('npx', ['ts-node-dev', '--transpile-only', '-r', 'tsconfig-paths/register', 'src/index.ts'], {
    cwd: path.join(root, 'apps/server'),
    env: { ...process.env, PORT: String(PORT) },
  });
  return new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => d.toString().includes('listening') && resolve(proc));
    proc.on('exit', (c) => reject(new Error(`server exited (${c})`)));
  });
}

function client(name) {
  const doc = new RGADoc(name, SEED);
  const outbox = new Outbox({ baseMs: 200, maxMs: 1000 });
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const stats = { sent: 0, dropped: 0, acksDropped: 0 };

  const faultySend = (payload) => {
    stats.sent++;
    if (Math.random() < FAULTS.drop) { stats.dropped++; return; }
    const send = () => ws.readyState === WebSocket.OPEN && ws.send(payload);
    setTimeout(send, Math.random() * FAULTS.maxDelayMs);
    if (Math.random() < FAULTS.dup) setTimeout(send, Math.random() * FAULTS.maxDelayMs);
  };
  const flush = () => {
    for (const { opId, ops } of outbox.takeDue(Date.now())) {
      faultySend(JSON.stringify({ type: 'edit', ops, opId }));
      if (NO_RETRY) outbox.ack(opId);      // baseline: fire and forget
    }
  };
  const timer = setInterval(flush, 50);

  ws.on('message', (data) => {
    const msg = JSON.parse(data);
    if (msg.type === 'remote_edit') doc.applyRemote(msg.ops);
    if (msg.type === 'ack') {
      if (Math.random() < FAULTS.ackDrop) { stats.acksDropped++; return; }
      outbox.ack(msg.opId);
    }
  });

  const ready = new Promise((r) => ws.on('open', () => {
    ws.send(JSON.stringify({ type: 'join', roomId: 'e2e', userName: name }));
    setTimeout(r, 100);
  }));

  return {
    name, doc, outbox, stats, ready,
    edit(ops) { outbox.add(`${name}-${Math.random()}`, ops, Date.now()); flush(); },
    close() { clearInterval(timer); ws.close(); },
  };
}

const sorted = (s) => [...s].sort().join('');

const server = await startServer();
let ok = false;
try {
  const clients = Object.keys(SCRIPTS).map(client);
  await Promise.all(clients.map((c) => c.ready));

  // Everyone types concurrently, at random positions.
  await Promise.all(clients.map(async (c) => {
    for (const ch of SCRIPTS[c.name]) {
      const len = c.doc.toString().length;
      c.edit(c.doc.localInsert(Math.floor(Math.random() * (len + 1)), ch));
      await sleep(Math.random() * 40);
    }
  }));

  // Wait for every outbox to drain (bounded).
  const deadline = Date.now() + 20_000;
  while (clients.some((c) => c.outbox.size > 0) && Date.now() < deadline) await sleep(100);
  await sleep(500);   // let final broadcasts land

  const expected = sorted(SEED + Object.values(SCRIPTS).join(''));
  for (const c of clients) {
    const t = c.doc.toString();
    console.log(`${c.name.padEnd(6)} len=${t.length} unacked=${c.outbox.size} ` +
      `sent=${c.stats.sent} dropped=${c.stats.dropped} acksDropped=${c.stats.acksDropped}`);
  }
  const texts = clients.map((c) => c.doc.toString());
  const converged = texts.every((t) => t === texts[0]);
  const complete = texts.every((t) => sorted(t) === expected);
  console.log(`\nconverged: ${converged ? 'yes' : 'NO'}   no text lost: ${complete ? 'yes' : 'NO'}`);
  ok = converged && complete;
  clients.forEach((c) => c.close());
} finally {
  server.kill();
}
console.log(ok ? 'PASS ✓' : 'FAIL ✗');
process.exit(ok ? 0 : 1);
