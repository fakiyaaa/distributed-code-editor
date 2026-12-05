/**
 * The whole chaos demo in one command:
 *
 *   npm run demo                  # server + chaos proxy + 5 bots
 *   npm run demo -- --count 10    # extra flags go to the bot launcher
 *
 * Starts the server and the chaos proxy (which plays its 50s failure
 * scenario), then launches the bots through the proxy. Prints the chaos
 * phases and bot status as they happen, then whether every replica ended up
 * identical. Exits 0 on convergence, 1 otherwise, and stops everything it
 * started. Uses ports 3101/4101 so it can run beside `npm run dev`.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const SERVER_PORT = Number(process.env.DEMO_SERVER_PORT ?? 3101);
const PROXY_PORT = Number(process.env.DEMO_PROXY_PORT ?? 4101);
const children = [];

/** Starts a node process; prefixes its output lines unless `quiet`. */
function start(label, script, env, args = [], quiet = false) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  const tag = label ? `${label.padEnd(6)}| ` : '';
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      if (!quiet || stream === child.stderr) console.log(tag + line);
    });
  }
  return child;
}

async function waitFor(check, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function stopAll() {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
}
process.on('SIGINT', () => { stopAll(); process.exit(130); });

try {
  // Server logs every join/disconnect; keep them out of the demo output.
  start('server', 'apps/server/dist/index.js', { PORT: String(SERVER_PORT) }, [], true);
  await waitFor(async () => (await fetch(`http://localhost:${SERVER_PORT}/health`)).ok, 'the server');

  let proxyUp = false;
  const proxy = start('chaos', 'apps/chaos/dist/cli.js', {
    PROXY_PORT: String(PROXY_PORT), UPSTREAM: `ws://localhost:${SERVER_PORT}`,
  });
  proxy.stdout.on('data', (d) => { if (String(d).includes('chaos proxy on')) proxyUp = true; });
  await waitFor(async () => proxyUp, 'the chaos proxy');

  const bots = start('', 'apps/bots/dist/run.js', {}, [
    '--url', `ws://localhost:${PROXY_PORT}`, '--settle', '90000', ...process.argv.slice(2),
  ]);
  const code = await new Promise((resolve) => bots.on('exit', resolve));
  stopAll();
  process.exit(code ?? 1);
} catch (err) {
  console.error(`demo failed: ${err.message}`);
  stopAll();
  process.exit(1);
}
