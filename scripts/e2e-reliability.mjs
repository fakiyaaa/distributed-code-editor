// End-to-end reliability test: real server, several clients, lossy network
// in BOTH directions, plus a late joiner.
//
// Each client types a script at random positions. Every message it sends after
// joining is dropped / delayed / duplicated, and every data message it
// receives (remote edits, acks, sync responses, pongs) is dropped / delayed
// too. Lost outgoing edits must be recovered by outbox retransmission, lost
// incoming ones by seqNum gap detection + sync_request. After typing, a late
// client joins and must receive the whole document from the server snapshot.
//
// Passes when every outbox drains and all replicas (late joiner included) hold
// identical text containing every character every client typed.
//
//   npm run test:e2e                     # full protocol (should PASS)
//   npm run test:e2e -- --no-recovery    # send-once, no catch-up (shows loss)

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const WebSocket = require(path.join(root, 'node_modules/ws'));
const { RGADoc, Outbox, SeqTracker, SEED_TEXT } = require(path.join(root, 'packages/shared/dist'));

const PORT = 3990 + Math.floor(Math.random() * 9);
const NO_RECOVERY = process.argv.includes('--no-recovery');
const FAULTS = { outDrop: 0.5, inDrop: 0.5, dup: 0.2, maxDelayMs: 200 };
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

/** Drops with probability p, otherwise runs fn after a random delay (maybe twice). */
function faulty(p, fn, stats, key) {
  if (Math.random() < p) { stats[key]++; return; }
  setTimeout(fn, Math.random() * FAULTS.maxDelayMs);
  if (Math.random() < FAULTS.dup) setTimeout(fn, Math.random() * FAULTS.maxDelayMs);
}

function client(name, { faults = true } = {}) {
  const doc = new RGADoc(name, SEED_TEXT);
  const outbox = new Outbox({ baseMs: 200, maxMs: 1000 });
  const tracker = new SeqTracker(300, 600);
  const ws = new WebSocket(`ws://localhost:${PORT}`);
  const stats = { outDropped: 0, inDropped: 0, syncs: 0 };
  const outP = faults ? FAULTS.outDrop : 0;
  const inP = faults ? FAULTS.inDrop : 0;

  const send = (msg) => {
    const payload = JSON.stringify(msg);
    faulty(outP, () => ws.readyState === WebSocket.OPEN && ws.send(payload), stats, 'outDropped');
  };
  const tick = () => {
    const now = Date.now();
    for (const { opId, ops } of outbox.takeDue(now)) {
      send({ type: 'edit', ops, opId });
      if (NO_RECOVERY) outbox.ack(opId);          // baseline: fire and forget
    }
    if (!NO_RECOVERY && tracker.shouldRequestSync(now)) {
      stats.syncs++;
      send({ type: 'sync_request', fromSeq: tracker.contiguous });
    }
  };
  let timers = [];

  const handleData = (msg) => {
    const now = Date.now();
    if (msg.type === 'remote_edit') { doc.applyRemote(msg.ops); tracker.observe(msg.seqNum, now); }
    if (msg.type === 'ack') { outbox.ack(msg.opId); tracker.observe(msg.seqNum, now); }
    if (msg.type === 'sync_response') { doc.applyRemote(msg.ops); tracker.coveredUpTo(msg.seqNum, now); }
    if (msg.type === 'pong') tracker.heardOf(msg.seqNum, now);
  };

  const ready = new Promise((resolve) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'room_state') {
        doc.applyRemote(msg.snapshot);
        tracker.reset(msg.seqNum);
        timers = [setInterval(tick, 50), setInterval(() => send({ type: 'ping' }), 300)];
        resolve();
      } else {
        faulty(inP, () => handleData(msg), stats, 'inDropped');
      }
    });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', roomId: 'e2e', userName: name })));
  });

  return {
    name, doc, outbox, tracker, stats, ready,
    edit(ops) { outbox.add(`${name}-${Math.random()}`, ops, Date.now()); tick(); },
    close() { timers.forEach(clearInterval); ws.close(); },
  };
}

const sorted = (s) => [...s].sort().join('');

const server = await startServer();
let ok = false;
try {
  const clients = Object.keys(SCRIPTS).map((n) => client(n));
  await Promise.all(clients.map((c) => c.ready));

  // Everyone types concurrently, at random positions.
  await Promise.all(clients.map(async (c) => {
    for (const ch of SCRIPTS[c.name]) {
      const len = c.doc.toString().length;
      c.edit(c.doc.localInsert(Math.floor(Math.random() * (len + 1)), ch));
      await sleep(Math.random() * 40);
    }
  }));

  // A late joiner on a clean link: must get everything from the snapshot.
  const late = client('late', { faults: false });
  await late.ready;
  clients.push(late);

  // Wait until every outbox is drained and every replica has caught up.
  // With 50% loss each way a retry succeeds ~25% of the time, so a few
  // batches need many attempts; 45s keeps the odds of timing out negligible.
  const deadline = Date.now() + 45_000;
  const settled = () => clients.every((c) => c.outbox.size === 0) &&
    clients.every((c) => c.doc.toString() === clients[0].doc.toString());
  while (!settled() && Date.now() < deadline) await sleep(100);

  const expected = sorted(SEED_TEXT + Object.values(SCRIPTS).join(''));
  for (const c of clients) {
    const s = c.stats;
    console.log(`${c.name.padEnd(6)} len=${c.doc.toString().length} unacked=${c.outbox.size} ` +
      `outDropped=${s.outDropped} inDropped=${s.inDropped} syncRequests=${s.syncs}`);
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
