// Run with: npm test -w packages/shared
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SeqTracker } from './seq-tracker';

test('in-order delivery never asks for sync', () => {
  const t = new SeqTracker(100, 100);
  for (let s = 1; s <= 5; s++) t.observe(s, s);
  assert.equal(t.contiguous, 5);
  assert.equal(t.shouldRequestSync(10_000), false);
});

test('a short reordering gap closes within the grace period', () => {
  const t = new SeqTracker(100, 100);
  t.observe(2, 0);                        // 1 is late
  assert.equal(t.contiguous, 0);
  assert.equal(t.shouldRequestSync(50), false);
  t.observe(1, 60);
  assert.equal(t.contiguous, 2);
  assert.equal(t.shouldRequestSync(500), false);
});

test('a persistent gap triggers sync after grace, then retries', () => {
  const t = new SeqTracker(100, 300);
  t.observe(1, 0);
  t.observe(3, 0);                        // 2 was lost
  assert.equal(t.shouldRequestSync(99), false);
  assert.equal(t.shouldRequestSync(100), true);
  assert.equal(t.shouldRequestSync(200), false);   // waiting for the reply
  assert.equal(t.shouldRequestSync(400), true);    // reply lost → ask again
  t.coveredUpTo(3, 450);
  assert.equal(t.contiguous, 3);
  assert.equal(t.shouldRequestSync(10_000), false);
});

test('heartbeat reveals a lost trailing edit', () => {
  const t = new SeqTracker(100, 100);
  t.observe(1, 0);
  t.heardOf(2, 10);                       // pong: server is at 2, we never got it
  assert.equal(t.shouldRequestSync(110), true);
});

test('reset starts from the joined position', () => {
  const t = new SeqTracker(100, 100);
  t.observe(5, 0);
  t.reset(10);
  t.observe(11, 1);
  assert.equal(t.contiguous, 11);
  assert.equal(t.shouldRequestSync(10_000), false);
});
