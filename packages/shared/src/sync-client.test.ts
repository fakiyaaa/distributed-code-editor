// Run with: npm test -w packages/shared
// SyncClient against fake sockets: the test plays the server by hand, so
// each protocol rule (resend, catch-up, reconnect, restore) is checked alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RGADoc } from './crdt';
import { SyncClient, type SyncClientOptions } from './sync-client';
import type { ClientMessage, ServerMessage } from './index';
import { OPEN, type SocketLike } from './transport';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeSocket implements SocketLike {
  readyState = 0;
  closed = false;
  readonly sent: ClientMessage[] = [];
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; this.readyState = 3; }
  // ---- test side ("the server") ----
  open() { this.readyState = OPEN; this.onopen?.({}); }
  deliver(msg: ServerMessage) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop() { this.readyState = 3; this.onclose?.({}); }
  of<T extends ClientMessage['type']>(type: T) {
    return this.sent.filter((m): m is Extract<ClientMessage, { type: T }> => m.type === type);
  }
}

/** A client with fast timers; `sockets` lists every socket it opened. */
function setup(opts: Partial<SyncClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const doc = new RGADoc('me', 'ab');
  const remote: string[] = [];
  const client = new SyncClient({
    url: 'ws://test', doc,
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    onRemoteChanges: (_c, from) => remote.push(from),
    retryTickMs: 10, heartbeatMs: 1000, syncGraceMs: 30, syncRetryMs: 1000,
    outbox: { baseMs: 40, maxMs: 40 }, reconnectBaseMs: 20, reconnectMaxMs: 20, deadAfterMs: 5000,
    ...opts,
  });
  const last = () => sockets[sockets.length - 1];
  /** Opens the latest socket and answers its join as the server would. */
  const accept = (seqNum = 0, serverEpoch = 'e1', snapshot = new RGADoc('server', 'ab').snapshot()) => {
    last().open();
    last().deliver({
      type: 'room_state', users: [{ id: '1', name: 'me' }], seqNum, snapshot, serverEpoch,
      access: { owner: 'me', isOwner: true, locked: false },
    });
  };
  return { client, doc, sockets, last, accept, remote };
}

test('joins, then sends edits made before and after joining', async () => {
  const { client, doc, last, accept } = setup();
  client.join('room', 'me');
  client.sendEdit(doc.localInsert(0, 'x'));          // typed while still connecting
  assert.equal(client.status, 'connecting');
  accept();
  assert.equal(client.status, 'joined');
  assert.deepEqual(last().of('join'), [{ type: 'join', roomId: 'room', userName: 'me' }]);
  client.sendEdit(doc.localInsert(1, 'y'));
  assert.equal(last().of('edit').length, 2);
  assert.equal(client.unsent, 2);
  client.destroy();
});

test('resends an unacked edit with the same opId until it is acked', async () => {
  const { client, doc, last, accept } = setup();
  client.join('room', 'me'); accept();
  client.sendEdit(doc.localInsert(0, 'x'));
  await sleep(120);
  const edits = last().of('edit');
  assert.ok(edits.length >= 2, `expected resends, got ${edits.length}`);
  assert.ok(edits.every((e) => e.opId === edits[0].opId));
  last().deliver({ type: 'ack', opId: edits[0].opId, seqNum: 1 });
  assert.equal(client.unsent, 0);
  const count = last().of('edit').length;
  await sleep(100);
  assert.equal(last().of('edit').length, count);   // no more resends
  client.destroy();
});

test('applies remote edits once, even if delivered twice', () => {
  const { client, doc, last, accept, remote } = setup();
  client.join('room', 'me'); accept();
  const other = new RGADoc('other', 'ab');
  const msg: ServerMessage = { type: 'remote_edit', ops: other.localInsert(2, 'c'), userName: 'other', opId: 'o1', seqNum: 1 };
  last().deliver(msg);
  last().deliver(msg);
  assert.equal(doc.toString(), 'abc');
  assert.deepEqual(remote, ['other']);
  client.destroy();
});

test('asks for missed edits when a sequence number is skipped', async () => {
  const { client, last, accept } = setup();
  client.join('room', 'me'); accept();
  const other = new RGADoc('other', 'ab');
  last().deliver({ type: 'remote_edit', ops: other.localInsert(0, '1'), userName: 'o', opId: 'o1', seqNum: 1 });
  last().deliver({ type: 'remote_edit', ops: other.localInsert(0, '3'), userName: 'o', opId: 'o3', seqNum: 3 });
  assert.equal(last().of('sync_request').length, 0);    // waits a grace period first
  await sleep(80);
  assert.deepEqual(last().of('sync_request'), [{ type: 'sync_request', fromSeq: 1 }]);
  client.destroy();
});

test('reconnects after an unexpected close and resends unacked edits', async () => {
  const { client, doc, sockets, last, accept } = setup();
  client.join('room', 'me'); accept();
  last().drop();                                       // network failure
  assert.equal(client.status, 'reconnecting');
  client.sendEdit(doc.localInsert(0, 'offline'));      // still editable offline
  await sleep(60);
  assert.equal(sockets.length, 2);
  accept();
  assert.equal(client.status, 'joined');
  assert.equal(last().of('edit').length, 1);
  client.destroy();
});

test('replaces a connection that goes silent without closing', async () => {
  const { client, sockets, accept } = setup({ deadAfterMs: 60 });
  client.join('room', 'me'); accept();
  await sleep(150);                                    // nothing heard: like a partition
  assert.ok(sockets.length >= 2, 'opened a new socket');
  assert.ok(sockets[0].closed);
  client.destroy();
});

test('pushes its whole replica back when the room epoch changes', async () => {
  const { client, doc, last, accept } = setup();
  client.join('room', 'me'); accept(0, 'e1');
  client.sendEdit(doc.localInsert(0, 'x'));
  last().deliver({ type: 'ack', opId: last().of('edit')[0].opId, seqNum: 1 });
  last().drop();
  await sleep(60);
  accept(0, 'e2');                                     // server lost the room
  const restore = last().of('edit').find((e) => e.opId.startsWith('restore-e2'));
  assert.ok(restore, 'sent a restore batch');
  const rebuilt = new RGADoc('server', '');
  rebuilt.applyRemote(restore.ops);
  assert.equal(rebuilt.toString(), doc.toString());
  client.destroy();
});

test('tracks the lock and sends set_lock', () => {
  const { client, last, accept } = setup();
  client.join('room', 'me'); accept();
  client.setLock(true);
  assert.deepEqual(last().of('set_lock'), [{ type: 'set_lock', locked: true }]);
  last().deliver({ type: 'lock_state', locked: true });
  assert.equal(client.access.locked, true);
  client.destroy();
});

test('a rejected edit stops being resent and is reported', async () => {
  let rejected = 0;
  const { client, doc, last, accept } = setup({ onRejected: () => rejected++ });
  client.join('room', 'me'); accept();
  client.sendEdit(doc.localInsert(0, 'late'));
  last().deliver({ type: 'rejected', opId: last().of('edit')[0].opId });
  assert.equal(client.unsent, 0);
  assert.equal(rejected, 1);
  const count = last().of('edit').length;
  await sleep(100);
  assert.equal(last().of('edit').length, count);
  client.destroy();
});

test('leave() says goodbye and does not reconnect', async () => {
  const { client, sockets, last, accept } = setup();
  client.join('room', 'me'); accept();
  client.leave();
  assert.equal(client.status, 'idle');
  assert.deepEqual(last().of('leave'), [{ type: 'leave' }]);
  await sleep(60);
  assert.equal(sockets.length, 1);
});
