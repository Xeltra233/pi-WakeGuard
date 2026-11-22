import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ModelSelectEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_INTERVAL_MS,
  formatStatus,
  parseInterval,
  type RetryRequest,
  WAKEGUARD_RETRY_CHANNEL,
  WAKEGUARD_STATUS_KEY,
  WakeGuardController,
} from "./wakeguard-controller.js";

export {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  formatStatus,
  parseInterval,
  statusLine,
  WAKEGUARD_RETRY_CHANNEL,
  WAKEGUARD_STATUS_KEY,
  WakeGuardController,
} from "./wakeguard-controller.js";
export type {
  RetryRequest,
  WakeGuardConfig,
  WakeGuardState,
  WakeGuardStatus,
  WakeGuardUi,
} from "./wakeguard-controller.js";
export {
  classifyFailure,
  classifyResponse,
  parseFailureEnvelope,
  deriveProbeUrl,
  displayUrl,
  looksLikeJson,
  probeApi,
  sanitizeProbeUrl,
} from "./probe.js";
export type {
  FailureEnvelope,
  FailureInput,
  FailureKind,
  ModelLike,
  ProbeKind,
  ProbeResult,
  SanitizedUrl,
} from "./probe.js";

const USAGE =
  "usage — /wakeguard [on|off|toggle|status|check|url <url|auto>|interval <10m>] (loaded off; bare /wakeguard toggles on/off — on probes immediately)";

/**
 * Pi WakeGuard.
 *
 * Watches the provider endpoint used by the current model. While the API is
 * unreachable it parks the retry instead of hammering it, probes on a fixed
 * cadence, and releases the request exactly once when the endpoint answers
 * again. Provider-side failures (auth, rate limit, bad model) never park: they
 * go straight back to Pi's native retry loop.
 *
 * Loading is inert — no probe, no timer, no traffic — until the user toggles it
 * on with a bare `/wakeguard` (or the explicit `/wakeguard on`).
 * Coordination with pi-unlimited-pvp is a single synchronous EventBus
 * contract; this extension never wraps PVP's retry hook.
 */
