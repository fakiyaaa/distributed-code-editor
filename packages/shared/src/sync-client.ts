/**
 * Client side of the sync protocol, independent of React and of any specific
 * WebSocket implementation: the browser, the e2e tests and the bots all run it.
 *  - Outgoing edits go through an Outbox and are resent until acked.
 *  - Incoming edits merge into the local RGADoc; a SeqTracker spots missed
 *    edits (also via heartbeat pongs) and triggers sync_request catch-up.
 *  - An optional fault injector wraps every message sent after joining and
 *    every data message received, to simulate a lossy network.
 */

import type { EditorChange, Op, RGADoc } from './crdt';
import type { ClientMessage, ServerMessage, User } from './index';
import { Outbox, type OutboxOptions } from './outbox';
import { SeqTracker } from './seq-tracker';
import { OPEN, passThrough, type FaultInjector, type SocketLike } from './transport';

export type SyncStatus = 'idle' | 'connecting' | 'joined';

export interface SyncClientOptions {
  url: string;
  createSocket: (url: string) => SocketLike;
  doc: RGADoc;
  /** Visible changes from remote ops, for an editor to replay. */
  onRemoteChanges?: (changes: EditorChange[], from: string) => void;
  /** Called whenever status, users or unsent count may have changed. */
  onStateChange?: () => void;
  injectFault?: FaultInjector;
  retryTickMs?: number;
  heartbeatMs?: number;
  outbox?: OutboxOptions;
  syncGraceMs?: number;
  syncRetryMs?: number;
}

export class SyncClient {
  status: SyncStatus = 'idle';
  users: User[] = [];

  private ws: SocketLike | null = null;
  private joined = false;
  private readonly outbox: Outbox;
  private readonly tracker: SeqTracker;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(private readonly opts: SyncClientOptions) {
    this.outbox = new Outbox(opts.outbox);
    this.tracker = new SeqTracker(opts.syncGraceMs, opts.syncRetryMs);
  }

  /** Edit batches not yet acknowledged by the server. */
  get unsent(): number { return this.outbox.size; }

  join(roomId: string, userName: string): void {
    this.closeSocket();
    this.startTimers();
    this.setStatus('connecting');

    const ws = this.opts.createSocket(this.opts.url);
    this.ws = ws;
    ws.onopen = () => this.sendRaw(ws, { type: 'join', roomId, userName });
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;              // stale socket from an earlier join
      this.receive(JSON.parse(String(ev.data)) as ServerMessage);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.joined = false;
      this.users = [];
      this.setStatus('idle');
    };
    ws.onerror = () => { /* a close event follows */ };
  }

  leave(): void {
    if (this.ws?.readyState === OPEN) this.sendRaw(this.ws, { type: 'leave' });
    this.closeSocket();
    this.stopTimers();
    this.users = [];
    this.setStatus('idle');
  }

  /** Queues locally produced CRDT ops for delivery. Works offline too. */
  sendEdit(ops: Op[]): void {
    const opId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    this.outbox.add(opId, ops, Date.now());
    this.opts.onStateChange?.();
    this.tick();
  }

  /** Stops all timers and closes the connection without notifying the server. */
  destroy(): void {
    this.closeSocket();
    this.stopTimers();
  }

  // ---- receiving ------------------------------------------------------------

  private receive(msg: ServerMessage): void {
    switch (msg.type) {
      case 'room_state':
        // Merge the server's document — a CRDT merge, local edits are kept.
        this.applyRemote(msg.snapshot, '');
        this.tracker.reset(msg.seqNum);
        this.users = msg.users;
        this.joined = true;
        this.setStatus('joined');
        // Send anything typed before joining (or left unacked) right away.
        this.outbox.resetTimers(Date.now());
        this.tick();
        return;
      case 'user_joined':
        this.users = [...this.users, msg.user];
        this.opts.onStateChange?.();
        return;
      case 'user_left':
        // By connection id, not name — two users may share a display name.
        this.users = this.users.filter((u) => u.id !== msg.userId);
        this.opts.onStateChange?.();
        return;
      default:
        // Data messages pass through the (simulated) lossy network.
        (this.opts.injectFault ?? passThrough)(() => this.receiveData(msg));
    }
  }

  private receiveData(msg: ServerMessage): void {
    const now = Date.now();
    if (msg.type === 'remote_edit') {
      this.applyRemote(msg.ops, msg.userName);
      this.tracker.observe(msg.seqNum, now);
    } else if (msg.type === 'ack') {
      this.outbox.ack(msg.opId);
      this.tracker.observe(msg.seqNum, now);
      this.opts.onStateChange?.();
    } else if (msg.type === 'sync_response') {
      this.applyRemote(msg.ops, '');
      this.tracker.coveredUpTo(msg.seqNum, now);
    } else if (msg.type === 'pong') {
      this.tracker.heardOf(msg.seqNum, now);
    }
  }

  private applyRemote(ops: Op[], from: string): void {
    const changes = this.opts.doc.applyRemote(ops);
    if (changes.length) this.opts.onRemoteChanges?.(changes, from);
  }

  // ---- sending --------------------------------------------------------------

  /** Sends due outbox batches and, if we've fallen behind, a sync request. */
  private tick(): void {
    if (!this.joined) return;
    const now = Date.now();
    for (const { opId, ops } of this.outbox.takeDue(now)) this.sendData({ type: 'edit', ops, opId });
    if (this.tracker.shouldRequestSync(now)) {
      this.sendData({ type: 'sync_request', fromSeq: this.tracker.contiguous });
    }
  }

  /** Sends a post-join message through the fault injector. */
  private sendData(msg: ClientMessage): void {
    const ws = this.ws;
    if (!ws || !this.joined) return;
    // The socket may have closed by the time a delayed send fires.
    (this.opts.injectFault ?? passThrough)(() => { if (ws.readyState === OPEN) this.sendRaw(ws, msg); });
  }

  private sendRaw(ws: SocketLike, msg: ClientMessage): void {
    ws.send(JSON.stringify(msg));
  }

  // ---- lifecycle ------------------------------------------------------------

  private startTimers(): void {
    if (this.timers.length) return;
    this.timers = [
      setInterval(() => this.tick(), this.opts.retryTickMs ?? 250),
      setInterval(() => this.sendData({ type: 'ping' }), this.opts.heartbeatMs ?? 2000),
    ];
  }

  private stopTimers(): void {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.joined = false;
    ws?.close();
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.opts.onStateChange?.();
  }
}
