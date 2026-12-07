/**
 * Client side of the sync protocol, independent of React and of any specific
 * WebSocket implementation: the browser, the e2e tests and the bots all run it.
 *  - Outgoing edits go through an Outbox and are resent until acked.
 *  - Incoming edits merge into the local RGADoc; a SeqTracker spots missed
 *    edits (also via heartbeat pongs) and triggers sync_request catch-up.
 *  - An optional fault injector wraps every message sent after joining and
 *    every data message received, to simulate a lossy network.
 *  - If the connection drops without leave(), it reconnects with backoff and
 *    rejoins; the snapshot merge and outbox resend reconcile offline edits.
 *    A connection that goes silent (no close event — e.g. a partition or a
 *    sleeping laptop) is declared dead after `deadAfterMs` and replaced.
 *  - If the room's epoch changed, the server lost the room (it restarted, or
 *    dropped the room after it sat empty); the client pushes its whole
 *    replica back, so the server is rebuilt from clients.
 */

import type { EditorChange, Op, RGADoc } from './crdt';
import type { ClientMessage, RoomAccess, ServerMessage, User } from './index';
import { Outbox, type OutboxOptions } from './outbox';
import { Backoff } from './backoff';
import { SeqTracker } from './seq-tracker';
import { OPEN, passThrough, type FaultInjector, type SocketLike } from './transport';

export type SyncStatus = 'idle' | 'connecting' | 'joined' | 'reconnecting';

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
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Silence (or a pending connect) longer than this means the link is dead. */
  deadAfterMs?: number;
  /** Stable id for this client across reconnects; identifies a room's owner. */
  clientKey?: string;
  /** An edit was refused (room locked): the local replica no longer matches. */
  onRejected?: () => void;
}

export class SyncClient {
  status: SyncStatus = 'idle';
  users: User[] = [];
  access: RoomAccess = { owner: '', isOwner: false, locked: false };

  private ws: SocketLike | null = null;
  private joined = false;
  // The room we want to be in. Set by join(), cleared only by leave()/destroy(),
  // so an unexpected close means "reconnect", not "stop".
  private wanted: { roomId: string; userName: string } | null = null;
  private readonly backoff: Backoff;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Last time anything got through from the server (or the connect started).
  private lastHeardAt = 0;
  // Epoch of the server process we last joined; null before the first join.
  private serverEpoch: string | null = null;
  private readonly outbox: Outbox;
  private readonly tracker: SeqTracker;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(private readonly opts: SyncClientOptions) {
    this.outbox = new Outbox(opts.outbox);
    this.tracker = new SeqTracker(opts.syncGraceMs, opts.syncRetryMs);
    this.backoff = new Backoff(opts.reconnectBaseMs, opts.reconnectMaxMs);
  }

  /** Edit batches not yet acknowledged by the server. */
  get unsent(): number { return this.outbox.size; }

  /** Reconnect attempts since the last successful join. */
  get attempt(): number { return this.backoff.attempt; }

  join(roomId: string, userName: string): void {
    this.wanted = { roomId, userName };
    this.backoff.reset();
    this.connect();
  }

  /** Skips the backoff wait — e.g. when the browser reports it is back online. */
  reconnectNow(): void {
    if (this.wanted && this.status === 'reconnecting') this.connect();
  }

  private connect(): void {
    const { roomId, userName } = this.wanted!;
    this.clearReconnect();
    this.closeSocket();
    this.startTimers();
    this.setStatus(this.backoff.attempt === 0 ? 'connecting' : 'reconnecting');

    const ws = this.opts.createSocket(this.opts.url);
    this.ws = ws;
    this.lastHeardAt = Date.now();
    const { clientKey } = this.opts;
    ws.onopen = () => this.sendRaw(ws, { type: 'join', roomId, userName, clientKey });
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;              // stale socket from an earlier join
      this.receive(JSON.parse(String(ev.data)) as ServerMessage);
    };
    ws.onclose = () => { if (ws === this.ws) this.handleDisconnect(); };
    ws.onerror = () => { /* a close event follows */ };
  }

  leave(): void {
    this.wanted = null;
    this.clearReconnect();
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

  /** Owner only: lock or unlock the room for everyone else. */
  setLock(locked: boolean): void {
    if (this.ws?.readyState === OPEN && this.joined) this.sendRaw(this.ws, { type: 'set_lock', locked });
  }

  /** Stops all timers and closes the connection without notifying the server. */
  destroy(): void {
    this.wanted = null;
    this.clearReconnect();
    this.closeSocket();
    this.stopTimers();
  }

  // ---- receiving ------------------------------------------------------------

  private receive(msg: ServerMessage): void {
    switch (msg.type) {
      case 'room_state':
        this.lastHeardAt = Date.now();
        // Merge the server's document — a CRDT merge, local edits are kept.
        this.applyRemote(msg.snapshot, '');
        this.tracker.reset(msg.seqNum);
        this.users = msg.users;
        this.access = msg.access;
        this.joined = true;
        this.backoff.reset();
        if (this.serverEpoch !== null && msg.serverEpoch !== this.serverEpoch) {
          // The server restarted and lost the room. Our replica holds the
          // document; send all of it back (duplicates are no-ops everywhere).
          this.outbox.add(`restore-${msg.serverEpoch}-${this.opts.doc.siteId}`, this.opts.doc.snapshot(), Date.now());
        }
        this.serverEpoch = msg.serverEpoch;
        this.setStatus('joined');
        // Send anything typed before joining (or left unacked) right away.
        this.outbox.resetTimers(Date.now());
        this.tick();
        return;
      case 'user_joined':
        this.users = [...this.users, msg.user];
        this.opts.onStateChange?.();
        return;
      case 'lock_state':
        this.access = { ...this.access, locked: msg.locked };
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
    this.lastHeardAt = now;       // after fault injection: simulated loss counts as silence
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
    } else if (msg.type === 'rejected') {
      // Stop resending it; the owner of the replica decides how to recover.
      this.outbox.ack(msg.opId);
      this.opts.onStateChange?.();
      this.opts.onRejected?.();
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
    const now = Date.now();
    if (this.ws && now - this.lastHeardAt > (this.opts.deadAfterMs ?? 10_000)) {
      this.dropDeadSocket();
      return;
    }
    if (!this.joined) return;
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

  /** The connection closed (or was declared dead) without leave(). */
  private handleDisconnect(): void {
    this.ws = null;
    this.joined = false;
    this.users = [];
    if (!this.wanted) { this.setStatus('idle'); return; }
    // Keep editing offline: edits queue in the outbox until we're back.
    const delay = this.backoff.next();
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  /**
   * A half-open connection may never fire `close`, and closing it can take
   * as long again. Detach it so its late events are ignored, close it, and
   * reconnect right away.
   */
  private dropDeadSocket(): void {
    const ws = this.ws!;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    ws.close();
    this.handleDisconnect();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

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
