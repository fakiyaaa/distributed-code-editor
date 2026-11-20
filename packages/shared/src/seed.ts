// Starting text of every room's document. Every replica — browser tabs, the
// server and bots — seeds its RGADoc with this under the reserved 'seed' site,
// so all replicas start with identical character ids and edits anchored to
// the seed text can be applied anywhere.
export const SEED_TEXT = `// Distributed Code Editor
// Collaborative editing powered by an RGA CRDT.

function greet(name: string): string {
  return \`Hello, \${name}!\`;
}

console.log(greet("world"));
`;
