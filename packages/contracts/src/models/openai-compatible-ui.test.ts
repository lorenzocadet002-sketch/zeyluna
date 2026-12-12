import { describe, expect, it } from "vitest";
import {
  assertQwenModelStudioBaseUrl,
  buildQwenModelStudioBaseUrl,
  compatibleEndpointPresets,
  compatiblePresetKeyRequired,
  localModelEngineId,
  matchCompatibleEndpointPreset,
  modelEndpointLocality,
  normalizeOpenAiCompatibleBaseUrl,
  openAiCompatibleConnectReady,
  parseQwenModelStudioBaseUrl,
  QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
  savedCompatibleEndpointMatches,
} from "./openai-compatible-ui.js";

const PRESET_BASE_URL = "https://hosted.example.test/v1";
const presets = [{ name: "Hosted", baseUrl: PRESET_BASE_URL }];

describe("openAiCompatibleConnectReady", () => {
  it("allows a new connection with base URL and explicit model id", () => {
    expect(
      openAiCompatibleConnectReady({
        baseUrl: "http://127.0.0.1:8000/v1",
        modelId: "qwen",
      }),
    ).toBe(true);
  });

  it("rejects empty base URL or model id", () => {
    expect(
      openAiCompatibleConnectReady({
        baseUrl: "  ",
        modelId: "qwen",
      }),
    ).toBe(false);
    expect(
      openAiCompatibleConnectReady({
        baseUrl: "http://127.0.0.1:8000/v1",
        modelId: "",
      }),
    ).toBe(false);
  });
});

describe("normalizeOpenAiCompatibleBaseUrl", () => {
  it("drops trailing slashes and adds /v1 only when no version is present", () => {
    expect(normalizeOpenAiCompatibleBaseUrl(" http://127.0.0.1:8000/ ")).toBe(
      "http://127.0.0.1:8000/v1",
    );
    expect(normalizeOpenAiCompatibleBaseUrl("https://open.bigmodel.cn/api/paas/v4/")).toBe(
      "https://open.bigmodel.cn/api/paas/v4",
    );
  });

  it("keeps gateway paths that already contain a version segment", () => {
    expect(normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/v1/some-model")).toBe(
      "https://gateway.example.test/v1/some-model",
    );
    expect(normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/v1beta/openai/")).toBe(
      "https://gateway.example.test/v1beta/openai",
    );
    expect(normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/openai")).toBe(
      "https://gateway.example.test/openai/v1",
    );
  });

  it.each(["chat/completions", "completions", "responses", "models", "embeddings"])(
    "strips a pasted /%s endpoint, with or without a trailing slash or query",
    (suffix) => {
      for (const tail of ["", "/", "?api-version=1", "/?api-version=1"]) {
        expect(
          normalizeOpenAiCompatibleBaseUrl(`https://gateway.example.test/v1/${suffix}${tail}`),
        ).toBe("https://gateway.example.test/v1");
      }
      expect(
        normalizeOpenAiCompatibleBaseUrl(`https://gateway.example.test/openai/${suffix}`),
      ).toBe("https://gateway.example.test/openai/v1");
    },
  );

  it("strips only the endpoint at the end, then applies the usual /v1 rule", () => {
    expect(normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/models")).toBe(
      "https://gateway.example.test/v1",
    );
    expect(
      normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/v1/Chat/Completions"),
    ).toBe("https://gateway.example.test/v1");
    expect(
      normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/v1/models/some-model"),
    ).toBe("https://gateway.example.test/v1/models/some-model");
    expect(normalizeOpenAiCompatibleBaseUrl("https://gateway.example.test/v1/my-completions")).toBe(
      "https://gateway.example.test/v1/my-completions",
    );
  });

  it("matches a preset when its endpoint was pasted", () => {
    expect(matchCompatibleEndpointPreset(presets, `${PRESET_BASE_URL}/chat/completions`)).toBe(
      presets[0],
    );
  });

  it("rejects text that is not an HTTP(S) URL", () => {
    expect(() => normalizeOpenAiCompatibleBaseUrl("127.0.0.1:8000")).toThrow();
  });
});

it("requires a key only when the endpoint needs one", () => {
  const input = { baseUrl: PRESET_BASE_URL, modelId: "example-model" };
  expect(openAiCompatibleConnectReady(input)).toBe(true);
  expect(openAiCompatibleConnectReady({ ...input, keyRequired: true })).toBe(false);
  expect(openAiCompatibleConnectReady({ ...input, keyRequired: true, apiKey: "fake-key" })).toBe(
    true,
  );
});

