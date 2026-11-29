/**
 * Real Pi CLI acceptance for pi-wakeguard with the REAL pi-unlimited-pvp loaded.
 *
 * Eight scenarios, one controlled local HTTP endpoint (no mocks of Pi):
 *   A outage  -> PVP gate parks -> probe sees down -> endpoint restored -> probe
 *     sees up -> exactly ONE native retry -> FIXTURE_OK -> sleeping, and then no
 *     further probe for a full interval.
 *   B outage -> watchdog turned off while parked -> request cancelled, no retry.
 *   C loaded off -> zero probe traffic (only the prompt's own request).
 *   D/E JSON 401/503 -> NOT parked, no probes beyond enable, PVP retries.
 *   F bare toggle -> enables once, then disables before the prompt.
 *   G/H JSON errors with mislabeled/missing Content-Type -> still NOT parked.
 *
 * usage: node test/pi-cli-wakeguard.mjs [--interval 2s] [--cli path-to-cli]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
};

/** Mirrors parseInterval in src/wakeguard-controller.ts for the assertion below. */
const parseIntervalArg = (raw) => {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(String(raw).trim().toLowerCase());
  if (!match) throw new Error(`bad --interval value: ${raw}`);
  const factor = match[2] === "s" ? 1000 : match[2] === "m" ? 60_000 : 1;
  return Math.max(1000, Math.round(Number(match[1]) * factor));
};

const interval = argValue("--interval", "2s");
let cli = resolve(root, argValue("--cli", "node_modules/@earendil-works/pi-coding-agent"));
if ((await stat(cli)).isDirectory()) {
  const pkg = JSON.parse(await readFile(join(cli, "package.json"), "utf8"));
  cli = join(cli, typeof pkg.bin === "string" ? pkg.bin : pkg.bin.pi);
  console.log(`pi ${pkg.version}`);
}
const hostExtension = join(here, "fixtures", "wakeguard-host.ts");
const evidence = join(root, "goal-1", "evidence", "pi-cli-wakeguard.log");
await mkdir(dirname(evidence), { recursive: true });

