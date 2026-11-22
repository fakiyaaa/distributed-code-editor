/**
 * Exponential backoff with jitter for reconnect attempts.
 *
 * Delays double from `baseMs` up to `maxMs`, and each is randomised by
 * ±`jitter` (0.5 → between 50% and 150%). Jitter matters after a server
 * restart: every client disconnects at the same instant, and without it they
 * would all retry in lockstep and hit the server at the same moments.
 */
export class Backoff {
  private attempts = 0;

  constructor(
    private readonly baseMs = 500,
    private readonly maxMs = 10_000,
    private readonly jitter = 0.5,
    private readonly random: () => number = Math.random,
  ) {}

  /** Attempts made since the last reset. */
  get attempt(): number { return this.attempts; }

  /** Delay before the next attempt. */
  next(): number {
    const delay = Math.min(this.baseMs * 2 ** this.attempts, this.maxMs);
    this.attempts++;
    return delay * (1 - this.jitter + this.random() * 2 * this.jitter);
  }

  /** Call after a successful connection. */
  reset(): void { this.attempts = 0; }
}
