# Distributed Collaborative Code Editor

[![CI](https://github.com/fakiyaaa/distributed-code-editor/actions/workflows/ci.yml/badge.svg)](https://github.com/fakiyaaa/distributed-code-editor/actions/workflows/ci.yml)

A real-time code editor where several people edit the same document at once, and
everyone ends up with the same text even when the network drops, duplicates,
delays, or partitions messages, or the server crashes.

Every browser tab holds a full copy of the document as a **CRDT** (conflict-free
replicated data type), so typing is instant and keeps working offline. The rest
of the project is about getting every edit to every copy over an unreliable
network, and proving that it works.

**[Try the live demo](https://distributed-code-editor-75pu.vercel.app)** (hosted on
Vercel, no install needed). The server sleeps when idle, so the first connection
can take up to a minute.

**[Read the write-up](WRITEUP.md)** for how it works, explained for newcomers to
distributed systems.

**See it survive failures:** `npm run demo` runs five bots that type into one
document while a chaos proxy breaks their network, then checks that all five
copies are identical.

---

## Quick start

**Requirements:** Node.js 20+ and npm.

```bash
git clone https://github.com/fakiyaaa/distributed-code-editor.git
cd distributed-code-editor
npm ci
npm run dev
```

Open http://localhost:3000 in two tabs, enter the same **Room ID** and a
different name in each, and click **Join**. The WebSocket server runs on port
3001.

---

## Things to try

| Try this | What you should see |
|---|---|
| Type in both tabs at once, on the same line | Both people's characters are kept, in the same order in both tabs |
| Open **Network faults** in one tab, set drop rate to 50%, and type | "Unsent edits" rises, then returns to 0 as lost edits are resent |
| Stop the server, keep typing, then start it again (see below) | Tabs show "Reconnecting…", then restore the document to the empty server |
| Click **Copy invite link** and open it in another tab | The room is filled in for you |
| Click **Lock** on the instructions panel (first person in the room) | The panel becomes read-only for everyone else |

To stop the server without stopping the web app, run them in separate terminals:

```bash
npm run build -w packages/shared   # once
npm run dev -w apps/server         # terminal 1: Ctrl+C this one
npm run dev -w apps/web            # terminal 2
```

The fault sliders are per tab and apply to messages in both directions: latency
(0–2000 ms), drop rate (0–90%), and duplicate rate (0–30%).

### The chaos demo

```bash
npm run demo                   # 5 bots
npm run demo -- --count 10     # up to 10 bots
```

It takes a little over a minute and starts its own server and proxy on ports 3101 and 4101.

| Time | What happens |
|---|---|
| 0s | Clean network |
| 8s | 30% of messages dropped, 10% duplicated, 100–500 ms delay (so they arrive out of order) |
| 20s | Partition: alice, bob and carol are cut off |
| 35s | Partition heals; the network is still lossy |
| 42s | Dave's and erin's connections are killed |
| 50s | Clean network; the copies should now converge |

It ends with `ALL 5 REPLICAS CONVERGED ✓` and exits with an error if they don't.

---

## Tests

| Command | What it checks |
|---|---|
| `npm test` | Unit tests for the CRDT, sync protocol, message validation, and chaos proxy |
| `npm run test:e2e` | Real server and clients through 50% message loss, a partition, a server restart, and a late joiner; passes if every copy matches and no typed text is lost |
| `npm run demo` | The chaos demo above |
| `npm run typecheck` | TypeScript across all packages |

The [CI workflow](.github/workflows/ci.yml) runs all of these on Node 20 and 22.

---

## How it works

```mermaid
flowchart LR
    A["Alice's tab<br/>CRDT copy + outbox"] <-->|edits, acks| S
    B["Bob's tab<br/>CRDT copy + outbox"] <-->|edits, acks| S
    C["Bot<br/>CRDT copy + outbox"] <--> P["Chaos proxy<br/>drops, delays, partitions"]
    P <--> S["Server<br/>numbers and relays edits<br/>CRDT copy per room"]
```

When Alice types a character:

1. Her tab applies it to her own copy immediately and puts it in an **outbox**.
2. The server gives the edit the room's next **sequence number**, applies it to
   its own copy, sends it to everyone else, and sends Alice an ack.
3. Bob's tab merges it. The CRDT decides where it goes, so arrival order doesn't
   matter.
4. If no ack arrives, Alice's outbox resends the edit until one does.

### Distributed systems concepts

| Problem | Technique | Code |
|---|---|---|
| Two people edit the same place | **RGA CRDT:** every character has a unique ID, and all copies use the same rule to order characters inserted at the same spot | [`crdt.ts`](packages/shared/src/crdt.ts) |
| No shared clock | **Lamport clocks:** character IDs are a (clock, replica) pair, with ties broken by replica | [`crdt.ts`](packages/shared/src/crdt.ts) |
| Edits arrive before the ones they depend on | **Buffering:** an edit waits until the character it refers to arrives | [`crdt.ts`](packages/shared/src/crdt.ts) |
| An outgoing edit is lost | **At-least-once delivery:** resend with exponential backoff until acked | [`outbox.ts`](packages/shared/src/outbox.ts) |
| The same edit arrives twice | **Idempotence:** the server skips edit IDs it has recently seen, and applying an edit twice to the CRDT has no effect | [`server/index.ts`](apps/server/src/index.ts) |
| An incoming edit is lost | **Gap detection:** missing sequence numbers trigger a catch-up request; heartbeats reveal a lost *last* edit | [`seq-tracker.ts`](packages/shared/src/seq-tracker.ts) |
| The connection dies silently | **Heartbeats and timeouts:** after 10 s of silence the client reconnects | [`sync-client.ts`](packages/shared/src/sync-client.ts) |
| Everyone reconnects at once | **Jitter:** randomised reconnect delays avoid a thundering herd | [`backoff.ts`](packages/shared/src/backoff.ts) |
| The server restarts with empty memory | **Recovery from replicas:** clients notice the room's ID (its *epoch*) changed and send their copies back | [`sync-client.ts`](packages/shared/src/sync-client.ts) |

**In CAP terms**, the editor chooses availability over consistency. During a
partition everyone can keep typing, so copies may temporarily differ; once the
partition heals they converge (*strong eventual consistency*).

The room lock is the exception: merging can't decide who is *allowed* to edit, so
the server has the final say. While locked, the server rejects edits from anyone except the owner.

---

## Project structure

```
apps/
  server/    WebSocket server (Node.js, Express, ws)
  web/       Editor UI (Next.js, React, Monaco)
  chaos/     Proxy that drops, delays, duplicates and partitions traffic
  bots/      Automated users that type like people
packages/
  shared/    CRDT, sync protocol and message types, used by all of the above
scripts/
  e2e.mjs    End-to-end fault test
  demo.mjs   Chaos demo
```

The browser, the bots, and the end-to-end test all run the same
[`SyncClient`](packages/shared/src/sync-client.ts), so the tests exercise the
real client code.

---

## Known limitations

- **One server.** If it goes down, people can keep typing but won't see each
  other's edits until it returns.
- **Memory only.** Nothing is saved to disk. If the server restarts while nobody
  is in a room, that room's document is lost. Rooms empty for an hour are dropped.
  Closing the last tab with a particular edit can lose it if the server also loses its copy.
- **Unsent edits live in the tab.** Reloading or closing it while offline loses
  anything the server hasn't received.
- **Deleted characters are never removed.** The CRDT keeps them as tombstones, so
  documents grow with every edit.
- **No accounts.** Anyone who knows a Room ID can join.

---

## Deploying

The two apps deploy separately because the WebSocket server needs a long-running
process.

1. **Server on Render:** New → Blueprint → pick this repo. Settings come from
   [`render.yaml`](render.yaml).
2. **Web app on Vercel:** import this repo, set **Root Directory** to `apps/web`,
   and set `NEXT_PUBLIC_WS_URL` to your Render address, e.g.
   `wss://dce-server.onrender.com`. Use `wss://`, and redeploy after changing it.

Render's free tier sleeps when idle, so the first visit can take up to a minute.

---

## License

[MIT](LICENSE)
