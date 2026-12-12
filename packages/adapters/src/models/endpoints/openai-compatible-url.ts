import type { CompatibleEndpointPreset, ModelEndpointLocality } from "@rakazo/contracts";
import {
  assertQwenModelStudioBaseUrl,
  ConnectionSetupError,
  ipVersion,
  isCloudMetadataHost,
  isLinkLocalAddress,
  isLoopbackHost,
  isNonPublicAddress,
  matchCompatibleEndpointPreset,
  modelEndpointLocality,
  normalizeHost,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
} from "@rakazo/contracts";
import { parseEnvFlag } from "@rakazo/core";
import { modelProviderAllowlist } from "../model-provider-allowlist.js";

export { normalizeOpenAiCompatibleBaseUrl, OPENAI_COMPATIBLE_PROVIDER_ID };

/**
 * Compatible services and local servers the catalog offers by name, in list
 * order. Defining a preset never probes it: the network is only touched
 * after the person picks one and asks to connect or test.
 *
 * Local presets point at loopback. Defining one probes nothing; the
 * endpoint policy below decides what a connection the person created may
 * reach once they ask to test or connect.
 */
export const COMPATIBLE_ENDPOINT_PRESETS: CompatibleEndpointPreset[] = [
  {
    id: "qwen-model-studio",
    name: "Qwen (Alibaba Model Studio)",
    baseUrl: QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
    group: "other",
    keyRequirement: "required",
    editableBaseUrl: true,
    parameterized: "qwen-model-studio",
  },
  {
    id: "cohere",
    name: "Cohere",
    baseUrl: "https://api.cohere.ai/compatibility/v1",
    group: "other",
    keyRequirement: "required",
  },
  {
    id: "ollama-local",
    name: "Ollama (local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    group: "local",
    keyRequirement: "none",
    editableBaseUrl: true,
  },
  {
    id: "vllm-local",
    name: "vLLM (local)",
    baseUrl: "http://127.0.0.1:8000/v1",
    group: "local",
    keyRequirement: "optional",
    editableBaseUrl: true,
  },
  {
    // Current llama-server documentation uses port 9931; older installs often
    // use 8080, so the address stays editable and is never assumed.
    id: "llama-cpp-local",
    name: "llama.cpp (local)",
    baseUrl: "http://127.0.0.1:9931/v1",
    group: "local",
    keyRequirement: "optional",
    editableBaseUrl: true,
  },
  {
    id: "ollama-cloud",
    name: "Ollama Cloud",
    baseUrl: "https://ollama.com/v1",
    group: "secondary",
    keyRequirement: "required",
  },
  {
    id: "concentrate",
    name: "Concentrate AI",
    baseUrl: "https://api.concentrate.ai/v1",
    publicModels: true,
    apiProtocol: "responses",
    group: "secondary",
    keyRequirement: "required",
  },
  {
    id: "deepinfra",
    name: "DeepInfra",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    group: "secondary",
    keyRequirement: "required",
  },
];

const BUILT_IN_PUBLIC_MODEL_HOSTS = presetHosts(COMPATIBLE_ENDPOINT_PRESETS);

/**
 * Exact public hosts of hosted presets. Parameterized addresses (Qwen) get
 * no host exemption: a workspace subdomain is not a built-in host. Local
 * presets are private and governed by the private-endpoint guard instead.
 */
function presetHosts(presets: CompatibleEndpointPreset[]): ReadonlySet<string> {
  return new Set(
    presets
      .filter((preset) => !preset.parameterized && preset.group !== "local")
      .map((preset) => normalizeHost(new URL(preset.baseUrl).hostname)),
  );
}

/**
 * Public hosts still exempt from RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC=0: unset keeps the
 * built-in set; set keeps only the hosts of presets the allowlist still offers.
 */
function builtInPublicModelHosts(): ReadonlySet<string> {
  const allowlist = modelProviderAllowlist();
  if (allowlist === null) return BUILT_IN_PUBLIC_MODEL_HOSTS;
  return presetHosts(compatibleEndpointPresetsFor(allowlist));
}

/**
 * The presets a deployment allowlist still offers. A preset needs the id the list names to
 * stay; one the list leaves out also loses its host exemption below.
 */
export function compatibleEndpointPresetsFor(
  allowlist: ReadonlySet<string> | null,
): CompatibleEndpointPreset[] {
  if (allowlist === null) return COMPATIBLE_ENDPOINT_PRESETS;
  return COMPATIBLE_ENDPOINT_PRESETS.filter(
    (preset) => preset.id !== undefined && allowlist.has(preset.id),
  );
}

