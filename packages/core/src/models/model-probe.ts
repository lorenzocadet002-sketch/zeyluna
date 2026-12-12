import type { CompatibleEndpointPreset, ModelApiProtocol, ModelHeaderRow } from "@rakazo/contracts";
import {
  localModelEngineId,
  ModelHeaderRowsSchema,
  modelEndpointLocality,
  modelHeadersInput,
  normalizeOpenAiCompatibleBaseUrl,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";

export const MODEL_DISCOVERY_DELAY_MS = 450;

/**
 * Found models are offered with none chosen until the user picks one or chooses to type an id;
 * a typed id the server did not list keeps the text field.
 */
export function offersFoundModels(
  rows: readonly string[],
  modelId: string,
  typing: boolean,
): boolean {
  return rows.length > 0 && !typing && (!modelId || rows.includes(modelId));
}

export function isUnlistedCompatibleModel(modelId: string, models: readonly string[]): boolean {
  const id = modelId.trim();
  return Boolean(id && models.length && !models.includes(id));
}

/** A key can survive an edit only when it still targets the same endpoint. */
export function sameCompatibleModelEndpoint(previous: string, next: string): boolean {
  if (previous.trim() === next.trim()) return true;
  try {
    return savedCompatibleEndpointMatches(next, normalizeOpenAiCompatibleBaseUrl(previous));
  } catch {
    return false;
  }
}

/** Once the endpoint has enough information, schedule discovery for this exact configuration. */
export function compatibleModelDiscovery(input: {
  baseUrl: string;
  apiKey: string;
  apiProtocol: ModelApiProtocol;
  headerRows: ModelHeaderRow[] | null;
  preset?: CompatibleEndpointPreset;
  credential?: { id: string; hasKey: boolean; baseUrl?: string };
}) {
  const { preset, credential, headerRows, apiProtocol } = input;
  if (headerRows !== null && !ModelHeaderRowsSchema.safeParse(headerRows).success) return null;
  const apiKey = preset?.publicModels ? undefined : input.apiKey.trim() || undefined;
  const saved = savedCompatibleEndpointMatches(input.baseUrl, credential?.baseUrl)
    ? credential
    : undefined;
  // A hosted preset waits for its key; a local server may need none, or only
  // the optional key its owner set, so its model list can be read as-is.
  const keylessPreset =
    preset?.publicModels ||
    preset?.keyRequirement === "none" ||
    preset?.keyRequirement === "optional";
  if (preset && !keylessPreset && !apiKey && !saved?.hasKey) return null;
  try {
    const baseUrl = normalizeOpenAiCompatibleBaseUrl(input.baseUrl);
    const locality = modelEndpointLocality(baseUrl);
    return {
      baseUrl,
      apiKey,
      apiProtocol,
      headers: modelHeadersInput(headerRows),
      credentialId: preset?.publicModels ? undefined : saved?.id,
      engine: localModelEngineId(preset) ?? undefined,
      // A server on this computer or the local network is never probed
      // until the person presses Test: opening the form or typing an
      // address sends nothing to it.
      manualOnly: preset?.group === "local" || locality === "loopback" || locality === "lan",
    };
  } catch {
    return null;
  }
}

export type ProbedModelDetails = {
  contextWindow?: number;
  maxTokens?: number;
  images?: boolean;
  reasoning?: boolean;
};

export type ModelProbeState = {
  models: string[];
  baseUrl: string | null;
  probing: boolean;
  /** What the server itself reported per model; absence means unknown. */
  modelDetails: Record<string, ProbedModelDetails>;
  health: "ok" | "starting" | "unknown" | null;
};

export const initialModelProbeState: ModelProbeState = {
  models: [],
  baseUrl: null,
  probing: false,
  modelDetails: {},
  health: null,
};

/** Keep only the latest probe, including when its connection changes or its screen closes. */
export function createModelProbe(onChange: (state: ModelProbeState) => void) {
  let revision = 0;
  return {
    invalidate() {
      revision += 1;
    },
    reset() {
      revision += 1;
      onChange(initialModelProbeState);
    },
    async probe(options: {
      baseUrl: string;
      apiKey: string;
      request: (input: { baseUrl: string; apiKey?: string }) => Promise<{
        models: string[];
        modelDetails?: Record<string, ProbedModelDetails>;
        health?: "ok" | "starting" | "unknown";
      }>;
      onSuccess: (models: string[]) => void;
      onError: (error: unknown) => void;
    }) {
      const baseUrl = options.baseUrl.trim();
      if (!baseUrl) return;
      const requestRevision = ++revision;
      onChange({ ...initialModelProbeState, probing: true });
      try {
        const { models, modelDetails, health } = await options.request({
          baseUrl,
          apiKey: options.apiKey.trim() || undefined,
        });
        if (requestRevision !== revision) return;
        onChange({
          models,
          baseUrl,
          probing: false,
          modelDetails: modelDetails ?? {},
          health: health ?? null,
        });
        options.onSuccess(models);
      } catch (error) {
        if (requestRevision !== revision) return;
        onChange(initialModelProbeState);
        options.onError(error);
      }
    },
  };
}
