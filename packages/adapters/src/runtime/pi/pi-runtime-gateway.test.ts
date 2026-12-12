import type { AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it, vi } from "vitest";
import type {
  GatewayAttemptHandle,
  ModelGatewayService,
} from "../../models/governance/model-gateway-reservations.js";
import { ModelGatewayLimitError } from "../../models/governance/model-gateway-reservations.js";
import type { FallbackStreamState } from "./pi-runtime-fallback.js";
import { fallbackAwareModelStream } from "./pi-runtime-fallback.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";

const model: Model<"openai-completions"> = {
  provider: "openai",
  id: "model-a",
  name: "Model A",
  api: "openai-completions",
  baseUrl: "https://api.example.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
  maxTokens: 4_096,
};

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "hello" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 90,
      output: 40,
      cacheRead: 10,
      cacheWrite: 0,
      totalTokens: 140,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides,
  };
}

function setup(reserve: ModelGatewayService["reserve"]) {
  const target: RuntimeModelTarget = {
    config: { provider: "openai", id: "model-a", connectionId: "cred-1" },
    models: {} as RuntimeModelTarget["models"],
    model,
  };
  const attributions: unknown[] = [];
  const state: FallbackStreamState = {
    request: {
      runId: "run-1",
      model: target.config,
      fallbackModels: [],
    } as unknown as FallbackStreamState["request"],
    getActive: () => target,
    signal: new AbortController().signal,
    attempted: new Set(),
    backupOutcomes: new Map(),
    selfRecoveries: 0,
    requiresImageInput: () => false,
    onSwitch: async () => undefined,
    onContextLimit: () => undefined,
    prepareForTarget: (_target, context) => ({ context, bounded: false }),
    isProviderFailure: () => true,
    gateway: {
      service: {
        reserve,
        poolCandidates: async () => ({ ordered: [], excluded: [], earliestRetryAt: null }),
        claimPoolProbe: async () => null,
        releasePoolProbe: async () => undefined,
        recordEvent: async () => undefined,
        waitMs: async () => undefined,
        nowMs: () => Date.now(),
      },
      userId: "user-1",
      spaceId: "space-1",
      onReservation: (attribution) => attributions.push(attribution),
    },
    stream: (_target, _context, options) => {
      const stream = new AssistantMessageEventStream();
      void options?.onResponse?.(
        {
          status: 200,
          headers: {
            "x-ratelimit-limit-requests": "60",
            "x-ratelimit-remaining-requests": "59",
          },
        },
        model,
      );
      const done = message();
      stream.push({ type: "start", partial: { ...done, content: [] } });
      stream.push({ type: "done", reason: "stop", message: done });
      stream.end(done);
      return stream;
    },
  };
  return { state, attributions };
}

async function collect(state: FallbackStreamState) {
  const events = [];
  for await (const event of fallbackAwareModelStream(
    state,
    {
      messages: [{ role: "user", content: "hello", timestamp: 0 }],
    } as unknown as TranscriptContext,
    undefined,
  )) {
    events.push(event);
  }
  return events;
}