it("collects the presets the catalog offers", () => {
  expect(compatibleEndpointPresets([{}, { endpointPresets: presets }])).toEqual(presets);
  // Several compatible entries carry the same presets; each address is offered once.
  expect(
    compatibleEndpointPresets([{ endpointPresets: presets }, { endpointPresets: presets }]),
  ).toEqual(presets);
});

it.each([
  "https://hosted.example.test",
  "https://hosted.example.test/",
  "https://hosted.example.test/v1/",
  " HTTPS://HOSTED.EXAMPLE.TEST:443/?q=x ",
])("matches the normalized preset URL %s", (url) => {
  expect(matchCompatibleEndpointPreset(presets, url)?.name).toBe("Hosted");
});
it.each([
  undefined,
  "invalid",
  "https://hosted.example.test.evil.test",
  "https://hosted.example.test/v2",
  "http://hosted.example.test",
  "https://user:pass@hosted.example.test",
])("matches no preset for %s", (url) => {
  expect(matchCompatibleEndpointPreset(presets, url)).toBeUndefined();
});

it.each(["https://hosted.example.test", "https://hosted.example.test/v1/"])(
  "matches equivalent saved endpoints: %s",
  (baseUrl) => {
    expect(savedCompatibleEndpointMatches(baseUrl, PRESET_BASE_URL)).toBe(true);
  },
);
it.each(["", "https://", "https://other.test", "https://hosted.example.test/v2"])(
  "does not inherit credentials for %s",
  (baseUrl) => {
    expect(savedCompatibleEndpointMatches(baseUrl, PRESET_BASE_URL)).toBe(false);
  },
);
it("does not match a missing saved endpoint", () => {
  expect(savedCompatibleEndpointMatches(PRESET_BASE_URL, undefined)).toBe(false);
});

