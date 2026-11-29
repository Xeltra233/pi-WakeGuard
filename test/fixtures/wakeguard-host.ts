import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import pvpExtension from "pi-unlimited-pvp";
import wakeGuardExtension from "../../src/index.js";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

/**
 * Real host for the double-extension CLI check.
 *
 * Loads the production pi-unlimited-pvp and pi-wakeguard extensions unmodified;
 * only the provider (a local HTTP fixture) and the command input are fixtures.
 */
export default function wakeGuardHost(pi: ExtensionAPI): void {
  const commands = new Map<string, CommandHandler>();
  const capture = new Proxy(pi, {
    get(target, key) {
      if (key === "registerCommand") {
        return (name: string, definition: { handler: CommandHandler }) => {
          commands.set(name, definition.handler);
          return target.registerCommand(name, definition);
        };
      }
      return Reflect.get(target, key);
    },
  });

  wakeGuardExtension(capture);
  pvpExtension(capture);

  pi.registerProvider("wakeguard-fixture", {
    baseUrl: process.env.WAKEGUARD_TEST_URL ?? "",
    apiKey: "fixture-not-a-secret",
    api: "openai-completions",
    models: [
      {
        id: "fixture",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 100,
      },
      {
        // Same endpoint, different id: lets the RPC harness switch models while
        // a request is parked and prove the gate is cancelled.
        id: "fixture-alt",
        name: "Fixture Alt",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 100,
      },
    ],
  });

  pi.on("session_start", async (_event, ctx) => {
    const notifies: string[] = [];
    // Patch the REAL ui object in place: the extension re-binds ctx.ui on
    // turn_end/model_select/commands, so a one-off proxy would be discarded.
    const ui = ctx.ui as unknown as {
      notify(message: string, type?: string): void;
      setStatus(id: string, text: string | undefined): void;
    };
    const realNotify = ui.notify.bind(ui);
    const realSetStatus = ui.setStatus.bind(ui);
    Object.defineProperty(ui, "notify", {
      configurable: true,
      value: (text: string, type?: string) => {
        notifies.push(text);
        process.stderr.write(`WAKE_TEST notify ${type ?? "info"} ${text.replaceAll("\n", " | ")}\n`);
        try {
          realNotify(text, type);
        } catch {
          // print mode has no interactive surface; the stderr record is enough
        }
      },
    });
    Object.defineProperty(ui, "setStatus", {
      configurable: true,
      value: (id: string, text: string | undefined) => {
        process.stderr.write(`WAKE_TEST status ${id} ${text ?? "(cleared)"}\n`);
        try {
          realSetStatus(id, text);
        } catch {
          // print mode has no footer; the stderr record is enough
        }
      },
    });
    const scoped: ExtensionCommandContext = { ...ctx, ui: ui as ExtensionCommandContext["ui"] };
    const run = async (name: string, args: string) => {
      await commands.get(name)?.(args, scoped);
    };

    // Proof that the CLI-flag interval reached the controller before /wakeguard on.
    await run("wakeguard", "status");
    const statusText = notifies.at(-1) ?? "";
    const intervalMs = /interval: (\d+)ms/.exec(statusText)?.[1] ?? "unknown";
    const probeUrl = /url: (\S+)/.exec(statusText)?.[1] ?? "unknown";
    process.stderr.write(`WAKE_TEST configured-interval ${intervalMs}\n`);
    process.stderr.write(`WAKE_TEST configured-url ${probeUrl}\n`);

    // Bare `/wakeguard` without a verb must switch the mode both ways: the
    // first call enables (and probes once), the second disables again.
    if (process.env.WAKEGUARD_TEST_TOGGLE === "1") {
      const seen = notifies.length;
      await run("wakeguard", "");
      process.stderr.write(`WAKE_TEST toggle-on ${notifies.slice(seen).join(" | ")}\n`);
      // Let the enable-time probe land before toggling the other way.
      await new Promise((done) => setTimeout(done, 400));
      await run("wakeguard", "");
      process.stderr.write(`WAKE_TEST toggle-off ${notifies.slice(seen).join(" | ")}\n`);
    }

    const pvpMode = process.env.WAKEGUARD_TEST_PVP;
    if (pvpMode) await run("pvp", pvpMode);
    if (process.env.WAKEGUARD_TEST_AUTOSTART !== "0") await run("wakeguard", "on");
    process.stderr.write("WAKE_TEST ready\n");

    const offAfter = Number(process.env.WAKEGUARD_TEST_OFF_AFTER_MS ?? "");
    if (Number.isFinite(offAfter) && offAfter > 0) {
      // Fire without blocking session_start: the parked request keeps the run
      // alive, and off must arrive while the gate is waiting.
      setTimeout(() => {
        process.stderr.write("WAKE_TEST off-trigger\n");
        void run("wakeguard", "off");
      }, offAfter);
    }
  });

  pi.on("turn_end", async (event) => {
    const idleMs = Number(process.env.WAKEGUARD_TEST_IDLE_MS ?? "0");
    if (idleMs > 0 && event.message.role === "assistant" && event.message.stopReason === "stop") {
      // Keep the real CLI alive beyond one probe interval after recovery.
      process.stderr.write("WAKE_TEST idle-start\n");
      await delay(idleMs);
      process.stderr.write("WAKE_TEST idle-end\n");
    }
  });
}
