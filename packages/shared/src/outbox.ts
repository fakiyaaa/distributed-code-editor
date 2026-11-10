/**
 * Outbox for at-least-once delivery of edit batches.
 *
 * Every batch stays here until the server acknowledges its opId. Unacked
 * batches are re-sent with exponential backoff (base, 2×base, 4×base, … up to
 * max). Combined with server-side de-duplication by opId, this gives
 * effectively exactly-once delivery to the room over a lossy link.
 *
 * Time is passed in explicitly so the logic is deterministic and testable.
 */

import type { Op } from './crdt';

export interface PendingEdit {
  opId: string;
  ops: Op[];
  attempts: number;     // how many times it has been handed out for sending
  nextRetryAt: number;  // ms timestamp when it is next due
}

export interface OutboxOptions {
  baseMs?: number;      // first retry delay
  maxMs?: number;       // cap on retry delay
}

export class Outbox {
  private pending = new Map<string, PendingEdit>();   // insertion order = send order
  private readonly baseMs: number;
  private readonly maxMs: number;

  constructor({ baseMs = 1000, maxMs = 8000 }: OutboxOptions = {}) {
    this.baseMs = baseMs;
    this.maxMs = maxMs;
  }

  get size(): number { return this.pending.size; }

  /** Queues a batch; it is due immediately. */
  add(opId: string, ops: Op[], now: number): void {
    this.pending.set(opId, { opId, ops, attempts: 0, nextRetryAt: now });
  }

  /** Removes an acknowledged batch. Returns false for unknown/duplicate acks. */
  ack(opId: string): boolean {
    return this.pending.delete(opId);
  }

  /**
   * Returns batches due for (re)sending and schedules their next retry.
   * Callers should send every returned batch.
   */
  takeDue(now: number): PendingEdit[] {
    const due: PendingEdit[] = [];
    for (const p of this.pending.values()) {
      if (p.nextRetryAt > now) continue;
      p.nextRetryAt = now + Math.min(this.baseMs * 2 ** p.attempts, this.maxMs);
      p.attempts++;
      due.push(p);
    }
    return due;
  }

  /** Makes every pending batch due now — used after (re)joining a room. */
  resetTimers(now: number): void {
    for (const p of this.pending.values()) p.nextRetryAt = now;
  }
}
