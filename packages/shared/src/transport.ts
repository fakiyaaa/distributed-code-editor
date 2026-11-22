// Transport abstractions shared by every sync client (browser, tests, bots).

/** The subset of the WebSocket API used here (browser WebSocket and `ws` both fit). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

/** Wraps a network send or receive; may drop, delay or duplicate it. */
export type FaultInjector = (deliver: () => void) => void;

/** WebSocket.OPEN — not available as a global in Node. */
export const OPEN = 1;

/** The fault-free injector: delivers immediately. */
export const passThrough: FaultInjector = (deliver) => deliver();
