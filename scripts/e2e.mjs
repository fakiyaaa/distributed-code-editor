// End-to-end fault-tolerance test. Runs the real server and real SyncClients
// (the same code the browser uses) through every failure mode in one session:
//
//   1. lossy network  — 50% of messages dropped in both directions, 20%
//                       duplicated, up to 200ms delay, while everyone types
//   2. partition      — alice and bob go silent (no close event, new
//                       connections refused) for 4s while everyone types
//   3. server restart — the server process is killed and restarted with
//                       empty memory while clients keep typing offline
//   4. late joiner    — a new client joins the rebuilt server
//
// Passes when every client is joined with an empty outbox and all replicas
// hold identical text containing every character anyone typed.
//
//   npm run test:e2e

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const WebSocket = require(path.join(root, 'node_modules/ws'));
const { RGADoc, SyncClient, SEED_TEXT } = require(path.join(root, 'packages/shared/dist'));

const PORT = 3980 + Math.floor(Math.random() * 10);
const LOSS = { drop: 0.5, dup: 0.2, maxDelayMs: 200 };
const SCRIPTS = {
  alice: ['const a = 1;\n', 'let b = 2;\n', '// alice\n'],
  bob:   ['let total = 0;\n', 'total += a;\n', '// bob\n'],
  carol: ['// TODO: refactor\n', '/* note */\n', '// carol\n'],
  dave:  ['return total;\n', 'if (a) b++;\n', '// dave\n'],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1).padStart(5)}s] ${msg}`);
const T0 = Date.now();

// ---- server -------------------------------------------------------------

function startServer() {
  // Own process group, so killing it also kills the node child under npx.
  const proc = spawn('npx', ['ts-node-dev', '--transpile-only', '-r', 'tsconfig-paths/register', 'src/index.ts'], {
    cwd: path.join(root, 'apps/server'),
    env: { ...process.env, PORT: String(PORT) },
    detached: true,
  });
  return new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => d.toString().includes('listening') && resolve(proc));
    proc.on('exit', (c) => reject(new Error(`server exited (${c})`)));
  });
}
const stopServer = (proc) => { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ } };

// ---- clients ------------------------------------------------------------

function client(name, { lossy = true } = {}) {
  const net = { partitioned: false, lossy };
  const stats = { dropped: 0, reconnects: 0 };

  // Partition: a socket wrapper that silently swallows traffic both ways and
  // refuses new connections, the way a real network split behaves.
  const createSocket = (url) => {
    const real = new WebSocket(url);
    const s = {
      get readyState() { return real.readyState; },
      send: (d) => { if (!net.partitioned) real.send(d); },
      close: () => real.close(),
      onopen: null, onmessage: null, onclose: null, onerror: null,
    };
    real.onopen = (e) => (net.partitioned ? real.terminate() : s.onopen?.(e));
    real.onmessage = (e) => { if (!net.partitioned) s.onmessage?.(e); };
    real.onclose = (e) => s.onclose?.(e);
    real.onerror = (e) => s.onerror?.(e);
    return s;
  };

  // Loss: drop / delay / duplicate every data message in both directions.
  const injectFault = (deliver) => {
    if (!net.lossy) return deliver();
    if (Math.random() < LOSS.drop) { stats.dropped++; return; }
    setTimeout(deliver, Math.random() * LOSS.maxDelayMs);
    if (Math.random() < LOSS.dup) setTimeout(deliver, Math.random() * LOSS.maxDelayMs);
  };

  const doc = new RGADoc(name, SEED_TEXT);
  let last = 'idle';
  const sync = new SyncClient({
    url: `ws://localhost:${PORT}`, createSocket, doc, injectFault,
    retryTickMs: 50, heartbeatMs: 300, deadAfterMs: 2000,
    outbox: { baseMs: 200, maxMs: 1000 }, syncGraceMs: 300, syncRetryMs: 600,
    reconnectBaseMs: 200, reconnectMaxMs: 1000,
    onStateChange: () => {
      if (sync.status === 'reconnecting' && last !== 'reconnecting') stats.reconnects++;
      last = sync.status;
    },
  });
  sync.join('e2e', name);

  return {
    name, net, doc, sync, stats, typed: '',
    async type(text) {
      for (const ch of text) {
        const len = doc.toString().length;
        sync.sendEdit(doc.localInsert(Math.floor(Math.random() * (len + 1)), ch));
        this.typed += ch;
        await sleep(Math.random() * 40);
      }
    },
  };
}

const typeAll = (clients, part) => Promise.all(clients.map((c) => c.type(SCRIPTS[c.name][part])));
const sorted = (s) => [...s].sort().join('');

// ---- scenario -----------------------------------------------------------

let server = await startServer();
let ok = false;
const clients = Object.keys(SCRIPTS).map((n) => client(n));
try {
  await sleep(500);

  log('phase 1: 50% loss both ways, 20% duplicates, delays — everyone types');
  await typeAll(clients, 0);

  log('phase 2: partition alice + bob for 4s — everyone keeps typing');
  const cut = clients.filter((c) => c.name === 'alice' || c.name === 'bob');
  cut.forEach((c) => { c.net.partitioned = true; });
  await Promise.all([typeAll(clients, 1), sleep(4000)]);
  log(`  during partition: ${clients.map((c) => `${c.name}=${c.sync.status}`).join(' ')}`);
  cut.forEach((c) => { c.net.partitioned = false; });
  log('  partition healed');

  log('phase 3: server restart — clients keep typing while it is down');
  stopServer(server);
  await typeAll(clients, 2);
  server = await startServer();
  log('  server back (empty memory)');

  log('phase 4: late joiner on a clean link');
  clients.push(client('late', { lossy: false }));

  const deadline = Date.now() + 60_000;
  const settled = () => clients.every((c) => c.sync.status === 'joined' && c.sync.unsent === 0) &&
    clients.every((c) => c.doc.toString() === clients[0].doc.toString());
  while (!settled() && Date.now() < deadline) await sleep(100);
  log('settled\n');

  const expected = sorted(SEED_TEXT + clients.map((c) => c.typed).join(''));
  for (const c of clients) {
    console.log(`  ${c.name.padEnd(6)} ${c.sync.status.padEnd(12)} len=${c.doc.toString().length} ` +
      `unsent=${c.sync.unsent} dropped=${c.stats.dropped} reconnects=${c.stats.reconnects}`);
  }
  const texts = clients.map((c) => c.doc.toString());
  const converged = texts.every((t) => t === texts[0]);
  const complete = texts.every((t) => sorted(t) === expected);
  console.log(`\n  converged: ${converged ? 'yes' : 'NO'}   no text lost: ${complete ? 'yes' : 'NO'}`);
  ok = converged && complete && settled();
} finally {
  clients.forEach((c) => c.sync.destroy());
  stopServer(server);
}
console.log(ok ? 'PASS ✓' : 'FAIL ✗');
process.exit(ok ? 0 : 1);
