// Run with: npm test -w apps/server
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RGADoc } from '@dce/shared';
import { LIMITS, parseClientMessage } from './validate';

const parse = (m: unknown) => parseClientMessage(JSON.stringify(m));

test('accepts every message a real client sends', () => {
  const doc = new RGADoc('alice', 'hi');
  const ops = [...doc.localInsert(2, '!'), ...doc.localDelete(0, 1)];
  assert.deepEqual(parse({ type: 'join', roomId: 'r', userName: 'alice' }), { type: 'join', roomId: 'r', userName: 'alice' });
  assert.deepEqual(parse({ type: 'edit', opId: 'x1', ops }), { type: 'edit', opId: 'x1', ops });
  assert.ok(parse({ type: 'edit', opId: 'restore', ops: doc.snapshot() }));    // full-document restore
  assert.ok(parse({ type: 'sync_request', fromSeq: 0 }));
  assert.ok(parse({ type: 'ping' }));
  assert.ok(parse({ type: 'leave' }));
  assert.deepEqual(parse({ type: 'join', roomId: 'r', userName: 'a', clientKey: 'k1' }), { type: 'join', roomId: 'r', userName: 'a', clientKey: 'k1' });
  assert.deepEqual(parse({ type: 'set_lock', locked: true }), { type: 'set_lock', locked: true });
});

test('drops extra fields instead of passing them on', () => {
  assert.deepEqual(parse({ type: 'join', roomId: 'r', userName: 'a', admin: true }), { type: 'join', roomId: 'r', userName: 'a' });
});

test('rejects malformed or unknown messages', () => {
  for (const raw of ['not json', '42', 'null', '[]', '{}', '{"type":"shutdown"}']) {
    assert.equal(parseClientMessage(raw), null, raw);
  }
  assert.equal(parse({ type: 'join', roomId: '', userName: 'a' }), null);
  assert.equal(parse({ type: 'join', roomId: 'r'.repeat(LIMITS.roomId + 1), userName: 'a' }), null);
  assert.equal(parse({ type: 'join', roomId: 'r', userName: 7 }), null);
  assert.equal(parse({ type: 'sync_request', fromSeq: -1 }), null);
  assert.equal(parse({ type: 'sync_request', fromSeq: 1.5 }), null);
  assert.equal(parse({ type: 'sync_request' }), null);
  assert.equal(parse({ type: 'set_lock', locked: 'yes' }), null);
  assert.equal(parse({ type: 'join', roomId: 'r', userName: 'a', clientKey: 5 }), null);
});

test('rejects edits with bad ops, so they never reach the server replica', () => {
  const id = { site: 's', clock: 1 };
  const bad = [
    { type: 'insert', id, after: null, value: '' },                // no character
    { type: 'insert', id, after: null, value: 'ab' },              // more than one unit
    { type: 'insert', id, value: 'a' },                            // missing anchor
    { type: 'insert', id: { site: 's', clock: -1 }, after: null, value: 'a' },
    { type: 'insert', id: { site: 's', clock: 'x' }, after: null, value: 'a' },
    { type: 'insert', id, after: { site: 1, clock: 1 }, value: 'a' },
    { type: 'delete' },
    { type: 'move', id },
    null,
  ];
  for (const op of bad) assert.equal(parse({ type: 'edit', opId: 'x', ops: [op] }), null, JSON.stringify(op));
  assert.equal(parse({ type: 'edit', ops: [] }), null);                         // no opId
  assert.equal(parse({ type: 'edit', opId: 'x', ops: 'abc' }), null);
});
