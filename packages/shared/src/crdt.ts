/**
 * RGA (Replicated Growable Array) — a sequence CRDT for collaborative text.
 *
 * Every character gets a permanent, globally unique id (site + Lamport clock)
 * and records which character it was inserted after. Deletes only mark a
 * character as a tombstone, so later inserts that reference it still have an
 * anchor. Because placement depends only on ids, every replica that applies
 * the same set of ops — in any order, any number of times — ends up with the
 * same text.
 */

export interface CharId {
  site: string;   // replica that created the character
  clock: number;  // Lamport clock at creation
}

export interface InsertOp { type: 'insert'; id: CharId; after: CharId | null; value: string }
export interface DeleteOp { type: 'delete'; id: CharId }
export type Op = InsertOp | DeleteOp;

/** An index-based change for the editor, produced when a remote op takes effect. */
export type EditorChange =
  | { kind: 'insert'; index: number; text: string }
  | { kind: 'delete'; index: number; length: number };

interface Node { id: CharId; value: string; after: CharId | null; deleted: boolean }

/** Site id used for the shared starting text, so every replica seeds identical ids. */
export const SEED_SITE = 'seed';

// Split by UTF-16 code unit (not code point) so indices match Monaco's offsets.
const units = (s: string) => Array.from({ length: s.length }, (_, i) => s[i]);

const key = (id: CharId) => `${id.clock}@${id.site}`;

/** Total order on ids: higher clock wins; ties broken by site. Positive if a > b. */
export function compareIds(a: CharId, b: CharId): number {
  if (a.clock !== b.clock) return a.clock - b.clock;
  return a.site < b.site ? -1 : a.site > b.site ? 1 : 0;
}

export class RGADoc {
  private nodes: Node[] = [];                 // document order, tombstones included
  private byId = new Map<string, Node>();
  private pending: Op[] = [];                 // ops whose anchor/target hasn't arrived yet
  private clock = 0;

  constructor(readonly siteId: string, seed = '') {
    let after: CharId | null = null;
    for (const value of units(seed)) {
      const id: CharId = { site: SEED_SITE, clock: ++this.clock };
      this.integrate({ type: 'insert', id, after, value });
      after = id;
    }
  }

  toString(): string {
    let s = '';
    for (const n of this.nodes) if (!n.deleted) s += n.value;
    return s;
  }

  /**
   * The full replica state as ops: every character (tombstones included) as
   * an insert in document order, then a delete for each tombstone. Applying it
   * with applyRemote merges into any replica — nothing local is overwritten —
   * so it serves both late joiners and clients that fell too far behind.
   * Document order guarantees each anchor precedes the chars that use it.
   * Pending ops are included too: they were already received (and broadcast)
   * but wait on a dependency, and the receiver must hold them the same way.
   */
  snapshot(): Op[] {
    const ops: Op[] = this.nodes.map((n) => ({ type: 'insert', id: n.id, after: n.after, value: n.value }));
    for (const n of this.nodes) if (n.deleted) ops.push({ type: 'delete', id: n.id });
    return ops.concat(this.pending);
  }

  // ---- stable cursors -------------------------------------------------------

  /**
   * A cursor that survives remote edits: the id of the character just before
   * visible `index` (null = start of document). Positions shift as others
   * type; ids don't.
   */
  anchorAt(index: number): CharId | null {
    return index === 0 ? null : this.visibleNodeAt(index - 1).id;
  }

  /**
   * Current visible index of a cursor anchored after `anchor`. If that
   * character has since been deleted, the cursor stays where it was.
   */
  cursorIndex(anchor: CharId | null): number {
    if (anchor === null) return 0;
    const node = this.byId.get(key(anchor));
    if (!node) return this.toString().length;
    const before = this.visibleIndexOf(node);       // visible chars before it
    return node.deleted ? before : before + 1;
  }

  /** Number of ops waiting for a missing dependency (useful for debugging/tests). */
  get pendingCount(): number { return this.pending.length; }

  // ---- local edits --------------------------------------------------------

  /** Inserts `text` at visible `index`; returns the ops to broadcast. */
  localInsert(index: number, text: string): Op[] {
    return this.localInsertAfter(this.anchorAt(index), text);
  }

