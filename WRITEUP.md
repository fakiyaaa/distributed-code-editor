# Five people, one document, and a very bad network

Alice and Bob have the same file open. It says `CT`. At the same moment, Alice types an `A` in the middle and Bob types a `U`. What should the file say now?

There's no right answer. But there are two wrong ones: Alice and Bob see different things, or somebody's letter disappears.

I built a code editor that avoids both, even when messages get lost, the network splits, or the server crashes. Here's how it works. You don't need to know anything about distributed systems to follow along.

**[Try it live](https://distributed-code-editor-75pu.vercel.app)** (it may take a minute to wake up) · **[See the code](https://github.com/fakiyaaa/distributed-code-editor)**

## My first try lost people's work

I started with one server that numbered every edit: 1, 2, 3. Everyone applied the edits in that order. This is called **total order broadcast**.

It worked, in a way: everyone always ended up with the same file. But each edit was a copy of the *whole document*. If Alice and Bob typed at the same time, the later copy replaced the earlier one, and one of them lost their work.

**The lesson:** agreeing on the order of edits isn't enough. You also need a way to keep both.

## Give every letter a name

So I stopped sending whole documents and started sending single letters.

Each letter gets its own permanent ID. Alice's edit doesn't say "put `A` at position 1", because positions change while other people type. It says "put `A` after this exact `C`".

![Alice and Bob each add a letter after C. After they exchange edits, both see CUAT.](docs/merge.svg)

Both letters want the same spot, so there's a rule: the bigger ID goes first. Here the numbers tie, so we compare names, and `bob` comes after `alice` in the alphabet. Alice and Bob each apply the rule on their own and get the same result.

The number comes from a **Lamport clock**, a counter in each tab. When Alice receives an edit, she raises her counter to at least the number in that edit. She increments it before inserting each new letter. That gives her next letter a higher number than any she has seen, even if her laptop clock is wrong.

What if Bob deletes the `C` just before Alice's `A` arrives? His editor hides the `C` but keeps its ID as a **tombstone**. Alice's letter still has a place to go.

Data that can be merged like this, in any order, is called a **CRDT** (conflict-free replicated data type).

Yes, `CUAT` is nonsense. A CRDT can't guess what you meant. It only promises that nothing gets lost and everyone sees the same thing.

## If nobody answers, send it again

Networks lose messages. So Alice's editor keeps sending an edit until the server says "got it".

![Alice sends an edit and it is lost. She sends it again, but the answer is lost. She sends it a third time; the server already has it and answers.](docs/retry.svg)

Look at it from Alice's side. Both times, she hears nothing. She can't tell whether her edit was lost or the answer was. (This is the famous **Two Generals Problem**.)

So she sends it again, and the server ignores anything it already has. When doing something twice is the same as doing it once, it's called **idempotent**, and it makes retrying safe.

What if Bob misses the last edit and nobody types again? The server numbers each batch of edits. Periodic messages called **heartbeats** tell Bob the latest number so his editor can spot the gap and ask for the missing edits.

## What if the server crashes?

The server keeps everything in memory, so a crash wipes it clean.

Luckily, everyone in the room has a full copy of the document. Each time the server creates a room, it gives it a new ID called an **epoch**. When tabs reconnect and see a different epoch, they send their copies back. Five people might send the same document at once, but that's fine, because repeats are ignored.

Suppose Alice closes her tab after the server confirms her edit, but the server crashes before Bob receives it. Nobody has that edit anymore. An acknowledgment tells Alice the server received her edit. It doesn't mean the edit was saved to disk.

Meanwhile, everyone can keep typing. That's a choice. The **CAP theorem** says that when a network splits, you have to pick:

- **Consistency:** everyone sees the same thing, but some people have to stop working.
- **Availability:** everyone keeps working, but their copies may differ for a while.

A bank should pick the first. For a text editor, I picked the second.

## Breaking it on purpose

How do I know it works? I wrote bots that type into one document, and a program that sabotages their connection. You can watch it yourself with `npm run demo`.

![Line chart: the number of different versions of the document among five bots. It starts at one, jumps to four or five while the network is broken, and returns to one shortly after the network is fixed.](docs/convergence.svg)

In this run, 1,025 messages were lost. Three bots were cut off, and two more had their connections killed. For 40 seconds, almost every bot had a different version.

The network was fixed at 50 seconds. **By 54 seconds, all five copies were identical.**

## What it still can't do

- **There's only one server.** While it's down, you can type, but nobody else sees it yet.
- **Nothing is saved to disk.** If the server restarts while a room is empty, that document is gone.
- **Documents only grow.** Deleted letters are hidden, not removed, because other edits may still point to them.

## The big idea

At first, I tried to make every message arrive once and in the right order. The version that works doesn't need that. Messages can be late, repeated, or out of order, and the document still comes out right.

You can't make the network reliable. You can build something that doesn't need it to be.

## Want to learn more?

- [Distributed Systems lectures](https://www.youtube.com/playlist?list=PLeKd45zvjcDFUEv_ohr_HdUFe97RItdiB) by Martin Kleppmann: short, clear videos covering most of the ideas here
- [crdt.tech](https://crdt.tech): everything about CRDTs
- [Local-first software](https://www.inkandswitch.com/local-first/): why apps should work without a server
