// Run with: npm test -w apps/chaos
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket, WebSocketServer } from 'ws';
import { ChaosProxy, CLEAN } from './proxy';

const UPSTREAM_PORT = 4590 + Math.floor(Math.random() * 5);
const PROXY_PORT = UPSTREAM_PORT + 10;
let echo: WebSocketServer;
let proxy: ChaosProxy;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens a client through the proxy and records what comes back. */
async function connect(name: string) {
  const ws = new WebSocket(`ws://localhost:${PROXY_PORT}/?name=${name}`);
  const got: string[] = [];
  let closed = false;
  ws.on('message', (d) => got.push(d.toString()));
  ws.on('close', () => { closed = true; });
  await new Promise((r) => ws.once('open', r));
  return { ws, got, isClosed: () => closed };
}

before(async () => {
  // Upstream "server": echoes every frame back.
  echo = new WebSocketServer({ port: UPSTREAM_PORT });
  echo.on('connection', (ws) => ws.on('message', (d) => ws.send(d.toString())));
  proxy = new ChaosProxy({ port: PROXY_PORT, upstreamUrl: `ws://localhost:${UPSTREAM_PORT}` });
  await proxy.ready();
});

after(async () => {
  await proxy.close();
  await new Promise((r) => echo.close(r));
});

test('clean network forwards both ways, in order', async () => {
  proxy.setFaults(CLEAN);
  const c = await connect('a');
  ['1', '2', '3'].forEach((m) => c.ws.send(m));
  await sleep(100);
  assert.deepEqual(c.got, ['1', '2', '3']);
  c.ws.close();
});

test('drop = 1 loses every frame', async () => {
  proxy.setFaults({ ...CLEAN, drop: 1 });
  const c = await connect('b');
  c.ws.send('x');
  await sleep(100);
  assert.deepEqual(c.got, []);
  c.ws.close();
});

test('dup = 1 duplicates in each direction', async () => {
  proxy.setFaults({ ...CLEAN, dup: 1 });
  const c = await connect('c');
  c.ws.send('x');                       // 2 copies up, each echoed and duplicated down
  await sleep(100);
  assert.equal(c.got.length, 4);
  c.ws.close();
});

test('latency delays delivery', async () => {
  proxy.setFaults({ ...CLEAN, latencyMs: 150 });
  const c = await connect('d');
  c.ws.send('x');
  await sleep(100);
  assert.deepEqual(c.got, []);          // still in flight (150ms each way)
  await sleep(300);
  assert.deepEqual(c.got, ['x']);
  c.ws.close();
});

test('per-client faults affect only that client', async () => {
  proxy.setFaults(CLEAN);
  proxy.setFaults({ drop: 1 }, 'lossy');
  const lossy = await connect('lossy');
  const fine = await connect('fine');
  lossy.ws.send('x');
  fine.ws.send('y');
  await sleep(100);
  assert.deepEqual(lossy.got, []);
  assert.deepEqual(fine.got, ['y']);
  lossy.ws.close(); fine.ws.close();
});

test('partition silences a client without closing it; heal resumes', async () => {
  proxy.setFaults(CLEAN);
  const cut = await connect('cut');
  const other = await connect('other');
  proxy.partition(['cut']);
  cut.ws.send('lost');
  other.ws.send('ok');
  await sleep(100);
  assert.deepEqual(cut.got, []);
  assert.equal(cut.isClosed(), false);  // no close event — like an unplugged cable
  assert.deepEqual(other.got, ['ok']);
  proxy.heal();
  cut.ws.send('back');
  await sleep(100);
  assert.deepEqual(cut.got, ['back']);
  cut.ws.close(); other.ws.close();
});

test('kill terminates the named connection', async () => {
  proxy.setFaults(CLEAN);
  const k = await connect('victim');
  proxy.kill(['victim']);
  await sleep(100);
  assert.equal(k.isClosed(), true);
  assert.ok(!proxy.connected.includes('victim'));
});