describe("pi runtime gateway wiring", () => {
  it("reserves before the attempt and settles with usage and headers", async () => {
    const settle = vi.fn(async () => undefined);
    const handle: GatewayAttemptHandle = {
      reservationId: "reservation-1",
      credentialId: "cred-1",
      scopeId: "scope-1",
      waitedMs: 0,
      settle,
      release: async () => undefined,
    };
    const reserve = vi.fn(async () => handle);
    const { state, attributions } = setup(reserve);
    const events = await collect(state);
    expect(events.at(-1)?.type).toBe("done");
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        credentialId: "cred-1",
        provider: "openai",
        modelId: "model-a",
        localServer: false,
      }),
    );
    expect(attributions).toEqual([undefined, { credentialId: "cred-1", scopeId: "scope-1" }]);
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: expect.objectContaining({ inputTokens: 90, outputTokens: 40 }),
        classification: null,
        headers: expect.objectContaining({
          observations: [
            expect.objectContaining({ dimension: "requests_per_minute", remaining: 59 }),
          ],
        }),
      }),
    );
  });

  it("fails cleanly when the gateway blocks and no backup is ordered", async () => {
    const reserve = vi.fn(async () => {
      throw new ModelGatewayLimitError(
        [
          {
            dimension: "requests_per_day",
            target: { kind: "scope", id: "scope-1" },
            modelSpecific: false,
            limit: 1,
            used: 1,
            candidate: 1,
            retryAfterMs: 3_600_000,
            resetAt: new Date(Date.now() + 3_600_000),
            hardQuota: true,
          },
        ],
        3_600_000,
      );
    });
    const { state } = setup(reserve);
    const streamSpy = vi.spyOn(state, "stream");
    const events = await collect(state);
    expect(streamSpy).not.toHaveBeenCalled();
    const terminal = events.at(-1);
    expect(terminal?.type).toBe("error");
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("Model limit reached (requests_per_day)");
    }
  });
});