const startedAt = Date.now();
const stamp = () => `+${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
async function record(line) {
  console.log(`${stamp()} ${line}`);
  await appendFile(evidence, `${new Date().toISOString()} ${stamp()} ${line}\n`);
}

/** Local provider endpoint with a manually flipped health state. */
async function startEndpoint(options = {}) {
  const state = {
    healthy: false,
    probes: 0,
    chats: 0,
    chatFailuresLeft: options.chatFailuresLeft ?? 0,
    failStatus: options.failStatus ?? 401,
    failMessage: options.failMessage ?? "Incorrect API key provided",
    log: [],
  };
  const server = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (path.endsWith("/chat/completions")) {
      state.chats += 1;
      state.log.push({ at: stamp(), path, healthy: state.healthy, chatFailuresLeft: state.chatFailuresLeft });
      if (state.chatFailuresLeft > 0) {
        // A JSON provider error; some gateways omit or mislabel Content-Type.
        state.chatFailuresLeft -= 1;
        const status = state.failStatus;
        res.writeHead(status, options.failContentType === null ? {} : {
          "content-type": options.failContentType ?? "application/json",
        });
        res.end(JSON.stringify({ error: { message: state.failMessage, type: "invalid_request_error", code: "fixture_structured_error" } }));
        return;
      }
      if (!state.healthy) {
        res.writeHead(503, { "content-type": "text/html" });
        res.end("<html><body><h1>503 Service Unavailable</h1></body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "fixture",
          choices: [{ index: 0, delta: { role: "assistant", content: "FIXTURE_OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    if (path.endsWith("/models")) {
      state.probes += 1;
      state.log.push({ at: stamp(), path, healthy: state.healthy });
      if (!state.healthy) {
        res.writeHead(503, { "content-type": "text/html" });
        res.end("<html><body><h1>503 Service Unavailable</h1></body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "fixture", object: "model" }] }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "unexpected path", path } }));
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  return { server, state, port: server.address().port };
}

async function runScenario(name, { healthy, pvpMode, autostart, toggle, offAfterMs, restoreAfterChat, endpointOptions = {} }) {
  const work = await mkdtemp(join(tmpdir(), `wakeguard-cli-${name}-`));
  const endpoint = await startEndpoint(endpointOptions);
  const url = `http://127.0.0.1:${endpoint.port}/v1`;
  endpoint.state.healthy = healthy;
  await mkdir(join(work, "agent"), { recursive: true });
  await writeFile(
    join(work, "agent", "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }),
  );
  await record(
    `[${name}] endpoint pid=${process.pid} port=${endpoint.port} healthy=${healthy} structuredFailures=${endpoint.state.chatFailuresLeft} work=${work}`,
  );

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: join(work, "agent"),
    PI_OFFLINE: "1",
    WAKEGUARD_TEST_URL: url,
    WAKEGUARD_TEST_PVP: pvpMode ? "on" : "",
    WAKEGUARD_TEST_AUTOSTART: autostart ? "1" : "0",
    WAKEGUARD_TEST_OFF_AFTER_MS: offAfterMs ? String(offAfterMs) : "",
    WAKEGUARD_TEST_TOGGLE: toggle ? "1" : "",
    WAKEGUARD_TEST_IDLE_MS: name === "A-recover" ? String(parseIntervalArg(interval) + 100) : "0",
  };
  const child = spawn(
    process.execPath,
    [
      cli,
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-tools",
      "--no-session",
      "--offline",
      "-e",
      hostExtension,
      "--provider",
      "wakeguard-fixture",
      "--model",
      "fixture",
      "--thinking",
      "off",
      `--wakeguard-interval`,
      interval,
      "-p",
      "Reply FIXTURE_OK",
    ],
    { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  let probesAtSuccess;
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (probesAtSuccess === undefined && stderr.includes("WAKE_TEST idle-start")) {
      probesAtSuccess = endpoint.state.probes;
    }
  });

  if (restoreAfterChat) {
    // Restore the endpoint shortly after the first failed chat request is seen.
    void (async () => {
      for (;;) {
        if (endpoint.state.chats > 0) {
          await new Promise((done) => setTimeout(done, 250));
          endpoint.state.healthy = true;
          await record(`[${name}] endpoint restored after first chat failure`);
          return;
        }
        if (child.exitCode !== null) return;
        await new Promise((done) => setTimeout(done, 50));
      }
    })();
  }

  const timeoutMs = 45_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const code = await new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  clearTimeout(timer);

  const summary = {
    scenario: name,
    pid: child.pid,
    port: endpoint.port,
    code,
    timedOut,
    probes: endpoint.state.probes,
    chats: endpoint.state.chats,
    stdout,
    stderr,
    requests: endpoint.state.log,
  };
  await record(`[${name}] exit=${code} pid=child:${child.pid} probes=${summary.probes} chats=${summary.chats}`);
  await record(`[${name}] stderr:\n${stderr.trim()}`);
  await record(`[${name}] stdout:\n${stdout.trim()}`);

  if (name === "A-recover") {
    assert.notEqual(probesAtSuccess, undefined, "recovery must reach the live idle window");
    assert.match(stderr, /WAKE_TEST idle-end/, "the CLI must survive a full idle interval");
    assert.equal(summary.probes, probesAtSuccess, "must not probe after recovery while the CLI is alive");
  }

  endpoint.server.closeAllConnections();
  await new Promise((done) => endpoint.server.close(done));
  assert.equal(endpoint.server.listening, false, "fixture listener must be closed");
  await rm(work, { recursive: true, force: true });
  await record(`[${name}] cleanup: child closed, listener closed, temporary profile removed`);
  return summary;
}

const results = [];

// A: load-off silence first (C), then the recovery, then the cancel path.
results.push(await runScenario("C-loaded-off", { healthy: true, pvpMode: false, autostart: false }));
results.push(
  await runScenario("A-recover", { healthy: false, pvpMode: true, autostart: true, restoreAfterChat: true }),
);
results.push(
  await runScenario("B-off-while-parked", { healthy: false, pvpMode: true, autostart: true, offAfterMs: 1200 }),
);
// D: the endpoint answers a structured JSON auth error once. That is a provider
// failure, not an outage: the watchdog must not probe, and PVP's own retry must
// carry the request through on its own.
results.push(
  await runScenario("D-structured-401", {
    healthy: true,
    pvpMode: true,
    autostart: true,
    endpointOptions: { chatFailuresLeft: 1, failStatus: 401 },
  }),
);

// E: a JSON 5xx with no recognisable wording is still provider evidence.
// Pi 1.6.1+ reports both its HTTP metadata and the error envelope.
results.push(
  await runScenario("E-structured-503-json", {
    healthy: true,
    pvpMode: true,
    autostart: true,
    endpointOptions: { chatFailuresLeft: 1, failStatus: 503, failMessage: "upstream unavailable" },
  }),
);

// F: a bare `/wakeguard` (no verb) must toggle the mode. It enables and probes
// once; the very same command disables again, so the prompt that follows runs
// unwatched - the parked-retry machinery must never engage.
results.push(
  await runScenario("F-bare-toggle", { healthy: true, pvpMode: true, autostart: false, toggle: true }),
);

// Newer Pi supplies status even when the Content-Type cannot identify JSON.
// The body must still prevent unnecessary parking/probing in both paths.
for (const [name, status, contentType] of [
  ["G-json-503-text-plain", 503, "text/plain"],
  ["H-json-401-no-content-type", 401, null],
]) {
  results.push(await runScenario(name, {
    healthy: true,
    pvpMode: true,
    autostart: true,
    endpointOptions: {
      chatFailuresLeft: 1,
      failStatus: status,
      failContentType: contentType,
      failMessage: "upstream connection reset",
    },
  }));
}

