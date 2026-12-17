import {
  getApiProvider,
  registerApiProvider,
  type Api,
  type Model,
  type SimpleStreamOptions,
} from "@mariozechner/pi-ai";

/**
 * Static IDE identity headers required by the GitHub Copilot API.
 *
 * Without `Editor-Version` the API rejects both `/models` and inference calls
 * with `400 bad request: missing Editor-Version header for IDE auth`. These
 * mirror the headers pi-ai attaches to its built-in Copilot catalog entries.
 */
export const GITHUB_COPILOT_IDE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
});

/** Account-advertised request capabilities carried on discovered Copilot models. */
export type GitHubCopilotModelCapabilities = {
  /** `/models` advertised `capabilities.supports.adaptive_thinking: true`. */
  adaptiveThinking: boolean;
  /** `/models` advertised `capabilities.supports.reasoning_effort` values. */
  reasoningEffort: string[];
};

export type GitHubCopilotDiscoveredModel = Model<Api> & {
  openclawCopilot?: GitHubCopilotModelCapabilities;
};

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function effortRank(value: string): number {
  return (EFFORT_ORDER as readonly string[]).indexOf(value);
}

export function getGitHubCopilotModelCapabilities(
  model: Model<Api> | undefined,
): GitHubCopilotModelCapabilities | undefined {
  if (!model || model.provider !== "github-copilot") {
    return undefined;
  }
  const caps = (model as GitHubCopilotDiscoveredModel).openclawCopilot;
  return caps && Array.isArray(caps.reasoningEffort) ? caps : undefined;
}

/**
 * Map a requested reasoning effort onto the closest value the account catalog
 * advertises for this model. `minimal` rounds up (Copilot models reject it);
 * unsupported higher levels round down so cost never silently increases.
 * Returns undefined when no mapping is possible (caller leaves payload as-is).
 */
export function resolveSupportedCopilotEffort(
  requested: string | undefined,
  supported: readonly string[],
): string | undefined {
  if (!requested) {
    return undefined;
  }
  const usable = supported.filter((value) => value !== "none" && effortRank(value) >= 0);
  if (usable.length === 0) {
    return undefined;
  }
  if (usable.includes(requested)) {
    return requested;
  }
  const rank = effortRank(requested);
  if (rank < 0) {
    return undefined;
  }
  const ranked = usable.toSorted((a, b) => effortRank(a) - effortRank(b));
  const up = ranked.find((value) => effortRank(value) > rank);
  const down = ranked.toReversed().find((value) => effortRank(value) < rank);
  return rank <= effortRank("low") ? (up ?? down) : (down ?? up);
}

/**
 * Rewrite a provider payload so it matches what the Copilot catalog says the
 * model accepts. Mutates in place (pi-ai's `onPayload` contract).
 */
export function applyGitHubCopilotPayloadCompat(
  model: Model<Api>,
  payload: unknown,
  reasoning: SimpleStreamOptions["reasoning"],
): void {
  const caps = getGitHubCopilotModelCapabilities(model);
  if (!caps || !payload || typeof payload !== "object") {
    return;
  }
  const body = payload as Record<string, unknown>;
  if (model.api === "anthropic-messages") {
    const thinking = body.thinking as { type?: unknown } | undefined;
    // pi-ai 0.55.3 only recognizes Opus/Sonnet 4.6 as adaptive and otherwise
    // emits legacy `thinking.type=enabled`, which Claude 5.x on Copilot rejects:
    // "Use thinking.type.adaptive and output_config.effort".
    if (caps.adaptiveThinking && thinking?.type === "enabled") {
      body.thinking = { type: "adaptive" };
      const effort = resolveSupportedCopilotEffort(reasoning ?? "medium", caps.reasoningEffort);
      const outputConfig =
        body.output_config && typeof body.output_config === "object"
          ? (body.output_config as Record<string, unknown>)
          : {};
      body.output_config = effort ? { ...outputConfig, effort } : outputConfig;
      if (!effort && Object.keys(outputConfig).length === 0) {
        delete body.output_config;
      }
    }
    return;
  }
  if (model.api === "openai-responses") {
    const reasoningObj = body.reasoning as { effort?: unknown } | undefined;
    if (reasoningObj && typeof reasoningObj.effort === "string") {
      const mapped = resolveSupportedCopilotEffort(reasoningObj.effort, caps.reasoningEffort);
      if (mapped) {
        body.reasoning = { ...reasoningObj, effort: mapped };
      }
    }
    return;
  }
  if (model.api === "openai-completions" && typeof body.reasoning_effort === "string") {
    const mapped = resolveSupportedCopilotEffort(body.reasoning_effort, caps.reasoningEffort);
    if (mapped) {
      body.reasoning_effort = mapped;
    }
  }
}

const COMPAT_APIS = ["anthropic-messages", "openai-responses", "openai-completions"] as const;
const SOURCE_ID = "openclaw:github-copilot-request-compat";
const installed = new Map<string, unknown>();

/**
 * Install (idempotently) a pi-ai API-registry wrapper that applies
 * {@link applyGitHubCopilotPayloadCompat} to discovered Copilot models.
 *
 * Registry-level (not agent.streamFn-level) on purpose: pi-coding-agent's
 * compaction calls `completeSimple(..., { reasoning: "high" })` directly, which
 * bypasses OpenClaw's per-attempt stream wrappers. pi-ai's
 * `resetApiProviders()` (registry refresh/reload) drops the wrapper, so this is
 * re-checked on every Copilot run/compaction entry point.
 */
export function ensureGitHubCopilotRequestCompat(): void {
  try {
    installGitHubCopilotRequestCompat();
  } catch {
    // Never block model discovery/runs on the compat shim (e.g. partial pi-ai
    // mocks in tests); requests then behave exactly as pinned pi-ai would.
  }
}

function installGitHubCopilotRequestCompat(): void {
  for (const api of COMPAT_APIS) {
    const current = getApiProvider(api);
    if (!current || installed.get(api) === current) {
      continue;
    }
    const base = current;
    registerApiProvider(
      {
        api,
        stream: base.stream,
        streamSimple: (model: Model<Api>, context, options?: SimpleStreamOptions) => {
          if (!getGitHubCopilotModelCapabilities(model)) {
            return base.streamSimple(model, context, options);
          }
          const originalOnPayload = options?.onPayload;
          return base.streamSimple(model, context, {
            ...options,
            onPayload: (payload: unknown) => {
              applyGitHubCopilotPayloadCompat(model, payload, options?.reasoning);
              return originalOnPayload?.(payload as never);
            },
          });
        },
      } as Parameters<typeof registerApiProvider>[0],
      SOURCE_ID,
    );
    installed.set(api, getApiProvider(api));
  }
}

export function resetGitHubCopilotRequestCompatForTest(): void {
  installed.clear();
}
