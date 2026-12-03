/**
 * Runs the chaos proxy standalone, driving DEMO_SCENARIO.
 *
 *   PROXY_PORT=4000 UPSTREAM=ws://localhost:3001 npm start -w apps/chaos
 *
 * Clients connect to ws://localhost:4000/?name=<their name> instead of the
 * server. A browser tab can join too by building the web app with
 * NEXT_PUBLIC_WS_URL=ws://localhost:4000/?name=you.
 */

import { ChaosProxy } from './proxy';
import { DEMO_SCENARIO, runScenario, scenarioLength } from './scenario';

const port = Number(process.env.PROXY_PORT ?? 4000);
const upstreamUrl = process.env.UPSTREAM ?? 'ws://localhost:3001';

const proxy = new ChaosProxy({
  port,
  upstreamUrl,
  onEvent: (e) => {
    if (e.type === 'connect' || e.type === 'disconnect') console.log(`        ${e.type.padEnd(10)} ${e.name}`);
  },
});

proxy.ready().then(() => {
  console.log(`chaos proxy on ws://localhost:${port} → ${upstreamUrl}`);
  console.log(`scenario: ${DEMO_SCENARIO.length} phases over ${scenarioLength(DEMO_SCENARIO)}s\n`);
  runScenario(proxy, DEMO_SCENARIO, (line) => console.log(line));

  // Stays up after the scenario (clean network) until Ctrl+C.
  const report = setInterval(() => {
    const s = proxy.stats;
    console.log(`        frames: ${s.forwarded} forwarded, ${s.dropped} dropped, ${s.duplicated} duplicated`);
  }, 10_000);
  process.on('SIGINT', () => { clearInterval(report); proxy.close().then(() => process.exit(0)); });
});