describe("pi runtime explicit pool failover", () => {
  const localModel = {
    ...model,
    provider: "openai-compatible",
    id: "local-model",
    baseUrl: "http://127.0.0.1:11434/v1",
  };
  const anchorConfig = {
    provider: "openai-compatible",
    id: "local-model",
    connectionId: "cred-1",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "key-1",
    poolKey: "pool-1",
  };

  function candidate(credentialId: string, scopeId: string) {
    return {
      credentialId,
      provider: "openai-compatible",
      poolKey: "pool-1",
      priority: 0,
      enabled: true,
      healthStatus: "healthy" as const,
      cooldownUntil: null,
      quotaResetAt: null,
      limitScopeId: scopeId,
      utilization: null,
      lastUsedAt: null,
      halfOpen: false,
    };
  }

  function poolSetup(
    streamFor: (credentialId: string) => AssistantMessageEventStream,
    requestOverrides: Record<string, unknown> = {},
    configOverrides: Record<string, unknown> = {},
  ) {
    const config = { ...anchorConfig, ...configOverrides };
    const target: RuntimeModelTarget = {
      config,
      models: {} as RuntimeModelTarget["models"],
      model: localModel,
      apiKey: "key-1",
    };
    const events: Array<{ type: string }> = [];
    const streamedCredentials: string[] = [];
    const service: ModelGatewayService = {
      reserve: async (input) => ({
        reservationId: `reservation-${input.credentialId}`,
        credentialId: input.credentialId,
        scopeId: input.credentialId === "cred-1" ? "scope-1" : "scope-2",
        waitedMs: 0,
        settle: async () => undefined,
        release: async () => undefined,
      }),
      poolCandidates: async (input) => ({
        ordered: [candidate("cred-1", "scope-1"), candidate("cred-2", "scope-2")].filter(
          (entry) => !input.excludeCredentialIds?.has(entry.credentialId),
        ),
        excluded: [],
        earliestRetryAt: null,
      }),
      claimPoolProbe: async () => null,
      releasePoolProbe: async () => undefined,
      recordEvent: async (input) => {
        events.push({ type: input.type });
      },
      waitMs: async () => undefined,
      nowMs: () => Date.now(),
    };
    let active = target;
    const state: FallbackStreamState = {
      request: {
        runId: "run-1",
        model: config,
        fallbackModels: [],
        resolvePoolModel: async (
          _provider: string,
          _modelId: string,
          _pool: string,
          id: string,
        ) => ({
          ...anchorConfig,
          connectionId: id,
          apiKey: "key-2",
        }),
        ...requestOverrides,
      } as unknown as FallbackStreamState["request"],
      getActive: () => active,
      signal: new AbortController().signal,
      attempted: new Set(),
      backupOutcomes: new Map(),
      selfRecoveries: 0,
      requiresImageInput: () => false,
      onSwitch: async (next) => {
        active = next;
      },
      onContextLimit: () => undefined,
      prepareForTarget: (_target, context) => ({ context, bounded: false }),
      isProviderFailure: () => true,
      gateway: { service, userId: "user-1", spaceId: "space-1" },
      stream: (streamTarget) => {
        streamedCredentials.push(streamTarget.config.connectionId ?? "none");
        return streamFor(streamTarget.config.connectionId ?? "none");
      },
    };
    return { state, events, streamedCredentials };
  }

  function errorStream(status: number, content: AssistantMessage["content"] = []) {
    const stream = new AssistantMessageEventStream();
    const failure = message({
      content,
      stopReason: "error",
      errorMessage: `${status} provider error`,
      provider: "openai-compatible",
      model: "local-model",
    });
    stream.push({ type: "start", partial: { ...failure, content: [] } });
    stream.push({ type: "error", reason: "error", error: failure });
    stream.end(failure);
    return stream;
  }

  function okStream() {
    const stream = new AssistantMessageEventStream();
    const done = message({ provider: "openai-compatible", model: "local-model" });
    stream.push({ type: "start", partial: { ...done, content: [] } });
    stream.push({ type: "done", reason: "stop", message: done });
    stream.end(done);
    return stream;
  }

  it("switches to another pool key on 401 before visible output", async () => {
    const { state, events, streamedCredentials } = poolSetup((credentialId) =>
      credentialId === "cred-1" ? errorStream(401) : okStream(),
    );
    const collected = await collect(state);
    expect(streamedCredentials).toEqual(["cred-1", "cred-2"]);
    expect(collected.at(-1)?.type).toBe("done");
    expect(events.map((event) => event.type)).toContain("failover");
  });

  it("never restarts on another key after visible text or a tool call", async () => {
    const visible = poolSetup(() => errorStream(401, [{ type: "text", text: "partial answer" }]));
    const visibleEvents = await collect(visible.state);
    expect(visible.streamedCredentials).toEqual(["cred-1"]);
    expect(visibleEvents.at(-1)?.type).toBe("error");

    const tool = poolSetup(() =>
      errorStream(401, [
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
      ] as AssistantMessage["content"]),
    );
    await collect(tool.state);
    expect(tool.streamedCredentials).toEqual(["cred-1"]);
  });

  it("keeps a local server failure local with an actionable message", async () => {
    const { state, streamedCredentials } = poolSetup(
      () => {
        const stream = new AssistantMessageEventStream();
        const failure = message({
          content: [],
          stopReason: "error",
          errorMessage: "connect ECONNREFUSED 127.0.0.1:11434",
          provider: "openai-compatible",
          model: "local-model",
        });
        stream.push({ type: "start", partial: { ...failure, content: [] } });
        stream.push({ type: "error", reason: "error", error: failure });
        stream.end(failure);
        return stream;
      },
      {},
      { poolKey: undefined },
    );
    const collected = await collect(state);
    expect(streamedCredentials).toEqual(["cred-1"]);
    const terminal = collected.at(-1);
    expect(terminal?.type).toBe("error");
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("Start it");
      expect(terminal.error.errorMessage).toContain("not moved to a remote provider");
    }
  });

  it("moves sideways only to an explicitly ordered backup", async () => {
    const noBackup = poolSetup(() => errorStream(401), {}, { poolKey: undefined });
    await collect(noBackup.state);
    expect(noBackup.streamedCredentials).toEqual(["cred-1"]);

    const withBackup = poolSetup(
      (credentialId) => (credentialId === "cred-1" ? errorStream(401) : okStream()),
      {
        fallbackModels: [
          { provider: "openai-compatible", id: "local-model", connectionId: "cred-9" },
        ],
        resolveFallbackModel: async () => ({
          ...anchorConfig,
          connectionId: "cred-9",
          baseUrl: "http://127.0.0.1:8000/v1",
          apiKey: "key-9",
          poolKey: undefined,
        }),
      },
      { poolKey: undefined },
    );
    const collected = await collect(withBackup.state);
    expect(withBackup.streamedCredentials).toEqual(["cred-1", "cred-9"]);
    expect(collected.at(-1)?.type).toBe("done");
  });
});