describe("Qwen Model Studio selection", () => {
  it("builds the regional workspace address from region, workspace and plan together", () => {
    expect(
      buildQwenModelStudioBaseUrl({
        region: "eu-central-1",
        plan: "pay-as-you-go",
        workspaceId: "ws-example",
      }),
    ).toBe("https://ws-example.eu-central-1.maas.aliyuncs.com/compatible-mode/v1");
    expect(buildQwenModelStudioBaseUrl({ region: "ap-southeast-1", plan: "token-plan" })).toBe(
      "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    );
  });

  it("round-trips a complete address and refuses every incomplete mix", () => {
    const payAsYouGo = buildQwenModelStudioBaseUrl({
      region: "cn-beijing",
      plan: "pay-as-you-go",
      workspaceId: "ws-example",
    });
    expect(parseQwenModelStudioBaseUrl(payAsYouGo)).toEqual({
      region: "cn-beijing",
      plan: "pay-as-you-go",
      workspaceId: "ws-example",
    });
    expect(
      parseQwenModelStudioBaseUrl(
        buildQwenModelStudioBaseUrl({ region: "us-east-1", plan: "token-plan" }),
      ),
    ).toEqual({ region: "us-east-1", plan: "token-plan" });
    // No workspace for pay-as-you-go, a workspace with Token Plan, a reserved
    // workspace name, and an unknown region are all refused, never repaired.
    expect(() =>
      buildQwenModelStudioBaseUrl({ region: "cn-beijing", plan: "pay-as-you-go" }),
    ).toThrow(/region, workspace and plan together/);
    expect(() =>
      buildQwenModelStudioBaseUrl({
        region: "cn-beijing",
        plan: "token-plan",
        workspaceId: "ws-example",
      }),
    ).toThrow(/region, workspace and plan together/);
    expect(() =>
      buildQwenModelStudioBaseUrl({
        region: "cn-beijing",
        plan: "pay-as-you-go",
        workspaceId: "token-plan",
      }),
    ).toThrow(/region, workspace and plan together/);
    expect(
      parseQwenModelStudioBaseUrl(
        "https://ws-example.xx-unknown-1.maas.aliyuncs.com/compatible-mode/v1",
      ),
    ).toBeNull();
    expect(() => assertQwenModelStudioBaseUrl(QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE)).toThrow(
      /region, workspace and plan together/,
    );
    expect(() =>
      assertQwenModelStudioBaseUrl(
        "https://trial.eu-central-1.maas.aliyuncs.com/compatible-mode/v1",
      ),
    ).toThrow(/region, workspace and plan together/);
    expect(() =>
      assertQwenModelStudioBaseUrl("https://api.cohere.ai/compatibility/v1"),
    ).not.toThrow();
  });

  it("matches the Qwen preset by template and by complete address, never by a partial one", () => {
    const qwen = {
      id: "qwen-model-studio",
      name: "Qwen (Alibaba Model Studio)",
      baseUrl: QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
      parameterized: "qwen-model-studio" as const,
      keyRequirement: "required" as const,
    };
    expect(matchCompatibleEndpointPreset([qwen], QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE)).toBe(qwen);
    expect(
      matchCompatibleEndpointPreset(
        [qwen],
        "https://ws-example.ap-northeast-1.maas.aliyuncs.com/compatible-mode/v1",
      ),
    ).toBe(qwen);
    expect(
      matchCompatibleEndpointPreset(
        [qwen],
        "https://ws-example.xx-unknown-1.maas.aliyuncs.com/compatible-mode/v1",
      ),
    ).toBeUndefined();
  });

  it("keeps connecting disabled until the Qwen address is complete", () => {
    const ready = (baseUrl: string) =>
      openAiCompatibleConnectReady({
        baseUrl,
        modelId: "qwen-example",
        apiKey: "fake-key",
        keyRequired: true,
      });
    expect(ready(QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE)).toBe(false);
    expect(ready("https://ws-example.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1")).toBe(true);
  });
});

describe("preset key requirement", () => {
  it("needs a key for hosted presets and none for a keyless local server", () => {
    expect(compatiblePresetKeyRequired(undefined)).toBe(false);
    expect(compatiblePresetKeyRequired({ name: "Hosted", baseUrl: PRESET_BASE_URL })).toBe(true);
    expect(
      compatiblePresetKeyRequired({
        name: "Ollama (local)",
        baseUrl: "http://127.0.0.1:11434/v1",
        keyRequirement: "none",
      }),
    ).toBe(false);
    expect(
      compatiblePresetKeyRequired({
        name: "vLLM (local)",
        baseUrl: "http://127.0.0.1:8000/v1",
        keyRequirement: "optional",
      }),
    ).toBe(false);
    // A local connection is ready with a model id alone; the model can be
    // typed by hand when the server does not list it.
    expect(
      openAiCompatibleConnectReady({
        baseUrl: "http://127.0.0.1:11434/v1",
        modelId: "typed-by-hand",
        keyRequired: false,
      }),
    ).toBe(true);
  });
});

describe("modelEndpointLocality", () => {
  it("classifies loopback, LAN, public and blocked addresses from the address alone", () => {
    expect(modelEndpointLocality("http://127.0.0.1:11434/v1")).toBe("loopback");
    expect(modelEndpointLocality("http://localhost:8000/v1")).toBe("loopback");
    expect(modelEndpointLocality("http://[::1]:9931/v1")).toBe("loopback");
    expect(modelEndpointLocality("http://192.168.1.20:11434/v1")).toBe("lan");
    expect(modelEndpointLocality("http://10.0.0.8:8000/v1")).toBe("lan");
    expect(modelEndpointLocality("http://[fd00::1]:8000/v1")).toBe("lan");
    expect(modelEndpointLocality("http://mynas.local:8080/v1")).toBe("lan");
    expect(modelEndpointLocality("http://host.docker.internal:8000/v1")).toBe("lan");
    expect(modelEndpointLocality("https://api.example.com/v1")).toBe("public");
    expect(modelEndpointLocality("http://169.254.169.254/latest")).toBe("blocked");
    expect(modelEndpointLocality("http://[fe80::1]/v1")).toBe("blocked");
    expect(modelEndpointLocality("http://metadata.google.internal/")).toBe("blocked");
    expect(modelEndpointLocality("not a url")).toBeNull();
    expect(modelEndpointLocality("")).toBeNull();
  });

  it("names the local engine of a preset and nothing else", () => {
    expect(localModelEngineId({ id: "ollama-local", group: "local" })).toBe("ollama");
    expect(localModelEngineId({ id: "vllm-local", group: "local" })).toBe("vllm");
    expect(localModelEngineId({ id: "llama-cpp-local", group: "local" })).toBe("llama-cpp");
    expect(localModelEngineId({ id: "custom-local", group: "local" })).toBe("other");
    expect(localModelEngineId({ id: "cohere", group: "other" })).toBeNull();
    expect(localModelEngineId(undefined)).toBeNull();
  });
});
