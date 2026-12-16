import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  discoverGitHubCopilotModels,
  normalizeGitHubCopilotModelsResponse,
  resetGitHubCopilotModelDiscoveryForTest,
} from "./github-copilot-model-discovery.js";
import type { resolveCopilotApiToken } from "./github-copilot-token.js";

const visible = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  object: "model",
  vendor: id.includes("claude") ? "Anthropic" : id.includes("gemini") ? "Google" : "OpenAI",
  model_picker_enabled: true,
  policy: { state: "enabled" },
  capabilities: {
    type: "chat",
    family: id,
    supports: {
      tool_calls: true,
      streaming: true,
      vision: true,
      reasoning_effort: ["low", "high"],
    },
    limits: {
      max_context_window_tokens: 200_000,
      max_prompt_tokens: 180_000,
      max_output_tokens: 20_000,
    },
  },
  ...overrides,
});
const response = (data: unknown[], ok = true) =>
  ({ ok, status: ok ? 200 : 503, json: async () => ({ data }) }) as Response;
const exchange = (baseUrl: string, token = "short-lived-secret") =>
  vi.fn(async () => ({
    token,
    expiresAt: Date.now() + 60_000,
    baseUrl,
    source: "network" as const,
  })) as unknown as typeof resolveCopilotApiToken;

