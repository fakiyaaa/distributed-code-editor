/**
 * A scripted automated user. Runs the same SyncClient as the browser, keeps
 * its own CRDT replica, and works through a script of editing actions at a
 * human-like pace — including occasional typos it backspaces over.
 *
 * Its cursor is anchored to a character id (not an index), so other users'
 * concurrent edits move the text around it without moving it, as in Monaco.
 */

import { RGADoc, SEED_SITE, SEED_TEXT, SyncClient, type CharId, type SocketLike } from '@dce/shared';
import type { Action } from './script';

export interface BotOptions {
  name: string;
  url: string;                          // usually the chaos proxy
  room: string;
  seed: number;                         // makes typing rhythm and typos reproducible
  script: Action[];
  createSocket: (url: string) => SocketLike;
  charDelayMs?: [number, number];       // per-keystroke delay range
  typoRate?: number;                    // chance a keystroke is a typo, then fixed
  markerTimeoutMs?: number;             // how long to wait for text another bot writes
}

/** Small seeded PRNG (mulberry32). */
export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Where `end` puts the cursor: after the last character of the seed text.
 * Anchoring to the current last character would attach to whatever another
 * bot is typing there at that moment and interleave with it; the seed's last
 * character is a fixed anchor, so each appended block stays contiguous.
 */
const END_OF_SEED: CharId | null = SEED_TEXT.length ? { site: SEED_SITE, clock: SEED_TEXT.length } : null;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Bot {
  readonly doc: RGADoc;
  readonly sync: SyncClient;
  inserted = 0;                         // characters this bot typed (typos included)
  deleted = 0;                          // characters this bot deleted
  done = false;
  readonly skipped: string[] = [];      // actions whose target text never appeared
  private cursor: CharId | null = null;
  private startedAt = 0;
  private readonly random: () => number;

  constructor(private readonly o: BotOptions) {
    this.random = rng(o.seed);
    // Unique site id per run, so ids never collide with an earlier run.
    const site = `${o.name}.${Math.floor(Math.random() * 36 ** 4).toString(36)}`;
    this.doc = new RGADoc(site, SEED_TEXT);
    this.sync = new SyncClient({
      url: `${o.url}${o.url.includes('?') ? '&' : '?'}name=${o.name}`,
      createSocket: o.createSocket,
      doc: this.doc,
      heartbeatMs: 1000, deadAfterMs: 4000, syncGraceMs: 800, syncRetryMs: 1500,
      outbox: { baseMs: 400, maxMs: 2000 }, reconnectBaseMs: 300, reconnectMaxMs: 2000,
    });
  }

  async run(): Promise<void> {
    this.startedAt = Date.now();
    this.sync.join(this.o.room, this.o.name);
    for (const action of this.o.script) await this.exec(action);
    this.done = true;
  }

  stop(): void { this.sync.destroy(); }

  private async exec(a: Action): Promise<void> {
    switch (a.type) {
      case 'type':  return this.typeText(a.text);
      case 'pause': return sleep(a.ms);
      case 'at':    return sleep(this.startedAt + a.s * 1000 - Date.now());
      case 'start': this.cursor = null; return;
      case 'end':   this.cursor = END_OF_SEED; return;
      case 'goto': {
        const at = await this.find(a.marker);
        if (at < 0) return;
        this.cursor = this.doc.anchorAt(at + (a.before ? 0 : a.marker.length));
        return;
      }
      case 'replace': {
        const at = await this.find(a.find);
        if (at < 0) return;
        this.cursor = this.doc.anchorAt(at + a.find.length);
        await this.backspace(a.find.length);
        return this.typeText(a.with);
      }
      case 'backspace': return this.backspace(a.count);
    }
  }

  /** Waits (bounded) for text — possibly written by another bot — to appear. */
  private async find(text: string): Promise<number> {
    const deadline = Date.now() + (this.o.markerTimeoutMs ?? 45_000);
    for (;;) {
      const at = this.doc.toString().indexOf(text);
      if (at >= 0 || Date.now() > deadline) {
        if (at < 0) this.skipped.push(text);
        return at;
      }
      await sleep(250);
    }
  }

  private async typeText(text: string): Promise<void> {
    for (const ch of text) {
      if (ch !== '\n' && this.random() < (this.o.typoRate ?? 0.03)) {
        this.key(String.fromCharCode(97 + Math.floor(this.random() * 26)));   // oops
        await this.pace(2);
        await this.backspace(1);
      }
      this.key(ch);
      await this.pace();
    }
  }

  private key(ch: string): void {
    // Insert after the cursor's own character, even if someone deleted it
    // meanwhile — never after whatever visible text now precedes the index.
    const ops = this.doc.localInsertAfter(this.cursor, ch);
    this.cursor = ops[ops.length - 1].id;
    this.inserted++;
    this.sync.sendEdit(ops);
  }

  private async backspace(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const index = this.doc.cursorIndex(this.cursor);
      if (index === 0) return;
      // The cursor stays anchored to the deleted char, which now sits just
      // after the previous visible one — so it moves back naturally.
      this.cursor = this.doc.anchorAt(index);
      this.sync.sendEdit(this.doc.localDelete(index - 1, 1));
      this.deleted++;
      await this.pace();
    }
  }

  private pace(scale = 1): Promise<void> {
    const [min, max] = this.o.charDelayMs ?? [120, 300];
    return sleep(scale * (min + this.random() * (max - min)));
  }
}