const loadedOff = results[0];
assert.equal(loadedOff.probes, 0, "loading the extension must not send probe traffic");
assert.equal(loadedOff.chats, 1, "exactly the prompt's own request");
assert.match(loadedOff.stderr, /WAKE_TEST ready/);

const expectedIntervalMs = String(parseIntervalArg(interval));
for (const scenario of results) {
  assert.match(
    scenario.stderr,
    new RegExp(`WAKE_TEST configured-interval ${expectedIntervalMs}\\b`),
    `CLI --wakeguard-interval ${interval} must reach the controller before /wakeguard on`,
  );
}

const recovered = results[1];
assert.equal(recovered.timedOut, false, "recovery must finish, not be killed at the harness timeout");
assert.equal(recovered.chats, 2, "one failed attempt + exactly one native retry");
assert.equal(recovered.code, 0, "recovered run must succeed");
assert.match(recovered.stdout, /FIXTURE_OK/, "retry produced the assistant reply");
assert.ok(recovered.probes >= 2, "watchdog probed while down and then once while up");
assert.match(recovered.stderr, /wakeguard: api reachable/);
assert.match(recovered.stderr, /status pi-wakeguard wakeguard sleeping/);

const cancelled = results[2];
assert.equal(cancelled.chats, 1, "cancelled gate must not issue a retry");
assert.notEqual(cancelled.code, 0, "cancelled run exits with the provider failure");
assert.match(cancelled.stderr, /WAKE_TEST off-trigger/);

const structured = results[3];
assert.equal(structured.timedOut, false, "structured-failure run must finish quickly, never parked");
assert.equal(structured.code, 0, "PVP's own retry must carry a structured API error to success");
assert.equal(structured.chats, 2, "one structured failure + exactly one native retry");
assert.match(structured.stdout, /FIXTURE_OK/, "retry produced the assistant reply");
assert.ok(
  structured.probes <= 1,
  `a JSON provider error must not start an outage probe loop (probes=${structured.probes})`,
);
assert.doesNotMatch(structured.stderr, /provider unreachable; parking/, "structured errors must never park the request");
assert.match(structured.stderr, /status pi-wakeguard wakeguard sleeping/);

const structuredJson = results[4];
assert.equal(structuredJson.timedOut, false, "JSON 503 run must finish quickly, never parked");
assert.equal(structuredJson.code, 0, "the native retry must carry a JSON 503 to success");
assert.equal(structuredJson.chats, 2, "one JSON 503 + exactly one native retry");
assert.match(structuredJson.stdout, /FIXTURE_OK/, "retry produced the assistant reply");
// `/wakeguard on` probes once by contract, so the only admissible probe here is
// that enable-time one: a JSON 503 body must add none of its own.
assert.equal(structuredJson.probes, 1, "a JSON 503 body is provider evidence: no probe beyond the enable one");
assert.doesNotMatch(
  structuredJson.stderr,
  /provider unreachable; parking/,
  "a JSON 503 body must never park the request",
);

const toggled = results[5];
assert.equal(toggled.timedOut, false, "the bare toggle run must finish, never parked");
assert.equal(toggled.code, 0, "a toggled-off watchdog must not change the turn's outcome");
assert.equal(toggled.chats, 1, "exactly the prompt's own request: no replay after the toggle");
// The bare toggle enabled once (one probe) and then turned itself off, so the
// prompt that follows runs with the watchdog silent.
assert.equal(toggled.probes, 1, `bare /wakeguard must probe exactly once while on (probes=${toggled.probes})`);
assert.match(toggled.stderr, /WAKE_TEST toggle-on wakeguard: enabled; probing/);
assert.match(toggled.stderr, /WAKE_TEST toggle-off .*wakeguard off \(toggled off\)/);
assert.doesNotMatch(toggled.stderr, /provider unreachable; parking/, "a toggled-off watchdog must never park");

for (const scenario of results.slice(6)) {
  assert.equal(scenario.timedOut, false, `${scenario.scenario}: native retry must finish`);
  assert.equal(scenario.code, 0, `${scenario.scenario}: native retry must succeed`);
  assert.equal(scenario.chats, 2, `${scenario.scenario}: exactly one native retry`);
  assert.match(scenario.stdout, /FIXTURE_OK/);
  assert.equal(scenario.probes, 1, `${scenario.scenario}: JSON errors must not trigger extra probes`);
}

await record(`PASS real Pi CLI + real PVP: ${JSON.stringify(results.map((r) => ({ scenario: r.scenario, code: r.code, probes: r.probes, chats: r.chats })))}`);
console.log("PASS real Pi CLI + real PVP");
