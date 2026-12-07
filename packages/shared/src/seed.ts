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

// Each room has a companion room for its instructions panel (e.g. the
// interview question). It is an ordinary room with its own document; only
// the starting text differs.
const INSTRUCTIONS_SUFFIX = '#instructions';
export const instructionsRoom = (roomId: string) => roomId + INSTRUCTIONS_SUFFIX;

export const INSTRUCTIONS_SEED = `# Instructions

Write the problem, constraints and anything else everyone should see.
When it's ready, the room owner can lock this panel.
`;

/** Starting text for a room's document, which every replica must agree on. */
export const seedFor = (roomId: string) =>
  roomId.endsWith(INSTRUCTIONS_SUFFIX) ? INSTRUCTIONS_SEED : SEED_TEXT;