  /**
   * Inserts `text` directly after a character id (null = start), even if that
   * character has been deleted meanwhile. Use with a stable cursor: inserting
   * by index would attach to whichever visible character precedes the cursor,
   * which may belong to someone who concurrently edited around it.
   */
  localInsertAfter(anchor: CharId | null, text: string): Op[] {
    const ops: Op[] = [];
    let after = anchor;
    for (const value of units(text)) {
      const op: InsertOp = { type: 'insert', id: { site: this.siteId, clock: ++this.clock }, after, value };
      this.integrate(op);
      ops.push(op);
      after = op.id;
    }
    return ops;
  }

  /** Deletes `length` visible characters starting at `index`; returns the ops to broadcast. */
  localDelete(index: number, length: number): Op[] {
    const targets: Node[] = [];
    for (let i = 0; i < length; i++) targets.push(this.visibleNodeAt(index + i));
    return targets.map((n) => {
      n.deleted = true;
      return { type: 'delete', id: n.id };
    });
  }

  // ---- remote edits -------------------------------------------------------

  /**
   * Applies ops from another replica. Duplicates are ignored; ops whose
   * dependency hasn't arrived are buffered and retried after every success.
   * Returns the visible changes, in order, for the editor to replay.
   */
  applyRemote(ops: Op[]): EditorChange[] {
    const changes: EditorChange[] = [];
    for (const op of ops) {
      this.clock = Math.max(this.clock, op.id.clock);   // Lamport receive rule
      this.tryApply(op, changes);
    }
    return changes;
  }

  private tryApply(op: Op, changes: EditorChange[]) {
    if (!this.isReady(op)) {
      this.pending.push(op);
      return;
    }
    const change = this.integrate(op);
    if (change) changes.push(change);
    this.drainPending(changes);
  }

  /** Re-tries buffered ops until a full pass makes no progress. */
  private drainPending(changes: EditorChange[]) {
    let progressed = true;
    while (progressed && this.pending.length) {
      progressed = false;
      const waiting = this.pending;
      this.pending = [];
      for (const op of waiting) {
        if (this.isReady(op)) {
          const change = this.integrate(op);
          if (change) changes.push(change);
          progressed = true;
        } else {
          this.pending.push(op);
        }
      }
    }
  }

  private isReady(op: Op): boolean {
    if (op.type === 'delete') return this.byId.has(key(op.id));
    return op.after === null || this.byId.has(key(op.after));
  }

  /** Applies a ready op to the sequence. Returns the visible change, or null if it was a no-op. */
  private integrate(op: Op): EditorChange | null {
    if (op.type === 'delete') {
      const node = this.byId.get(key(op.id))!;
      if (node.deleted) return null;                   // already deleted — idempotent
      const index = this.visibleIndexOf(node);
      node.deleted = true;
      return { kind: 'delete', index, length: 1 };
    }

    if (this.byId.has(key(op.id))) return null;       // duplicate insert — idempotent

    // Start right after the anchor, then skip past any characters with a
    // larger id. Those were inserted concurrently at the same anchor (or are
    // descendants of such inserts, which always carry larger Lamport clocks),
    // so every replica places the new character after them consistently.
    let pos = op.after === null ? 0 : this.nodes.indexOf(this.byId.get(key(op.after))!) + 1;
    while (pos < this.nodes.length && compareIds(this.nodes[pos].id, op.id) > 0) pos++;

    const node: Node = { id: op.id, value: op.value, after: op.after, deleted: false };
    this.nodes.splice(pos, 0, node);
    this.byId.set(key(op.id), node);
    return { kind: 'insert', index: this.visibleIndexOf(node), text: op.value };
  }

  private visibleNodeAt(index: number): Node {
    let i = 0;
    for (const n of this.nodes) {
      if (n.deleted) continue;
      if (i === index) return n;
      i++;
    }
    throw new RangeError(`index ${index} out of bounds`);
  }

  private visibleIndexOf(target: Node): number {
    let i = 0;
    for (const n of this.nodes) {
      if (n === target) return i;
      if (!n.deleted) i++;
    }
    return -1;
  }
}
