/**
 * Real-HTTP cadence check for pi-wakeguard.
 *
 * Boots a local endpoint that always answers 503 + HTML (an unreachable API),
 * starts the built controller with its DEFAULT interval (no override unless the
 * caller passes --interval-ms), enables the watchdog, and timestamps each probe
 * server-side with a monotonic clock.
 *
 * The measurement is made by the HTTP server, not by controller internals: if
 * the watchdog probes at the wrong time, the request arrival order shows it.
 *
 * usage: node test/cadence-probe-cli.mjs [--probes 3] [--interval-ms 600000] [--log path]
 * exit 0 = cadence within 10% tolerance and clean shutdown.
 */
import { createServer } from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { DEFAULT_INTERVAL_MS, WakeGuardController } from "../dist/wakeguard-controller.js";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

const probeGoal = Number(arg("--probes", "3"));
const explicitInterval = arg("--interval-ms", undefined);
const logPath = resolve(here, "..", arg("--log", ".tmp/cadence-default-10m.log"));
mkdirSync(dirname(logPath), { recursive: true });

const t0 = performance.now();
const arrivals = [];
let resolveGoal = () => {};
const goal = new Promise((done) => {
  resolveGoal = done;
});

function log(line) {
  const text = `${new Date().toISOString()} +${(performance.now() - t0).toFixed(0)}ms ${line}`;
  console.log(text);
  appendFileSync(logPath, text + "\n");
}

const server = createServer((req, res) => {
  const at = performance.now();
  const delta = arrivals.length > 0 ? at - arrivals[arrivals.length - 1] : undefined;
  arrivals.push(at);
  log(
    `probe#${arrivals.length} ${req.method} ${req.url} -> 503 text/html delta=${
      delta === undefined ? "n/a" : delta.toFixed(0) + "ms"
    }`,
  );
  res.writeHead(503, { "content-type": "text/html" });
  res.end("<html><body><h1>503 Service Unavailable</h1></body></html>");
  if (arrivals.length >= probeGoal) resolveGoal();
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/v1/models`;
log(`server pid=${process.pid} listening 127.0.0.1:${port} (target ${url})`);

const controller = new WakeGuardController({
  url,
  ...(explicitInterval ? { intervalMs: Number(explicitInterval) } : {}),
});
controller.bindUi({
  notify(message) {
    log(`notify: ${message}`);
  },
  setStatus(key, text) {
    log(`status ${key}: ${text ?? "(cleared)"}`);
  },
});

const before = controller.status();
log(
  `interval=${before.intervalMs}ms (DEFAULT_INTERVAL_MS=${DEFAULT_INTERVAL_MS}ms, overridden=${
    explicitInterval === undefined ? "no" : "yes:" + explicitInterval
  }) url=${before.url} state=${before.state}`,
);

const expectedMs = before.intervalMs;
const budgetMs = probeGoal * expectedMs + 120_000;
const timeout = setTimeout(() => {
  log(`TIMEOUT after ${budgetMs}ms with ${arrivals.length} probe(s)`);
  resolveGoal();
}, budgetMs);
timeout.unref();

log(`enable() -> ${controller.enable()} state=${controller.currentState}`);
await goal;
log("simulating a successful turn");
controller.handleTurnSuccess();
const afterSuccess = controller.status();
log(`after success: state=${afterSuccess.state} probes=${arrivals.length}`);

clearTimeout(timeout);
const deltas = arrivals.slice(1).map((at, index) => at - arrivals[index]);
const tolerance = expectedMs * 0.1;
const cadenceOk = arrivals.length >= 2 && deltas.every((delta) => Math.abs(delta - expectedMs) <= tolerance);
const defaultOk = explicitInterval !== undefined || before.intervalMs === DEFAULT_INTERVAL_MS;

controller.dispose();
await new Promise((done) => server.close(done));
log(
  `cleanup: disposed+server closed; probes=${arrivals.length} deltas=${
    deltas.map((d) => d.toFixed(0)).join(",") || "none"
  } cadenceOk=${cadenceOk} defaultOk=${defaultOk} pid=${process.pid}`,
);
process.exit(cadenceOk && defaultOk ? 0 : 1);