export function compatibleEndpointPreset(baseUrl: string | undefined) {
  return matchCompatibleEndpointPreset(COMPATIBLE_ENDPOINT_PRESETS, baseUrl);
}

export function openAiCompatAllowPublicHosts(
  source: { RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC?: string } = process.env,
): boolean {
  return parseEnvFlag(
    "RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC",
    source.RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC,
    true,
  );
}

export function isPrivateOpenAiCompatibleHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  // mDNS names (`.local`, RFC 6762) name a machine on the local network; as for allowlisted
  // hostnames, every resolved address is still pinned to a non-public one at request time.
  if (
    isLoopbackHost(normalized) ||
    normalized === "host.docker.internal" ||
    normalized.endsWith(".local")
  )
    return true;
  if (isCloudMetadataHost(normalized)) return false;
  if (ipVersion(normalized) !== 0) return isNonPublicAddress(normalized);
  return (process.env.RAKAZO_OPENAI_COMPAT_PRIVATE_HOSTS ?? "")
    .split(",")
    .some((entry) => entry.trim() !== "" && normalizeHost(entry.trim()) === normalized);
}

/**
 * Inside a container, loopback is the container itself, so a server the person runs
 * on their own computer is reached through the host address the deployment names.
 */
export function loopbackOnHost(url: URL): URL {
  const host = process.env.RAKAZO_LOOPBACK_HOST?.trim();
  if (!host || !isLoopbackHost(normalizeHost(url.hostname))) return url;
  const target = new URL(url);
  target.hostname = host;
  return target;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = normalizeHost(hostname);
  return (
    isCloudMetadataHost(normalized) ||
    (ipVersion(normalized) !== 0 && isLinkLocalAddress(normalized))
  );
}

/**
 * Who may reach which model endpoints.
 *
 * Zeyluna is a personal, local product: a model connection the person
 * created may reach a server on this computer (loopback) by default, and
 * one on their own network (LAN) with the visible warning the setup
 * screens show. This allowance is scoped to user-created model
 * connections only: it does not widen MCP servers, connectors, memory
 * services or any arbitrary fetch, which keep their own operator gate
 * (`MCP_ALLOW_PRIVATE_ENDPOINT`). Cloud metadata and link-local targets
 * stay blocked under every setting, credentials in the URL stay refused,
 * a key still needs HTTPS on a public host, and a public name that
 * resolves to a private address is refused by the request-time address
 * check (DNS rebinding), as is a private name resolving publicly.
 *
 * The operator can always restrict: `RAKAZO_MODEL_LOCAL_ENDPOINTS=loopback`
 * keeps this computer only, `=off` refuses every private model endpoint,
 * and `=lan` (the default) allows both. A hosted or multi-user deployment
 * should set `loopback` or `off`, since there "this computer" and "the
 * local network" are the operator's, not the member's.
 * `MCP_ALLOW_PRIVATE_ENDPOINT=true` (the legacy operator escape) also
 * allows private model endpoints, unless the restriction above is set.
 * Callers that must never reach a private endpoint (operator-funded
 * credit connections, voice) pass `localEndpoints: "off"` explicitly.
 */
export type ModelLocalEndpointPolicy = "off" | "loopback" | "lan";

export type OpenAiCompatibleUrlPolicy = {
  allowPublic?: boolean;
  /** Legacy operator escape (`MCP_ALLOW_PRIVATE_ENDPOINT`): allows private endpoints. */
  allowPrivate?: boolean;
  /** Explicit local-endpoint scope; wins over the environment and `allowPrivate`. */
  localEndpoints?: ModelLocalEndpointPolicy;
};

export const MODEL_LOCAL_ENDPOINTS_ENV = "RAKAZO_MODEL_LOCAL_ENDPOINTS";

export function modelLocalEndpointPolicy(
  opts?: OpenAiCompatibleUrlPolicy,
  source: { [MODEL_LOCAL_ENDPOINTS_ENV]?: string } = process.env,
): ModelLocalEndpointPolicy {
  if (opts?.localEndpoints) return opts.localEndpoints;
  const configured = source[MODEL_LOCAL_ENDPOINTS_ENV]?.trim().toLowerCase();
  if (configured === "off" || configured === "loopback" || configured === "lan") return configured;
  if (configured) {
    throw new ConnectionSetupError(
      `${MODEL_LOCAL_ENDPOINTS_ENV} must be off, loopback or lan, received "${configured}".`,
    );
  }
  return "lan";
}

