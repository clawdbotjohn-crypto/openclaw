import {
  getApiProvider,
  registerApiProvider,
  resetApiProviders,
  type Api,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@mariozechner/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyGitHubCopilotPayloadCompat,
  ensureGitHubCopilotRequestCompat,
  resetGitHubCopilotRequestCompatForTest,
  resolveSupportedCopilotEffort,
} from "./github-copilot-request-compat.js";

const copilot = (
  api: Api,
  id: string,
  caps?: { adaptiveThinking: boolean; reasoningEffort: string[] },
): Model<Api> =>
  ({
    id,
    name: id,
    api,
    provider: "github-copilot",
    baseUrl: "https://api.test",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    ...(caps ? { openclawCopilot: caps } : {}),
  }) as Model<Api>;

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

describe("resolveSupportedCopilotEffort", () => {
  it("keeps supported values and maps unsupported ones conservatively", () => {
    expect(resolveSupportedCopilotEffort("high", CLAUDE_EFFORTS)).toBe("high");
    expect(resolveSupportedCopilotEffort("minimal", CLAUDE_EFFORTS)).toBe("low");
    expect(resolveSupportedCopilotEffort("minimal", ["none", "low", "high"])).toBe("low");
    expect(resolveSupportedCopilotEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(resolveSupportedCopilotEffort("high", [])).toBeUndefined();
    expect(resolveSupportedCopilotEffort(undefined, CLAUDE_EFFORTS)).toBeUndefined();
  });
});

describe("applyGitHubCopilotPayloadCompat", () => {
  it("converts legacy budget thinking to adaptive thinking for adaptive Claude models", () => {
    const payload: Record<string, unknown> = {
      max_tokens: 48_384,
      thinking: { type: "enabled", budget_tokens: 16_384 },
    };
    applyGitHubCopilotPayloadCompat(
      copilot("anthropic-messages", "claude-opus-5.5", {
        adaptiveThinking: true,
        reasoningEffort: CLAUDE_EFFORTS,
      }),
      payload,
      "high",
    );
    expect(payload.thinking).toEqual({ type: "adaptive" });
    expect(payload.output_config).toEqual({ effort: "high" });
    expect(JSON.stringify(payload)).not.toContain("budget_tokens");
  });

  it("leaves thinking-off and non-adaptive Claude payloads untouched", () => {
    const off: Record<string, unknown> = { max_tokens: 32_000 };
    applyGitHubCopilotPayloadCompat(
      copilot("anthropic-messages", "claude-opus-5.5", {
        adaptiveThinking: true,
        reasoningEffort: CLAUDE_EFFORTS,
      }),
      off,
      undefined,
    );
    expect(off).toEqual({ max_tokens: 32_000 });

    const budget = { thinking: { type: "enabled", budget_tokens: 1024 } };
    applyGitHubCopilotPayloadCompat(
      copilot("anthropic-messages", "claude-haiku-4.5", {
        adaptiveThinking: false,
        reasoningEffort: [],
      }),
      budget,
      "high",
    );
    expect(budget).toEqual({ thinking: { type: "enabled", budget_tokens: 1024 } });
  });

  it("clamps Responses and Chat Completions efforts to advertised values", () => {
    const responses = { reasoning: { effort: "minimal", summary: "auto" } };
    applyGitHubCopilotPayloadCompat(
      copilot("openai-responses", "gpt-6.2-sol", {
        adaptiveThinking: false,
        reasoningEffort: CLAUDE_EFFORTS,
      }),
      responses,
      "minimal",
    );
    expect(responses.reasoning).toEqual({ effort: "low", summary: "auto" });

    const completions = { reasoning_effort: "xhigh" };
    applyGitHubCopilotPayloadCompat(
      copilot("openai-completions", "gemini-4-carbon", {
        adaptiveThinking: false,
        reasoningEffort: ["low", "medium", "high"],
      }),
      completions,
      "xhigh",
    );
    expect(completions.reasoning_effort).toBe("high");
  });

  it("ignores models without discovery metadata and other providers", () => {
    const payload = { thinking: { type: "enabled", budget_tokens: 1024 } };
    applyGitHubCopilotPayloadCompat(
      copilot("anthropic-messages", "claude-opus-4.6"),
      payload,
      "high",
    );
    applyGitHubCopilotPayloadCompat(
      {
        ...copilot("anthropic-messages", "claude-opus-5.5", {
          adaptiveThinking: true,
          reasoningEffort: CLAUDE_EFFORTS,
        }),
        provider: "anthropic",
      } as Model<Api>,
      payload,
      "high",
    );
    expect(payload).toEqual({ thinking: { type: "enabled", budget_tokens: 1024 } });
  });
});

describe("ensureGitHubCopilotRequestCompat", () => {
  afterEach(() => {
    resetApiProviders();
    resetGitHubCopilotRequestCompatForTest();
  });

  function installCapturingProvider(api: Api, captured: unknown[]) {
    registerApiProvider(
      {
        api,
        stream: (() => {
          throw new Error("unused");
        }) as never,
        streamSimple: ((_model: Model<Api>, _ctx: Context, options?: SimpleStreamOptions) => {
          const payload = { thinking: { type: "enabled", budget_tokens: 16_384 } };
          options?.onPayload?.(payload as never);
          captured.push(payload);
          return {} as never;
        }) as never,
      },
      "test",
    );
  }

  it("wraps the registry so direct completeSimple callers (compaction) are covered", () => {
    const captured: unknown[] = [];
    installCapturingProvider("anthropic-messages", captured);
    ensureGitHubCopilotRequestCompat();
    ensureGitHubCopilotRequestCompat(); // idempotent: must not double-wrap
    const model = copilot("anthropic-messages", "claude-sonnet-5.5", {
      adaptiveThinking: true,
      reasoningEffort: CLAUDE_EFFORTS,
    });
    let userHookSaw: unknown;
    getApiProvider("anthropic-messages")?.streamSimple(
      model,
      { messages: [] },
      {
        reasoning: "high",
        onPayload: (payload) => {
          userHookSaw = structuredClone(payload);
        },
      },
    );
    expect(captured).toEqual([
      { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
    ]);
    expect(userHookSaw).toEqual(captured[0]);
  });

  it("re-installs after pi-ai resets its provider registry", () => {
    ensureGitHubCopilotRequestCompat();
    const wrapped = getApiProvider("anthropic-messages");
    resetApiProviders();
    expect(getApiProvider("anthropic-messages")).not.toBe(wrapped);
    const captured: unknown[] = [];
    installCapturingProvider("anthropic-messages", captured);
    ensureGitHubCopilotRequestCompat();
    getApiProvider("anthropic-messages")?.streamSimple(
      copilot("anthropic-messages", "claude-opus-5.5", {
        adaptiveThinking: true,
        reasoningEffort: CLAUDE_EFFORTS,
      }),
      { messages: [] },
      { reasoning: "medium" },
    );
    expect(captured).toEqual([
      { thinking: { type: "adaptive" }, output_config: { effort: "medium" } },
    ]);
  });
});
