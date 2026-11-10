'use client';

import { useCallback, useRef, useState } from 'react';

export interface FaultConfig {
  latencyMs: number;   // artificial delay added to every outgoing message (0–2000 ms)
  dropRate:  number;   // probability a message is silently dropped  (0–0.9)
  dupRate:   number;   // probability a message is sent a second time (0–0.3)
}

const DEFAULT_CONFIG: FaultConfig = { latencyMs: 0, dropRate: 0, dupRate: 0 };

/**
 * Configurable network fault injection for outgoing edits.
 *
 * Returns `injectFault`, which useRoom calls around every edit it puts on the
 * wire — first sends and outbox retries alike — so a dropped message is
 * recovered by retransmission exactly as it would be on a real lossy link.
 *
 * @returns injectFault (wraps a send), config, and setConfig.
 */
export function useFaultSimulator() {
  const [config, setConfig] = useState<FaultConfig>(DEFAULT_CONFIG);
  const configRef           = useRef<FaultConfig>(config);
  configRef.current         = config;   // always up-to-date inside callbacks

  const injectFault = useCallback((send: () => void) => {
    const { latencyMs, dropRate, dupRate } = configRef.current;

    if (Math.random() < dropRate) return;   // drop

    const doSend = () => {
      send();
      if (Math.random() < dupRate) send();  // duplicate
    };

    if (latencyMs > 0) setTimeout(doSend, latencyMs);
    else doSend();
  }, []);

  return { injectFault, config, setConfig };
}