describe("GitHub Copilot live model discovery", () => {
  beforeEach(() => resetGitHubCopilotModelDiscoveryForTest());

  it("strictly maps visible executable models and filters unsupported rows", () => {
    const models = normalizeGitHubCopilotModelsResponse(
      {
        data: [
          visible("claude-opus-4.8"),
          visible("gemini-3-pro"),
          visible("gpt-5.6-sol"),
          visible("hidden", { model_picker_enabled: false }),
          visible("accounts/router"),
          visible("no-tools", {
            capabilities: { type: "chat", family: "gpt", supports: { tool_calls: false } },
          }),
          visible("disabled", { policy: { state: "disabled" } }),
          visible("no-stream", {
            capabilities: {
              type: "chat",
              family: "gpt",
              supports: { tool_calls: true, streaming: false },
            },
          }),
        ],
      },
      "https://api.example.test",
    );
    expect(models.map(({ id, api }) => [id, api])).toEqual([
      ["claude-opus-4.8", "anthropic-messages"],
      ["gemini-3-pro", "openai-completions"],
      ["gpt-5.6-sol", "openai-responses"],
    ]);
    expect(models[2]).toMatchObject({
      contextWindow: 200_000,
      maxTokens: 20_000,
      reasoning: true,
      input: ["text", "image"],
    });
    expect(() =>
      normalizeGitHubCopilotModelsResponse(
        { data: [{ ...visible("bad"), model_picker_enabled: "yes" }] },
        "https://api.test",
      ),
    ).toThrow("Invalid Copilot /models");
  });

  it("coalesces concurrent requests and refreshes after the 30 second TTL", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn().mockResolvedValue(response([visible("gpt-new")])) as typeof fetch;
    const params = {
      githubToken: "account-a",
      fetchImpl,
      now: () => now,
      resolveTokenImpl: exchange("https://api.a.test"),
    };
    const [first, concurrent] = await Promise.all([
      discoverGitHubCopilotModels(params),
      discoverGitHubCopilotModels(params),
    ]);
    expect(first).toEqual(concurrent);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await discoverGitHubCopilotModels(params);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 30_001;
    await discoverGitHubCopilotModels(params);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("preserves stale evidence on transient failure but replaces it on authoritative removal", async () => {
    let now = 0;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(response([visible("gpt-live-only")]))
      .mockResolvedValueOnce(response([], false))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([], false)) as typeof fetch;
    const params = {
      githubToken: "account-a",
      fetchImpl,
      now: () => now,
      resolveTokenImpl: exchange("https://api.a.test"),
    };
    expect((await discoverGitHubCopilotModels(params)).models).toHaveLength(1);
    now += 30_001;
    const stale = await discoverGitHubCopilotModels(params);
    expect(stale.status).toBe("stale");
    expect(stale.models[0]?.id).toBe("gpt-live-only");
    now += 30_001;
    expect(await discoverGitHubCopilotModels(params)).toEqual({ status: "success", models: [] });
    now += 30_001;
    expect(await discoverGitHubCopilotModels(params)).toEqual({ status: "stale", models: [] });
  });

  it("isolates account and base URL caches while allowing bearer rotation", async () => {
    let now = 0;
    const fetchA = vi.fn().mockResolvedValue(response([visible("gpt-a")])) as typeof fetch;
    const fetchB = vi.fn().mockResolvedValue(response([visible("gpt-b")])) as typeof fetch;
    await discoverGitHubCopilotModels({
      githubToken: "account-a",
      fetchImpl: fetchA,
      now: () => now,
      resolveTokenImpl: exchange("https://api.a.test", "bearer-1"),
    });
    await discoverGitHubCopilotModels({
      githubToken: "account-b",
      fetchImpl: fetchB,
      now: () => now,
      resolveTokenImpl: exchange("https://api.a.test", "bearer-2"),
    });
    now += 30_001;
    const rotated = await discoverGitHubCopilotModels({
      githubToken: "account-a",
      fetchImpl: vi.fn().mockResolvedValue(response([], false)) as typeof fetch,
      now: () => now,
      resolveTokenImpl: exchange("https://api.a.test", "bearer-rotated"),
    });
    expect(rotated.models[0]?.id).toBe("gpt-a");
    const otherBase = await discoverGitHubCopilotModels({
      githubToken: "account-a",
      fetchImpl: vi.fn().mockResolvedValue(response([], false)) as typeof fetch,
      now: () => now,
      resolveTokenImpl: exchange("https://enterprise.test", "bearer-3"),
    });
    expect(otherBase).toEqual({ status: "unavailable", models: [] });
  });

  it("routes by advertised supported_endpoints and carries Copilot request metadata", () => {
    const models = normalizeGitHubCopilotModelsResponse(
      {
        data: [
          visible("claude-opus-5.5", {
            supported_endpoints: ["/v1/messages", "/chat/completions"],
            capabilities: {
              type: "chat",
              family: "claude-opus-5.5",
              supports: {
                tool_calls: true,
                streaming: true,
                adaptive_thinking: true,
                reasoning_effort: ["low", "medium", "high", "xhigh", "max"],
              },
              limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 128_000 },
            },
          }),
          visible("claude-haiku-4.5", {
            supported_endpoints: ["/chat/completions", "/v1/messages"],
            capabilities: {
              type: "chat",
              family: "claude-haiku-4.5",
              supports: { tool_calls: true, streaming: true, max_thinking_budget: 32_000 },
            },
          }),
          visible("gemini-4-carbon", { supported_endpoints: ["/chat/completions"] }),
          visible("grok-4.7", { vendor: "xAI", supported_endpoints: ["/responses"] }),
          visible("mai-code-2", {
            vendor: "Microsoft",
            supported_endpoints: ["/responses", "ws:/responses"],
            capabilities: {
              type: "chat",
              family: "vscModelF",
              supports: { tool_calls: true, streaming: true, reasoning_effort: ["low", "high"] },
            },
          }),
          visible("ws-only", { vendor: "Microsoft", supported_endpoints: ["ws:/realtime"] }),
        ],
      },
      "https://api.example.test",
    );
    expect(models.map(({ id, api }) => [id, api])).toEqual([
      ["claude-opus-5.5", "anthropic-messages"],
      ["claude-haiku-4.5", "anthropic-messages"],
      ["gemini-4-carbon", "openai-completions"],
      ["grok-4.7", "openai-responses"],
      ["mai-code-2", "openai-responses"],
    ]);
    for (const model of models) {
      expect(model.headers?.["Editor-Version"]).toBeTruthy();
      expect(model.headers?.["Copilot-Integration-Id"]).toBe("vscode-chat");
    }
    expect(models[0]).toMatchObject({
      reasoning: true,
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      openclawCopilot: {
        adaptiveThinking: true,
        reasoningEffort: ["low", "medium", "high", "xhigh", "max"],
      },
    });
    // Budget-thinking Claude without reasoning_effort still exposes thinking.
    expect(models[1]).toMatchObject({
      reasoning: true,
      openclawCopilot: { adaptiveThinking: false, reasoningEffort: [] },
    });
  });

  it("sends Copilot IDE headers on the /models request", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response([visible("gpt-new")])) as typeof fetch;
    await discoverGitHubCopilotModels({
      githubToken: "account-h",
      fetchImpl,
      resolveTokenImpl: exchange("https://api.h.test"),
    });
    const init = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["Editor-Version"]).toBeTruthy();
    expect(headers["Copilot-Integration-Id"]).toBe("vscode-chat");
    expect(headers.Authorization).toBe("Bearer short-lived-secret");
  });

  it("does not mutate config or expose bearer values in returned definitions", async () => {
    const config = { agents: { defaults: { models: { "github-copilot/gpt-new": {} } } } };
    const before = structuredClone(config);
    const result = await discoverGitHubCopilotModels({
      githubToken: "github-secret",
      fetchImpl: vi.fn().mockResolvedValue(response([visible("gpt-new")])) as typeof fetch,
      resolveTokenImpl: exchange("https://api.test", "bearer-secret"),
    });
    expect(config).toEqual(before);
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});
