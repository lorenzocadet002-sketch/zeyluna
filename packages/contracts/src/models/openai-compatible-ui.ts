import {
  ipVersion,
  isCloudMetadataHost,
  isLinkLocalAddress,
  isLoopbackHost,
  isNonPublicAddress,
  normalizeHost,
} from "../clients/network-host.js";
import { ConnectionSetupError } from "../integrations/connection-setup-error.js";
import type { CompatibleEndpointPreset, ModelCatalogEntry } from "./model-connections.js";

/**
 * Where a model server address sits, from the address alone: this computer
 * (loopback), the person's own network (private IP, mDNS `.local`, the
 * Docker host), a public host, or a metadata/link-local target that is
 * always refused. A public name that resolves privately is not classified
 * here; the server's address check refuses that answer at request time.
 * Null when the text is not an http(s) address yet.
 */
export type ModelEndpointLocality = "loopback" | "lan" | "public" | "blocked";

export function modelEndpointLocality(
  baseUrl: string | null | undefined,
): ModelEndpointLocality | null {
  let url: URL;
  try {
    url = new URL((baseUrl ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = normalizeHost(url.hostname);
  if (isCloudMetadataHost(host) || (ipVersion(host) !== 0 && isLinkLocalAddress(host)))
    return "blocked";
  if (isLoopbackHost(host)) return "loopback";
  if (host === "host.docker.internal" || host.endsWith(".local")) return "lan";
  if (ipVersion(host) !== 0) return isNonPublicAddress(host) ? "lan" : "public";
  return "public";
}

/** The local engines the guided setup knows by name; anything else is "other". */
export type LocalModelEngineId = "ollama" | "vllm" | "llama-cpp" | "other";

export function localModelEngineId(
  preset: Pick<CompatibleEndpointPreset, "id" | "group"> | undefined,
): LocalModelEngineId | null {
  if (!preset || preset.group !== "local") return null;
  switch (preset.id) {
    case "ollama-local":
      return "ollama";
    case "vllm-local":
      return "vllm";
    case "llama-cpp-local":
      return "llama-cpp";
    default:
      return "other";
  }
}

/**
 * How the person starts each engine themselves. Zeyluna never starts,
 * supervises, downloads or stores an engine or its model weights; these
 * lines are shown as instructions only.
 */
export const LOCAL_MODEL_ENGINE_START_COMMANDS: Record<LocalModelEngineId, string> = {
  ollama: "ollama serve",
  vllm: "vllm serve <model>",
  "llama-cpp": "llama-server -m <model.gguf>",
  other: "",
};

/** Every hosted service the catalog offers for compatible connections. */
export function compatibleEndpointPresets(
  catalog: readonly Pick<ModelCatalogEntry, "endpointPresets">[],
): CompatibleEndpointPreset[] {
  // Every compatible catalog entry carries the same presets: offer each address once.
  const presets = catalog.flatMap((entry) => entry.endpointPresets ?? []);
  return presets.filter(
    (preset, index) => presets.findIndex((other) => other.baseUrl === preset.baseUrl) === index,
  );
}

/** The offered service or local server at this address, if any. */
export function matchCompatibleEndpointPreset(
  presets: readonly CompatibleEndpointPreset[],
  baseUrl: string | undefined,
): CompatibleEndpointPreset | undefined {
  // A parameterized preset is selected by its template before its fields
  // build a real address; the template itself is never an endpoint.
  const templated = presets.find(
    (preset) => preset.parameterized && preset.baseUrl === baseUrl?.trim(),
  );
  if (templated) return templated;
  let normalized: string;
  try {
    normalized = normalizeOpenAiCompatibleBaseUrl(baseUrl ?? "");
  } catch {
    return undefined;
  }
  return presets.find(
    (preset) =>
      preset.baseUrl === normalized ||
      (preset.parameterized === "qwen-model-studio" &&
        parseQwenModelStudioBaseUrl(normalized) !== null),
  );
}

/** Whether this preset cannot connect without a key. No preset means a free-form server. */
export function compatiblePresetKeyRequired(preset: CompatibleEndpointPreset | undefined): boolean {
  if (!preset) return false;
  return preset.keyRequirement === undefined || preset.keyRequirement === "required";
}

/**
 * Qwen on Alibaba Model Studio: the key, region, workspace and plan belong
 * together and cannot be mixed. Each region has its own key and model list;
 * a key from another region, workspace or plan is refused by the provider.
 * The address is built from the three fields, never typed as a template.
 */
export const QWEN_MODEL_STUDIO_REGIONS = [
  "cn-beijing",
  "ap-southeast-1",
  "eu-central-1",
  "ap-northeast-1",
  "cn-hongkong",
  "us-east-1",
] as const;
export type QwenModelStudioRegion = (typeof QWEN_MODEL_STUDIO_REGIONS)[number];

/** Plans served on the regional Model Studio domain. Other plans use other addresses. */
export const QWEN_MODEL_STUDIO_PLANS = ["pay-as-you-go", "token-plan"] as const;
export type QwenModelStudioPlan = (typeof QWEN_MODEL_STUDIO_PLANS)[number];

export type QwenModelStudioSelection = {
  region: QwenModelStudioRegion;
  plan: QwenModelStudioPlan;
  /** The workspace the key belongs to; pay-as-you-go only, never with Token Plan. */
  workspaceId?: string;
};

/** Shown until the fields are complete; placeholders make it unusable as an address. */
export const QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE =
  "https://{workspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1";

const QWEN_WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const QWEN_RESERVED_WORKSPACE_IDS = new Set(["token-plan", "trial"]);

const QWEN_SELECTION_MESSAGE =
  "Qwen needs its region, workspace and plan together: choose the region and plan the key belongs to, and enter its workspace id for pay-as-you-go.";

/** The regional address for one complete selection; an incomplete mix is refused. */
export function buildQwenModelStudioBaseUrl(selection: QwenModelStudioSelection): string {
  const { region, plan } = selection;
  const workspaceId = selection.workspaceId?.trim() ?? "";
  if (!QWEN_MODEL_STUDIO_REGIONS.includes(region) || !QWEN_MODEL_STUDIO_PLANS.includes(plan)) {
    throw new ConnectionSetupError(QWEN_SELECTION_MESSAGE);
  }
  if (plan === "token-plan") {
    if (workspaceId) throw new ConnectionSetupError(QWEN_SELECTION_MESSAGE);
    return `https://token-plan.${region}.maas.aliyuncs.com/compatible-mode/v1`;
  }
  if (!QWEN_WORKSPACE_ID.test(workspaceId) || QWEN_RESERVED_WORKSPACE_IDS.has(workspaceId)) {
    throw new ConnectionSetupError(QWEN_SELECTION_MESSAGE);
  }
  return `https://${workspaceId}.${region}.maas.aliyuncs.com/compatible-mode/v1`;
}

/** The selection an address encodes, or null when it is not a complete Qwen address. */
export function parseQwenModelStudioBaseUrl(baseUrl: string): QwenModelStudioSelection | null {
  let url: URL;
  try {
    url = new URL(normalizeOpenAiCompatibleBaseUrl(baseUrl));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "") return null;
  if (url.pathname !== "/compatible-mode/v1") return null;
  const labels = url.hostname.split(".");
  if (labels.length !== 5 || labels.slice(2).join(".") !== "maas.aliyuncs.com") return null;
  const [workspaceId = "", region = ""] = labels;
  if (!QWEN_MODEL_STUDIO_REGIONS.includes(region as QwenModelStudioRegion)) return null;
  const typedRegion = region as QwenModelStudioRegion;
  if (workspaceId === "token-plan") return { region: typedRegion, plan: "token-plan" };
  if (!QWEN_WORKSPACE_ID.test(workspaceId) || QWEN_RESERVED_WORKSPACE_IDS.has(workspaceId)) {
    return null;
  }
  return { region: typedRegion, plan: "pay-as-you-go", workspaceId };
}

/**
 * Refuse a half-built Qwen address instead of sending a key to the wrong
 * region, workspace or plan. Other addresses pass untouched.
 */
export function assertQwenModelStudioBaseUrl(baseUrl: string): void {
  const trimmed = baseUrl.trim();
  const looksQwen =
    trimmed.includes("{workspaceId}") ||
    trimmed.includes("{region}") ||
    /\.maas\.aliyuncs\.com(?:[/:?#]|$)/i.test(trimmed);
  if (looksQwen && parseQwenModelStudioBaseUrl(trimmed) === null) {
    throw new ConnectionSetupError(QWEN_SELECTION_MESSAGE);
  }
}

/** Connect when base URL and model id are set, and a key when the endpoint needs one. */
export function openAiCompatibleConnectReady(input: {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  keyRequired?: boolean;
}): boolean {
  const baseUrl = input.baseUrl.trim();
  // A template or half-built Qwen address is not an endpoint yet.
  let addressReady = Boolean(baseUrl);
  try {
    assertQwenModelStudioBaseUrl(baseUrl);
  } catch {
    addressReady = false;
  }
  return Boolean(
    addressReady && input.modelId.trim() && (!input.keyRequired || input.apiKey?.trim()),
  );
}

/** The request path people paste from provider docs instead of the base URL. */
const PASTED_ENDPOINT_SUFFIX = /\/(?:chat\/completions|completions|responses|models|embeddings)$/i;

/** The canonical endpoint the server stores: trailing slashes dropped, a pasted request path
 * (`/chat/completions`, `/models`, ...) removed, `/v1` added only when no
 * path segment is already a version (`v1`, `v4`, `v1beta`, ...), so gateways that route models by
 * path (`/v1/some-model`) keep their URL verbatim. */
export function normalizeOpenAiCompatibleBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConnectionSetupError("Base URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConnectionSetupError("Base URL must use http or https");
  }
  if (url.username || url.password) {
    throw new ConnectionSetupError("Base URL must not contain credentials");
  }
  let path = url.pathname.replace(/\/+$/, "").replace(PASTED_ENDPOINT_SUFFIX, "");
  const VERSION_SEGMENT = /^v\d+[a-z]*$/;
  if (!path.split("/").some((segment) => VERSION_SEGMENT.test(segment))) {
    path = path ? `${path}/v1` : "/v1";
  }
  return `${url.origin}${path}`;
}

/** Self-hosted voice defaults: Kokoro and Whisper as mlx-audio names them. */
export const DEFAULT_COMPATIBLE_TTS_MODEL = "mlx-community/Kokoro-82M-bf16";
export const DEFAULT_COMPATIBLE_STT_MODEL = "mlx-community/whisper-large-v3-turbo-asr-fp16";

/** Preferred default, explicit enabled id (preferred first), then a list-less legacy fallback.
 * Candidates must be in stable credential order, newest first.
 */
export function selectCompatibleModelCredential<
  C extends {
    defaultModel?: string | null;
    enabledModelIds?: readonly string[] | null;
  },
>(preferred: C, candidates: readonly C[], modelId: string): C | undefined {
  if (preferred.defaultModel === modelId || preferred.enabledModelIds?.includes(modelId))
    return preferred;
  return (
    candidates.find((candidate) => candidate.enabledModelIds?.includes(modelId)) ??
    (preferred.enabledModelIds === undefined ? preferred : undefined)
  );
}

/** Match a typed endpoint to the canonical saved endpoint; incomplete input never matches. */
export function savedCompatibleEndpointMatches(
  baseUrl: string,
  savedBaseUrl: string | undefined,
): boolean {
  try {
    return Boolean(savedBaseUrl) && normalizeOpenAiCompatibleBaseUrl(baseUrl) === savedBaseUrl;
  } catch {
    return false;
  }
}
