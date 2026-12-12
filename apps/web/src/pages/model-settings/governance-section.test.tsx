// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const governanceView = {
  connections: [
    {
      credentialId: "c1",
      provider: "openai-compatible",
      enabled: true,
      priority: 2,
      poolKey: "main",
      limitScopeId: "s1",
      healthStatus: "cooldown",
      cooldownUntil: "2999-01-01T00:00:00.000Z",
      quotaResetAt: null,
      lastUsedAt: null,
      lastSuccessAt: "2026-12-12T09:00:00.000Z",
      lastErrorCode: "rate_limit_temporary",
      lastErrorAt: "2026-12-12T09:30:00.000Z",
    },
  ],
  scopes: [
    {
      id: "s1",
      provider: "openai-compatible",
      label: "Main account",
      kind: "account",
      region: null,
      endpoint: null,
      resetTimeZone: null,
    },
  ],
  limits: [
    {
      id: "l1",
      scopeId: "s1",
      credentialId: null,
      modelId: null,
      limits: { requestsPerMinute: 60 },
      source: "user",
      observedAt: null,
      provenanceNote: null,
    },
  ],
  usage: [
    {
      credentialId: "c1",
      scopeId: null,
      modelId: null,
      dimension: "requests_per_minute",
      used: 30,
      limit: null,
      remaining: null,
      resetAt: null,
      source: "estimated",
      observedAt: "2026-12-12T10:00:00.000Z",
    },
  ],
};

const api = vi.hoisted(() => ({
  governance: {
    get: vi.fn(),
    updateConnection: vi.fn(async () => ({})),
    createScope: vi.fn(async () => ({ id: "s2" })),
    setLimit: vi.fn(async () => ({})),
    removeLimit: vi.fn(async () => ({ ok: true })),
    resetHealth: vi.fn(async () => ({})),
  },
  probeOpenAiCompatible: vi.fn(async () => ({ models: ["a", "b"] })),
  probeCatalog: vi.fn(async () => ({ models: ["a"] })),
  probeCli: vi.fn(async () => ({ models: [] })),
  rename: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../../lib/query/space-rpc", () => ({
  useSpaceRpc: () => ({ models: api }),
  useBoundSpaceId: () => "space",
}));
vi.mock("../../lib/query/rpc", async (original) => ({
  ...(await original<typeof import("../../lib/query/rpc")>()),
  rpcForSpace: () => ({ models: api, me: vi.fn() }),
  selectedSpaceId: () => "space",
}));

import { GovernanceSection } from "./governance-section";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

const credential = {
  id: "c1",
  provider: "openai-compatible",
  label: "Ollama",
  hasKey: false,
  isDefault: true,
  baseUrl: "http://127.0.0.1:11434/v1",
  authKind: "openai_compatible" as const,
};

async function render() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <GovernanceSection
          credential={credential}
          providerName="Ollama"
          models={[{ id: "model-a", label: "Model A" }]}
        />
      </QueryClientProvider>,
    ),
  );
  await act(async () => {
    await vi.waitFor(() => expect(container.textContent).toContain("Cooling down"));
  });
}
async function clickText(text: string) {
  const found = [...container.querySelectorAll<HTMLElement>("button")].find((entry) =>
    entry.textContent?.includes(text),
  );
  if (!found) throw new Error(`Missing button ${text}`);
  await act(async () => found.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "en", messages: {} });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = () => undefined;
  api.governance.get.mockReset().mockResolvedValue(governanceView);
  for (const fn of [
    api.governance.updateConnection,
    api.governance.setLimit,
    api.governance.resetHealth,
    api.probeOpenAiCompatible,
  ])
    fn.mockClear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("GovernanceSection", () => {
  it("shows state, place, scope, pool, quota with source, and no secret", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("On this computer");
    expect(text).toContain("Scope: Main account");
    expect(text).toContain("Pool: main");
    expect(text).toContain("30 / 60");
    expect(text).toContain("30 left");
    expect(text).toContain("Declared by you");
    expect(text).toContain("rate_limit_temporary");
    expect(text).not.toContain("sk-");
    const bar = container.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("30");
  });

  it("tests without generation, resets health, and saves edited limits", async () => {
    await render();
    await clickText("Test connection");
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain("no generation used"));
    });
    expect(api.probeOpenAiCompatible).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:11434/v1",
      credentialId: "c1",
    });
    expect(api.governance.resetHealth).toHaveBeenCalledWith({
      credentialId: "c1",
      reason: "tested",
    });

    await clickText("Edit scope, pool and limits");
    const rpm = container.querySelector<HTMLInputElement>("#governance-limit-requestsPerMinute");
    if (!rpm) throw new Error("Missing RPM field");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(rpm, "45");
      rpm.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickText("Save limits");
    await act(async () => {
      await vi.waitFor(() => expect(api.governance.setLimit).toHaveBeenCalled());
    });
    expect(api.governance.setLimit).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: "c1",
        modelId: null,
        limits: expect.objectContaining({ requestsPerMinute: 45 }),
      }),
    );
  });

  it("rejects an invalid limit instead of saving it", async () => {
    await render();
    await clickText("Edit scope, pool and limits");
    const rpm = container.querySelector<HTMLInputElement>("#governance-limit-requestsPerMinute");
    if (!rpm) throw new Error("Missing RPM field");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(rpm, "0");
      rpm.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Enter a positive whole number");
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
      entry.textContent?.includes("Save limits"),
    );
    expect(save?.disabled).toBe(true);
  });
});
