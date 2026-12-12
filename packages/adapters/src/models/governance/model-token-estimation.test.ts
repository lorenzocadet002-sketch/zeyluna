import { describe, expect, it } from "vitest";
import {
  estimateGatewayInputTokens,
  isLocalModelConnection,
  plannedGatewayOutputTokens,
} from "./model-token-estimation.js";

describe("gateway token estimation", () => {
  it("reserves prudently above the shared context estimate", () => {
    expect(estimateGatewayInputTokens(1_000)).toBe(1_182);
    expect(estimateGatewayInputTokens(0)).toBe(32);
    expect(estimateGatewayInputTokens(Number.NaN)).toBe(32);
  });

  it("reserves the sent output ceiling, else the model ceiling, else zero", () => {
    expect(plannedGatewayOutputTokens(4_096, 8_192)).toBe(4_096);
    expect(plannedGatewayOutputTokens(undefined, 8_192)).toBe(8_192);
    expect(plannedGatewayOutputTokens(undefined, undefined)).toBe(0);
    expect(plannedGatewayOutputTokens(0, undefined)).toBe(0);
  });

  it("identifies local connections by provider or loopback endpoint only", () => {
    expect(isLocalModelConnection({ provider: "local" })).toBe(true);
    expect(
      isLocalModelConnection({
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
      }),
    ).toBe(true);
    expect(
      isLocalModelConnection({
        provider: "openai-compatible",
        baseUrl: "http://localhost:1234/v1",
      }),
    ).toBe(true);
    expect(
      isLocalModelConnection({
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
      }),
    ).toBe(false);
    expect(isLocalModelConnection({ provider: "openai", baseUrl: "not a url" })).toBe(false);
    expect(isLocalModelConnection({ provider: "openai" })).toBe(false);
  });
});
