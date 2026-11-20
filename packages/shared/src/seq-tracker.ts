/**
 * Tracks which server sequence numbers a client has seen, to detect missed
 * edits and decide when to ask the server to catch it up.
 *
 * `contiguous` is the highest n such that every edit 1..n has been received
 * (other users' broadcasts and acks of our own edits both count). `latest` is
 * the highest seqNum heard of from any message, including heartbeats. If
 * latest > contiguous for longer than `graceMs`, something was lost and a
 * sync_request(contiguous) is due — re-sent every `retryMs` until answered.
 *
 * Time is passed in explicitly so the logic is deterministic and testable.
 */
export class SeqTracker {
  contiguous = 0;
  latest = 0;
  private above = new Set<number>();          // seen, but past a gap
  private behindSince: number | null = null;
  private lastRequestAt = -Infinity;

  constructor(private graceMs = 1000, private retryMs = 2000) {}

  /** Starts fresh at `seq` — e.g. on join, after applying the room snapshot. */
  reset(seq: number): void {
    this.contiguous = this.latest = seq;
    this.above.clear();
    this.behindSince = null;
    this.lastRequestAt = -Infinity;
  }

  /** Records a received edit's seqNum (a remote_edit, or an ack of ours). */
  observe(seq: number, now: number): void {
    if (seq > this.contiguous) this.above.add(seq);
    this.heardOf(seq, now);
  }

  /** Records that the server is at `seq` (heartbeat) without delivering it. */
  heardOf(seq: number, now: number): void {
    this.latest = Math.max(this.latest, seq);
    this.advance(now);
  }

  /** Everything up to `seq` is now covered (a sync_response was applied). */
  coveredUpTo(seq: number, now: number): void {
    this.contiguous = Math.max(this.contiguous, seq);
    this.heardOf(seq, now);
  }

  /** True when a sync_request should be sent now; records the attempt. */
  shouldRequestSync(now: number): boolean {
    if (this.behindSince === null || now - this.behindSince < this.graceMs) return false;
    if (now - this.lastRequestAt < this.retryMs) return false;
    this.lastRequestAt = now;
    return true;
  }

  private advance(now: number): void {
    for (const s of this.above) if (s <= this.contiguous) this.above.delete(s);
    while (this.above.delete(this.contiguous + 1)) this.contiguous++;

    if (this.latest <= this.contiguous) {
      this.behindSince = null;                // caught up
      this.lastRequestAt = -Infinity;
    } else if (this.behindSince === null) {
      this.behindSince = now;                 // just fell behind; start grace period
    }
  }
}
