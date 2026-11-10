// Run with: npm test -w packages/shared
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Outbox } from './outbox';

const ids = (xs: { opId: string }[]) => xs.map((x) => x.opId);

test('new batches are due immediately, in insertion order', () => {
  const o = new Outbox();
  o.add('a', [], 0);
  o.add('b', [], 0);
  assert.deepEqual(ids(o.takeDue(0)), ['a', 'b']);
});

test('unacked batches retry with exponential backoff, capped', () => {
  const o = new Outbox({ baseMs: 100, maxMs: 400 });
  o.add('a', [], 0);
  const sendTimes: number[] = [];
  for (let t = 0; t <= 1500; t += 10) if (o.takeDue(t).length) sendTimes.push(t);
  // delays: 100, 200, 400, 400, 400 …
  assert.deepEqual(sendTimes.slice(0, 6), [0, 100, 300, 700, 1100, 1500]);
});

test('acked batches are never resent; duplicate acks are harmless', () => {
  const o = new Outbox({ baseMs: 100 });
  o.add('a', [], 0);
  o.takeDue(0);
  assert.equal(o.ack('a'), true);
  assert.equal(o.ack('a'), false);
  assert.equal(o.size, 0);
  assert.deepEqual(o.takeDue(10_000), []);
});

test('resetTimers makes everything due again (rejoin)', () => {
  const o = new Outbox({ baseMs: 1000 });
  o.add('a', [], 0);
  o.takeDue(0);
  assert.deepEqual(o.takeDue(500), []);
  o.resetTimers(500);
  assert.deepEqual(ids(o.takeDue(500)), ['a']);
});
