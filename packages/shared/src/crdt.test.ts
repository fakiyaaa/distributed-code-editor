// Run with: npm test -w packages/shared
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RGADoc, type Op } from './crdt';

const SEED = 'hello';

test('local insert and delete', () => {
  const d = new RGADoc('a', SEED);
  d.localInsert(5, ' world');
  d.localDelete(0, 1);
  assert.equal(d.toString(), 'ello world');
});

test('replicas with the same seed share character ids', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  b.applyRemote(a.localInsert(5, '!'));
  assert.equal(b.toString(), 'hello!');
});

test('concurrent inserts at the same position converge', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const opsA = a.localInsert(5, 'AAA');
  const opsB = b.localInsert(5, 'BBB');
  a.applyRemote(opsB);
  b.applyRemote(opsA);
  assert.equal(a.toString(), b.toString());
  assert.match(a.toString(), /AAA/);           // neither user's text is lost
  assert.match(a.toString(), /BBB/);
});

test('duplicate ops are ignored', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const ops = [...a.localInsert(0, 'x'), ...a.localDelete(1, 1)];
  b.applyRemote(ops);
  b.applyRemote(ops);
  b.applyRemote(ops);
  assert.equal(b.toString(), a.toString());
});

test('ops arriving before their dependency are buffered', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const ops = a.localInsert(5, 'xyz');
  const del = a.localDelete(6, 1);              // delete 'y'
  b.applyRemote([...del, ...ops].reverse());    // fully reversed order
  assert.equal(b.pendingCount, 0);
  assert.equal(b.toString(), 'helloxz');
});

test('insert next to a concurrently deleted char survives', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const del = a.localDelete(4, 1);              // a deletes 'o'
  const ins = b.localInsert(5, '!');            // b appends after 'o'
  a.applyRemote(ins);
  b.applyRemote(del);
  assert.equal(a.toString(), 'hell!');
  assert.equal(b.toString(), 'hell!');
});

test('editor changes replay to the same text', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  let mirror = b.toString();                    // simulates Monaco on replica b
  const changes = b.applyRemote([...a.localInsert(2, 'XY'), ...a.localDelete(0, 1)]);
  for (const c of changes) {
    mirror = c.kind === 'insert'
      ? mirror.slice(0, c.index) + c.text + mirror.slice(c.index)
      : mirror.slice(0, c.index) + mirror.slice(c.index + c.length);
  }
  assert.equal(mirror, b.toString());
});

test('snapshot rebuilds the document on a fresh replica', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  a.applyRemote(b.localInsert(5, ' there'));
  a.localDelete(0, 1);
  a.localInsert(0, 'J');
  const fresh = new RGADoc('c', SEED);
  fresh.applyRemote(a.snapshot());
  assert.equal(fresh.toString(), a.toString());
  assert.equal(fresh.pendingCount, 0);
});

test('snapshot merges with unsynced local edits instead of overwriting', () => {
  const server = new RGADoc('server', SEED);
  server.applyRemote(new RGADoc('b', SEED).localInsert(0, '>> '));
  const late = new RGADoc('late', SEED);
  const mine = late.localInsert(5, '!');         // typed before catching up
  late.applyRemote(server.snapshot());
  server.applyRemote(mine);
  assert.equal(late.toString(), '>> hello!');
  assert.equal(late.toString(), server.toString());
});

test('snapshot carries ops still waiting on a dependency', () => {
  const a = new RGADoc('a', SEED);
  const first = a.localInsert(5, 'X');
  const second = a.localInsert(6, 'Y');           // anchored on X
  const server = new RGADoc('server', SEED);
  server.applyRemote(second);                     // X was lost; Y waits
  const late = new RGADoc('late', SEED);
  late.applyRemote(server.snapshot());            // joins now
  late.applyRemote(first);                        // X finally arrives
  assert.equal(late.toString(), 'helloXY');
});

