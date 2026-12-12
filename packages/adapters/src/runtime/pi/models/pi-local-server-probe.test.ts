import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeOpenAiCompatibleConnection } from "./pi-openai-compatible-provider.js";

/**
 * Fake Ollama / vLLM / llama.cpp servers on loopback: the guided test must
 * read health then the installed model list, never send a generation, and
 * turn a stopped server, a wrong port or a required key into an
 * actionable error. No weights are downloaded or stored anywhere here.
 */

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((r) => server.close(r))));
});

async function fakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ baseUrl: string; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, paths };
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

describe("guided local server probe", () => {
  it("reads Ollama health from /api/tags, then lists installed models with unknown context", async () => {
    const { baseUrl, paths } = await fakeServer((req, res) => {
      if (req.url === "/api/tags")
        return json(res, 200, { models: [{ name: "llama3.1:8b" }, { name: "qwen3:4b" }] });
      if (req.url === "/v1/models")
        return json(res, 200, { data: [{ id: "llama3.1:8b" }, { id: "qwen3:4b" }] });
      return json(res, 404, {});
    });
    const result = await probeOpenAiCompatibleConnection({ baseUrl, engine: "ollama" });
    expect(result.health).toBe("ok");
    expect(result.locality).toBe("loopback");
    expect(result.models).toEqual(["llama3.1:8b", "qwen3:4b"]);
    // Ollama's list reports no context: unknown, never invented.
    expect(result.modelDetails).toEqual({});
    expect(paths).toEqual(["GET /api/tags", "GET /v1/models"]);
  });

  it("reads vLLM health and the served context from max_model_len", async () => {
    const { baseUrl, paths } = await fakeServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200);
        return res.end();
      }
      if (req.url === "/v1/models")
        return json(res, 200, { data: [{ id: "Qwen/Qwen3-4B", max_model_len: 32768 }] });
      return json(res, 404, {});
    });
    const result = await probeOpenAiCompatibleConnection({ baseUrl, engine: "vllm" });
    expect(result.health).toBe("ok");
    expect(result.modelDetails).toEqual({ "Qwen/Qwen3-4B": { contextWindow: 32768 } });
    expect(paths).toEqual(["GET /health", "GET /v1/models"]);
  });

  it("reports llama.cpp still loading, then lists models with meta.n_ctx", async () => {
    const { baseUrl } = await fakeServer((req, res) => {
      if (req.url === "/health") return json(res, 503, { error: { message: "Loading model" } });
      if (req.url === "/v1/models")
        return json(res, 200, { data: [{ id: "local.gguf", meta: { n_ctx: 8192 } }] });
      return json(res, 404, {});
    });
    const result = await probeOpenAiCompatibleConnection({ baseUrl, engine: "llama-cpp" });
    expect(result.health).toBe("starting");
    expect(result.modelDetails).toEqual({ "local.gguf": { contextWindow: 8192 } });
  });

  it("names a stopped server or wrong port with the address to check", async () => {
    // A port nothing listens on: start a server, close it, keep its address.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const wrongPort = `http://127.0.0.1:${port}/v1`;
    await expect(
      probeOpenAiCompatibleConnection({ baseUrl: wrongPort, engine: "ollama" }),
    ).rejects.toThrow(
      new RegExp(`Could not reach the model server at http://127\\.0\\.0\\.1:${port}\\.`),
    );
    await expect(
      probeOpenAiCompatibleConnection({ baseUrl: wrongPort, engine: "ollama" }),
    ).rejects.toThrow(/address and port are right/);
  });

  it("asks for the local key when the server requires one, and accepts it when given", async () => {
    const { baseUrl } = await fakeServer((req, res) => {
      if (req.headers.authorization !== "Bearer fake-local-key")
        return json(res, 401, { error: "unauthorized" });
      if (req.url === "/health") {
        res.writeHead(200);
        return res.end();
      }
      return json(res, 200, { data: [{ id: "served-model" }] });
    });
    await expect(probeOpenAiCompatibleConnection({ baseUrl, engine: "vllm" })).rejects.toThrow(
      /requires an API key/,
    );
    const result = await probeOpenAiCompatibleConnection({
      baseUrl,
      engine: "vllm",
      apiKey: "fake-local-key",
    });
    expect(result.models).toEqual(["served-model"]);
  });

  it("never probes metadata or link-local targets, whatever the engine", async () => {
    for (const baseUrl of ["http://169.254.169.254/v1", "http://[fe80::1]:8000/v1"]) {
      await expect(probeOpenAiCompatibleConnection({ baseUrl, engine: "ollama" })).rejects.toThrow(
        /blocked metadata or link-local host/,
      );
    }
  });
});