export default function wakeGuardExtension(pi: ExtensionAPI): void {
  pi.registerFlag("wakeguard-url", {
    description: "Probe URL for pi-wakeguard (default: derived from the model baseUrl). Does not enable the watchdog.",
    type: "string",
  });
  pi.registerFlag("wakeguard-interval", {
    description: "Probe interval while the API is down (default 10m; accepts 30s/10m). Does not enable the watchdog.",
    type: "string",
  });

  // Defaults only: CLI flags are not parsed yet when the factory runs, so the
  // real values are read in session_start (see applyFlags below).
  const controller = new WakeGuardController({ intervalMs: DEFAULT_INTERVAL_MS });
  let appliedIntervalFlag: string | undefined;
  let appliedUrlFlag: string | undefined;

  /**
   * Apply `--wakeguard-interval`/`--wakeguard-url` once the CLI has parsed
   * them. Only a changed flag value is applied, so a `/wakeguard interval`
   * given at runtime survives later session switches.
   */
  const applyFlags = (ui?: ExtensionCommandContext["ui"]): void => {
    const rawInterval = pi.getFlag("wakeguard-interval") as string | undefined;
    if (rawInterval !== appliedIntervalFlag) {
      appliedIntervalFlag = rawInterval;
      if (rawInterval !== undefined) {
        const parsed = parseInterval(rawInterval);
        if (parsed === undefined) {
          ui?.notify(`wakeguard: ignoring invalid --wakeguard-interval ${JSON.stringify(rawInterval)}`, "warning");
        } else {
          controller.setInterval(String(parsed));
        }
      }
    }
    const rawUrl = pi.getFlag("wakeguard-url") as string | undefined;
    if (rawUrl !== appliedUrlFlag) {
      appliedUrlFlag = rawUrl;
      if (rawUrl !== undefined) {
        const outcome = controller.setUrl(rawUrl);
        if (!outcome.ok) ui?.notify(`wakeguard: ${outcome.message}`, "warning");
      }
    }
  };

  /** The PVP handshake: the caller assigns `request.wait`, then awaits it. */
  const unsubscribeRetry = pi.events.on(WAKEGUARD_RETRY_CHANNEL, (payload) => {
    const request = payload as RetryRequest | undefined;
    if (!request || typeof request !== "object") return;
    // When disabled, publish nothing: PVP keeps its own retry behaviour.
    if (!controller.isEnabled) return;
    request.wait = controller.waitForRetry(request);
  });

  pi.registerCommand("wakeguard", {
    description:
      "Sleep until the model API answers again: /wakeguard toggles on/off; also [on|off|toggle|status|check|url <url|auto>|interval <10m>]",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      controller.bindUi(ctx.ui);
      const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const argument = rest.join(" ");
      // Bare `/wakeguard` is the mode switch; `status` stays available by name.
      const command = (verb ?? "toggle").toLowerCase();
      switch (command) {
        case "on":
        case "toggle": {
          if (controller.isEnabled) {
            // Explicit `on` is idempotent: report, never re-probe or restart the
            // cycle. The toggle's other half is `off`.
            if (command === "on") {
              ctx.ui.notify(
                `wakeguard: already ${controller.currentState} — interval ${controller.status().intervalMs}ms`,
                "info",
              );
            } else {
              controller.disable("toggled off");
            }
            return;
          }
          // enable() already reported the no-probe-URL case, so only a real
          // start needs the follow-up notice.
          if (controller.enable()) {
            ctx.ui.notify("wakeguard: on - probing now, then every interval while down", "info");
          }
          return;
        }
        case "off":
          controller.disable("command");
          return;
        case "status":
          ctx.ui.notify(formatStatus(controller.status()), "info");
          return;
        case "check": {
          const result = await controller.check();
          ctx.ui.notify(
            `wakeguard: ${result.kind} — ${result.reason}`,
            result.kind === "reachable" ? "info" : "warning",
          );
          return;
        }
        case "url": {
          const outcome = controller.setUrl(argument);
          ctx.ui.notify(`wakeguard: ${outcome.message}`, outcome.ok ? "info" : "error");
          return;
        }
        case "interval": {
          const outcome = controller.setInterval(argument);
          ctx.ui.notify(`wakeguard: ${outcome.message}`, outcome.ok ? "info" : "error");
          return;
        }
        default:
          ctx.ui.notify(USAGE, "warning");
      }
    },
  });

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    controller.bindUi(ctx.ui);
    applyFlags(ctx.ui);
    controller.bindModel(readableModel(ctx));
  });

  // Every request starts with clean response metadata; a stale 200 must never
  // decide how a later dropped connection is classified.
  pi.on("before_provider_request", (_event, _ctx: ExtensionContext) => {
    controller.clearResponseMetadata();
  });

  pi.on("model_select", (event: ModelSelectEvent, ctx: ExtensionContext) => {
    controller.bindUi(ctx.ui);
    controller.bindModel(event.model);
    // A gate opened against the previous model must not survive the switch.
    controller.cancelGate("model switched");
  });

  pi.on("after_provider_response", (event, _ctx: ExtensionContext) => {
    controller.noteProviderResponse(event.status, event.headers);
  });

  pi.on("turn_end", (event: TurnEndEvent, ctx: ExtensionContext) => {
    controller.bindUi(ctx.ui);
    if (event.message.role !== "assistant") return;
    const stopReason = event.message.stopReason;
    // A user abort (Ctrl+C, abort(), or an extension cancelling the run) is not
    // evidence about the API. It must cancel any gate and stay quiet: probing
    // here would turn "the user stopped" into network traffic.
    if (stopReason === "aborted") {
      controller.cancelGate("request aborted");
      return;
    }
    if (stopReason === "error") {
      // Standalone watchdog: a failed turn with no PVP gate arms probing.
      controller.observeFailure({
        errorMessage: event.message.errorMessage,
        status: controller.lastProviderStatus(),
        model: readableModel(ctx),
      });
      return;
    }
    controller.handleTurnSuccess();
  });

  pi.on("session_shutdown", (_event, _ctx: ExtensionContext) => {
    unsubscribeRetry();
    controller.dispose();
  });
}

/** Narrow the SDK model into the four fields the probe needs. */
function readableModel(ctx: ExtensionContext): { id?: string; api?: string; provider?: string; baseUrl?: string } | undefined {
  const model = ctx.model;
  if (!model) return undefined;
  return { id: model.id, api: model.api, provider: model.provider, baseUrl: model.baseUrl };
}