export const PRIVATE_MODEL_ENDPOINT_MESSAGE =
  "Private model endpoints are turned off on this server (RAKAZO_MODEL_LOCAL_ENDPOINTS=off).";

export const LAN_MODEL_ENDPOINT_MESSAGE =
  "Model endpoints on the local network are turned off on this server (RAKAZO_MODEL_LOCAL_ENDPOINTS=loopback allows this computer only).";

/** The locality of a hostname the private-host allowlist may also claim. */
function hostnameLocality(hostname: string): ModelEndpointLocality {
  const authority = hostname.includes(":") ? `[${hostname}]` : hostname;
  const locality = modelEndpointLocality(`http://${authority}/`);
  if (locality && locality !== "public") return locality;
  // An operator-listed private hostname is a LAN target whatever it is named.
  return isPrivateOpenAiCompatibleHostname(hostname) ? "lan" : "public";
}

/**
 * Refuse a private model hostname the policy does not allow. Public and
 * blocked hostnames are the caller's checks; this only scopes loopback
 * versus LAN for a connection the person created.
 */
export function assertModelLocalHostnameAllowed(
  hostname: string,
  opts?: OpenAiCompatibleUrlPolicy,
): void {
  const locality = hostnameLocality(hostname);
  if (locality !== "loopback" && locality !== "lan") return;
  const policy = modelLocalEndpointPolicy(opts);
  if (policy === "lan") return;
  if (policy === "loopback" && locality === "loopback") return;
  throw new ConnectionSetupError(
    policy === "off" ? PRIVATE_MODEL_ENDPOINT_MESSAGE : LAN_MODEL_ENDPOINT_MESSAGE,
  );
}

export function assertAllowedOpenAiCompatibleUrl(
  raw: string,
  opts?: OpenAiCompatibleUrlPolicy,
): URL {
  // A half-built Qwen address must fail here, before any key is sent to a
  // region, workspace or plan it does not belong to.
  assertQwenModelStudioBaseUrl(raw);
  const normalized = normalizeOpenAiCompatibleBaseUrl(raw);
  return assertAllowedOpenAiCompatibleRequestUrl(normalized, opts);
}

/**
 * When an API key will be sent, refuse public http:// endpoints so the Bearer
 * token is not cleartext on the public internet. Private / loopback http stays
 * allowed (local model servers). https:// is always fine for this check.
 */
export function assertHttpsForKeyedOpenAiCompatibleUrl(
  url: URL,
  apiKey: string | undefined | null,
  hasHeaders = false,
): void {
  if (!apiKey?.trim() && !hasHeaders) return;
  if (url.protocol === "https:") return;
  const hostname = normalizeHost(url.hostname);
  if (isPrivateOpenAiCompatibleHostname(hostname)) return;
  throw new ConnectionSetupError(
    hasHeaders
      ? "OpenAI-compatible endpoints that send an API key or custom headers must use HTTPS. Use an https:// URL, or omit the API key and custom headers on a private HTTP endpoint."
      : "OpenAI-compatible endpoints that send an API key must use HTTPS. Use an https:// URL, or omit the API key on a private HTTP endpoint.",
  );
}

export function assertAllowedOpenAiCompatibleRequestUrl(
  raw: string,
  opts?: OpenAiCompatibleUrlPolicy,
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectionSetupError("Model server URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConnectionSetupError("Model server URL must use http or https");
  }
  if (url.username || url.password) {
    throw new ConnectionSetupError("Model server URL must not contain credentials");
  }
  const hostname = normalizeHost(url.hostname);
  if (isBlockedHostname(hostname)) {
    throw new ConnectionSetupError("Base URL targets a blocked metadata or link-local host");
  }
  const allowPublic = opts?.allowPublic ?? openAiCompatAllowPublicHosts();
  if (isPrivateOpenAiCompatibleHostname(hostname)) {
    assertModelLocalHostnameAllowed(hostname, opts);
    return url;
  }
  const builtInPublicHost =
    url.protocol === "https:" && url.port === "" && builtInPublicModelHosts().has(url.hostname);
  if (!allowPublic && !builtInPublicHost) {
    throw new ConnectionSetupError("Public model endpoints are disabled on this server.");
  }
  return url;
}