test('anchored cursor survives remote inserts and deletes', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const cursor = a.anchorAt(2);                    // between 'he' and 'llo'
  a.applyRemote(b.localInsert(0, '>>> '));         // someone types before it
  assert.equal(a.cursorIndex(cursor), 6);
  a.applyRemote(b.localDelete(5, 1));              // the char before the cursor is deleted
  assert.equal(a.cursorIndex(cursor), 5);
  assert.equal(a.toString().slice(0, a.cursorIndex(cursor)), '>>> h');
  assert.equal(a.cursorIndex(null), 0);
});

test('insert after a concurrently deleted anchor stays in place', () => {
  const a = new RGADoc('a', SEED);
  const b = new RGADoc('b', SEED);
  const typed = a.localInsert(5, 'XY');            // a types "XY" after "hello"
  b.applyRemote(typed);
  const cursor = typed[1].id;                     // a's cursor: after 'Y'
  a.applyRemote(b.localDelete(0, 7));             // b deletes everything, incl. "XY"
  a.applyRemote(b.localInsert(0, 'new'));          // ...and types new text
  a.localInsertAfter(cursor, '!');                 // a keeps typing at its cursor
  // '!' lands where a's cursor was (after the deleted "XY"), not inside b's text.
  assert.equal(a.toString(), 'new!');
  assert.equal(a.cursorIndex(cursor), 3);
});

// ---- randomized convergence ------------------------------------------------

/** Small seeded PRNG so failures are reproducible. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

test('fuzz: shuffled, duplicated delivery always converges', () => {
  for (let run = 0; run < 50; run++) {
    const rand = rng(run + 1);
    const sites = ['a', 'b', 'c', 'd'];
    const docs = sites.map((s) => new RGADoc(s, SEED));
    const inbox: Op[][] = docs.map(() => []);
    const mirrors = docs.map((d) => d.toString());       // what each editor would show
    const deliver = (j: number, batch: Op[]) => {
      for (const c of docs[j].applyRemote(batch)) {
        const m = mirrors[j];
        mirrors[j] = c.kind === 'insert'
          ? m.slice(0, c.index) + c.text + m.slice(c.index)
          : m.slice(0, c.index) + m.slice(c.index + c.length);
      }
    };

    for (let step = 0; step < 200; step++) {
      const i = Math.floor(rand() * docs.length);
      const d = docs[i];
      const len = d.toString().length;

      // Local edit: mostly inserts so the doc grows.
      let ops: Op[];
      if (len > 0 && rand() < 0.35) {
        ops = d.localDelete(Math.floor(rand() * len), 1);
      } else {
        ops = d.localInsert(Math.floor(rand() * (len + 1)), String.fromCharCode(97 + Math.floor(rand() * 26)));
      }
      mirrors[i] = d.toString();                         // local edit already in the editor
      docs.forEach((_, j) => { if (j !== i) inbox[j].push(...ops); });

      // Occasionally deliver a random subset of each inbox, possibly duplicated.
      if (rand() < 0.3) {
        docs.forEach((_, j) => {
          const n = Math.floor(rand() * (inbox[j].length + 1));
          const batch = inbox[j].splice(0, n);
          if (rand() < 0.3) batch.push(...batch.slice(0, 2));   // duplicates
          deliver(j, batch.sort(() => rand() - 0.5));            // reorder
        });
      }
    }

    // Network heals: deliver everything left, shuffled.
    docs.forEach((_, j) => deliver(j, inbox[j].sort(() => rand() - 0.5)));

    const text = docs[0].toString();
    docs.forEach((d, j) => {
      assert.equal(d.pendingCount, 0, `run ${run}: replica ${j} has pending ops`);
      assert.equal(d.toString(), text, `run ${run}: replica ${j} diverged`);
      assert.equal(mirrors[j], text, `run ${run}: editor mirror ${j} out of sync`);
    });
  }
});
