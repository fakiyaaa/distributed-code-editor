/**
 * Scripted chaos: a timeline of network conditions applied to a ChaosProxy.
 * Each phase fires at `at` seconds after the start and may change the fault
 * profile, partition or heal clients, or kill connections.
 */

import { CLEAN, type ChaosProxy, type Faults } from './proxy';

export interface Phase {
  at: number;                         // seconds from scenario start
  label: string;                      // shown in the log
  faults?: Partial<Faults>;           // applied to everyone
  partition?: string[];               // client names to cut off
  heal?: boolean;                     // end all partitions
  kill?: string[];                    // client names whose connections are terminated
}

/** The default demo: every failure mode, then a clean network to converge. */
export const DEMO_SCENARIO: Phase[] = [
  { at: 0,  label: 'clean network', faults: CLEAN },
  { at: 8,  label: 'lossy network: 30% drop, 10% duplicate, 100–500ms delay (reordering)',
    faults: { drop: 0.3, dup: 0.1, latencyMs: 100, jitterMs: 400 } },
  { at: 20, label: 'partition: alice, bob, carol cut off from everyone else',
    partition: ['alice', 'bob', 'carol'] },
  { at: 35, label: 'partition healed (network still lossy)', heal: true },
  { at: 42, label: 'connections killed: dave, erin', kill: ['dave', 'erin'] },
  { at: 50, label: 'network fully healed — replicas should converge', faults: CLEAN },
];

/** Total duration of a scenario in seconds (time of its last phase). */
export const scenarioLength = (phases: Phase[]) => Math.max(0, ...phases.map((p) => p.at));

/**
 * Schedules every phase on the proxy. Returns a cancel function.
 * `log` receives a line per phase, prefixed with its time.
 */
export function runScenario(proxy: ChaosProxy, phases: Phase[], log: (line: string) => void): () => void {
  const timers = phases.map((p) => setTimeout(() => {
    log(`[${String(p.at).padStart(3)}s] ${p.label}`);
    if (p.faults) proxy.setFaults(p.faults);
    if (p.heal) proxy.heal();
    if (p.partition) proxy.partition(p.partition);
    if (p.kill) proxy.kill(p.kill);
  }, p.at * 1000));
  return () => timers.forEach(clearTimeout);
}
