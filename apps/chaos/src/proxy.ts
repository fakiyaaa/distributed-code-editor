/**
 * Chaos proxy — a WebSocket man-in-the-middle between clients and the server.
 *
 *   client ──▶ ws://proxy/?name=alice ──▶ ws://server
 *
 * Every client connection gets its own upstream connection to the server, and
 * every frame in either direction passes through `faults` before forwarding:
 * delay (with jitter, which also reorders frames), drop and duplicate. On top
 * of that, named clients can be partitioned (all their traffic silently
 * vanishes and new connections hang — like an unplugged cable, no close
 * event) and individual connections can be killed outright.
 *
 * The proxy knows nothing about the sync protocol: frames are opaque packets,
 * exactly like a real network. Clients must recover on their own.
 */

import { WebSocket, WebSocketServer, type RawData } from 'ws';

export interface Faults {
  latencyMs: number;   // fixed delay per frame
  jitterMs: number;    // extra random delay 0..jitterMs (reorders frames)
  drop: number;        // probability a frame is lost (0..1)
  dup: number;         // probability a frame is delivered twice (0..1)
}

export const CLEAN: Faults = { latencyMs: 0, jitterMs: 0, drop: 0, dup: 0 };

export type ChaosEvent =
  | { type: 'connect' | 'disconnect'; name: string }
  | { type: 'faults'; target: string; faults: Faults }
  | { type: 'partition' | 'heal' | 'kill'; names: string[] };

export interface ChaosProxyOptions {
  port: number;
  upstreamUrl: string;                 // the real server, e.g. ws://localhost:3001
  onEvent?: (e: ChaosEvent) => void;
}

export interface LinkStats { forwarded: number; dropped: number; duplicated: number }

interface Link {
  name: string;
  client: WebSocket;
  upstream: WebSocket;
  pendingUp: RawData[];               // client frames sent before upstream opened
}

export class ChaosProxy {
  private readonly wss: WebSocketServer;
  private readonly links = new Set<Link>();
  private defaults: Faults = { ...CLEAN };
  private readonly perClient = new Map<string, Faults>();
  private readonly partitioned = new Set<string>();
  readonly stats: LinkStats = { forwarded: 0, dropped: 0, duplicated: 0 };

  constructor(private readonly opts: ChaosProxyOptions) {
    this.wss = new WebSocketServer({ port: opts.port });
    this.wss.on('connection', (client, req) => this.accept(client, req.url ?? '/'));
  }

  /** Resolves once the proxy is listening. */
  ready(): Promise<void> {
    return new Promise((resolve) => this.wss.once('listening', () => resolve()));
  }

  /** Sets faults for everyone, or for one named client only. */
  setFaults(faults: Partial<Faults>, name?: string): void {
    const next = { ...(name ? this.faultsFor(name) : this.defaults), ...faults };
    if (name) this.perClient.set(name, next); else { this.defaults = next; this.perClient.clear(); }
    this.emit({ type: 'faults', target: name ?? '*', faults: next });
  }

  /** Cuts the named clients off: their traffic vanishes silently, both ways. */
  partition(names: string[]): void {
    names.forEach((n) => this.partitioned.add(n));
    this.emit({ type: 'partition', names });
  }

  /** Ends all partitions. */
  heal(): void {
    const names = [...this.partitioned];
    this.partitioned.clear();
    this.emit({ type: 'heal', names });
  }

  /** Abruptly terminates the named clients' connections (they must reconnect). */
  kill(names: string[]): void {
    for (const l of this.links) {
      if (names.includes(l.name)) { l.client.terminate(); l.upstream.terminate(); }
    }
    this.emit({ type: 'kill', names });
  }

  /** Names of clients currently connected through the proxy. */
  get connected(): string[] { return [...this.links].map((l) => l.name); }

  close(): Promise<void> {
    for (const l of this.links) { l.client.terminate(); l.upstream.terminate(); }
    return new Promise((resolve) => this.wss.close(() => resolve()));
  }

  // ---- internals ----------------------------------------------------------

  private accept(client: WebSocket, url: string): void {
    const name = new URL(url, 'ws://proxy').searchParams.get('name') ?? 'anonymous';
    const upstream = new WebSocket(this.opts.upstreamUrl);
    const link: Link = { name, client, upstream, pendingUp: [] };
    this.links.add(link);
    this.emit({ type: 'connect', name });

    upstream.on('open', () => {
      for (const data of link.pendingUp) upstream.send(data);
      link.pendingUp = [];
    });
    client.on('message', (data) => this.pass(link, data, (d) => {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(d);
      else if (upstream.readyState === WebSocket.CONNECTING) link.pendingUp.push(d);
    }));
    upstream.on('message', (data) => this.pass(link, data, (d) => {
      if (client.readyState === WebSocket.OPEN) client.send(d);
    }));

    // A real close on either side propagates (unless partitioned — then the
    // other side just hears nothing, as with a dead link).
    const end = () => {
      if (!this.links.delete(link)) return;
      if (!this.partitioned.has(name)) { client.close(); upstream.close(); }
      else { client.terminate(); upstream.terminate(); }
      this.emit({ type: 'disconnect', name });
    };
    client.on('close', end);
    upstream.on('close', end);
    client.on('error', end);
    upstream.on('error', end);
  }

  /** Applies partition + faults to one frame, then delivers it (0, 1 or 2 times). */
  private pass(link: Link, data: RawData, deliver: (d: RawData) => void): void {
    if (this.partitioned.has(link.name)) { this.stats.dropped++; return; }
    const f = this.faultsFor(link.name);
    if (Math.random() < f.drop) { this.stats.dropped++; return; }

    const copies = Math.random() < f.dup ? 2 : 1;
    if (copies === 2) this.stats.duplicated++;
    for (let i = 0; i < copies; i++) {
      const delay = f.latencyMs + Math.random() * f.jitterMs;
      const send = () => {
        // Re-check: a partition may have started while the frame was in flight.
        if (this.partitioned.has(link.name)) { this.stats.dropped++; return; }
        this.stats.forwarded++;
        deliver(data);
      };
      if (delay > 0) setTimeout(send, delay); else send();
    }
  }

  private faultsFor(name: string): Faults {
    return this.perClient.get(name) ?? this.defaults;
  }

  private emit(e: ChaosEvent): void {
    this.opts.onEvent?.(e);
  }
}
