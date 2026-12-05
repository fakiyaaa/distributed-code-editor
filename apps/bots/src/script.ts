/**
 * What each automated user wants to write or edit.
 *
 * Bots work on different parts of one small TypeScript file but overlap on
 * purpose: several append at the end at the same moment, and some edit text
 * that other bots wrote (renames, rewording). `goto` / `replace` wait for
 * their target text to appear, so a bot can depend on another's work.
 */

export type Action =
  | { type: 'type'; text: string }                       // type at the cursor
  | { type: 'goto'; marker: string; before?: boolean }   // move to just after (or before) some text
  | { type: 'start' } | { type: 'end' }                  // move to start / end of the seed text
  | { type: 'replace'; find: string; with: string }      // select text, backspace it, type new text
  | { type: 'backspace'; count: number }
  | { type: 'pause'; ms: number }
  | { type: 'at'; s: number };                           // wait until `s` seconds after the bot started

const type = (text: string): Action => ({ type: 'type', text });
const goto = (marker: string, before = false): Action => ({ type: 'goto', marker, before });
const replace = (find: string, w: string): Action => ({ type: 'replace', find, with: w });
const pause = (ms: number): Action => ({ type: 'pause', ms });
const at = (s: number): Action => ({ type: 'at', s });
/** Every bot ends by signing the file — a visible check that its edits survived. */
const sign = (name: string, s: number): Action[] => [at(s), end, type(`// signed: ${name}\n`)];
const end: Action = { type: 'end' };
const start: Action = { type: 'start' };

export const BOT_SCRIPTS: Record<string, Action[]> = {
  // Appends a function at the end — concurrently with bob, grace and judy.
  alice: [
    pause(1000), end,
    type('\nfunction add(a: number, b: number): number {\n  return a + b;\n}\n'),
    pause(3000),
    goto('return a + b;'), type(' // sum'),
    ...sign('alice', 30),
  ],
  bob: [
    pause(1200), end,
    type('\nfunction multiply(a: number, b: number): number {\n  return a * b;\n}\n'),
    pause(2500),
    goto('return a * b;'), type(' // product'),
    ...sign('bob', 33),
  ],
  // Writes a header comment at the very top.
  carol: [
    pause(800), start,
    type('/**\n * Shared utilities, written live by bots under network chaos.\n */\n'),
    pause(4000),
    goto(' */\n'), type('// status: in progress\n'),
    ...sign('carol', 36),
  ],
  // Edits other people's code.
  dave: [
    pause(3000),
    replace('Hello', 'Hi'),
    pause(2000),
    replace('greet("world")', 'greet("team")'),
    replace('function add(', 'function sum('),
    replace('// status: in progress', '// status: reviewed by dave'),
    ...sign('dave', 39),
  ],
  // Writes calls at the end once the functions exist.
  erin: [
    pause(2000),
    goto('function multiply'), pause(6000), end,
    type('\nconsole.log(add(2, 3));\nconsole.log(multiply(4, 5));\n'),
    pause(2000),
    replace('add(2, 3)', 'sum(2, 3)'),
    ...sign('erin', 42),
  ],
  // Adds a comment inside greet.
  frank: [
    pause(1500), goto('function greet(name: string): string {\n'),
    type('  // greets someone by name\n'),
    pause(5000),
    goto('function multiply', true), type('// multiply: written by bob\n'),
    ...sign('frank', 30),
  ],
  grace: [
    pause(2500), end,
    type('\nfunction subtract(a: number, b: number): number {\n  return a - b;\n}\n'),
    ...sign('grace', 33),
  ],
  // Rewrites the seed's second comment line.
  heidi: [
    pause(2000),
    replace('Collaborative editing powered by an RGA CRDT.', 'Every character has a unique CRDT id.'),
    pause(3000), goto('// Distributed Code Editor'), type(' (demo)'),
    ...sign('heidi', 36),
  ],
  ivan: [
    pause(1000), goto('// Distributed Code Editor\n'),
    type('const VERSION = "1.0.0";\n'),
    pause(6000), replace('"1.0.0"', '"1.1.0"'),
    ...sign('ivan', 39),
  ],
  judy: [
    pause(3500), end,
    type('\nfunction divide(a: number, b: number): number {\n  if (b === 0) throw new Error("divide by zero");\n  return a / b;\n}\n'),
    ...sign('judy', 42),
  ],
};

/** Bot names in launch order; the first N are used for --count N. */
export const BOT_NAMES = Object.keys(BOT_SCRIPTS);
