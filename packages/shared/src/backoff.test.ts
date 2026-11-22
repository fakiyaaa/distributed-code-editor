// Run with: npm test -w packages/shared
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Backoff } from './backoff';

test('delays double up to the cap (no jitter)', () => {
  const b = new Backoff(500, 4000, 0);
  assert.deepEqual([1, 2, 3, 4, 5].map(() => b.next()), [500, 1000, 2000, 4000, 4000]);
  assert.equal(b.attempt, 5);
});

test('jitter keeps each delay within ±50%', () => {
  const low = new Backoff(1000, 10_000, 0.5, () => 0);
  const high = new Backoff(1000, 10_000, 0.5, () => 0.999999);
  assert.equal(low.next(), 500);
  assert.ok(high.next() < 1500 && high.next() > 2999);
});

test('reset starts over from the base delay', () => {
  const b = new Backoff(500, 10_000, 0);
  b.next(); b.next(); b.next();
  b.reset();
  assert.equal(b.attempt, 0);
  assert.equal(b.next(), 500);
});
