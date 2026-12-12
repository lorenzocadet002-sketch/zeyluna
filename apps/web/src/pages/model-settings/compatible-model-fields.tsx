import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { QwenModelStudioPlan, QwenModelStudioRegion } from "@rakazo/contracts";
import {
  buildQwenModelStudioBaseUrl,
  localModelEngineId,
  modelEndpointLocality,
  parseQwenModelStudioBaseUrl,
  QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
  QWEN_MODEL_STUDIO_PLANS,
  QWEN_MODEL_STUDIO_REGIONS,
} from "@rakazo/contracts";
import {
  isUnlistedCompatibleModel,
  offersFoundModels,
  sameCompatibleModelEndpoint,
  toggleEnabledModelId,
} from "@rakazo/core";
import {
  Button,
  Checkbox,
  Disclosure,
  Field,
  FieldLabel,
  Input,
  Label,
  ListSearchInput,
  OptionSelect,
} from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useState } from "react";
import { ModelHeadersEditor } from "../../components/models/ModelHeadersEditor";
import { Notice } from "../../components/Notice";

import type { ModelSettingsState } from "./use-model-settings";

const OTHER_MODEL = "__rakazo_custom_model__";

export function CompatibleModelFields({
  keyField,
  resetOpenAiCompatibleProbe,
  headerRows,
  setHeaderRows,
  savedHeaderEndpointMatches,
  credential,
  apiProtocol,
  baseUrl,
  busy,
  cancelOAuthAttempt,
  compatibleRows,
  enabledModelIds,
  endpointPreset,
  modelId,
  setModelId,
  typingAt,
  setTypingAt,
  discoverModels,
  probeError,
  probeModels,
  probeModelDetails,
  probeHealth,
  probing,
  selectionRevisionRef,
  setEnabledModelIds,
  setError,
  updateApiProtocol,
  updateBaseUrl,
}: Pick<
  ModelSettingsState,
  | "resetOpenAiCompatibleProbe"
  | "headerRows"
  | "setHeaderRows"
  | "savedHeaderEndpointMatches"
  | "credential"
  | "apiProtocol"
  | "baseUrl"
  | "busy"
  | "cancelOAuthAttempt"
  | "compatibleRows"
  | "enabledModelIds"
  | "endpointPreset"
  | "modelId"
  | "setModelId"
  | "typingAt"
  | "setTypingAt"
  | "discoverModels"
  | "probeError"
  | "probeModels"
  | "probeModelDetails"
  | "probeHealth"
  | "probing"
  | "selectionRevisionRef"
  | "setEnabledModelIds"
  | "setError"
  | "updateApiProtocol"
  | "updateBaseUrl"
> & { keyField?: ReactNode }) {
  const { t } = useLingui();
  const {
    query,
    setQuery,
    showSearch,
    visible: visibleRows,
    hiddenSelectedCount,
  } = useListSearch(compatibleRows, {
    text: (id) => id,
    id: (id) => id,
    selectedIds: [modelId, ...enabledModelIds],
  });
  const hasSearchQuery = query.trim().length > 0;
  const locality = modelEndpointLocality(baseUrl);
  const local = endpointPreset?.group === "local" || locality === "loopback" || locality === "lan";
  const engine = localModelEngineId(endpointPreset);
  const listed = offersFoundModels(
    compatibleRows,
    modelId,
    typingAt !== null && sameCompatibleModelEndpoint(typingAt, baseUrl),
  );
  return (
    <div className="block text-body text-muted-foreground">
      {endpointPreset?.parameterized === "qwen-model-studio" ? (
        <QwenModelStudioFields baseUrl={baseUrl} disabled={busy} onChangeBaseUrl={updateBaseUrl} />
      ) : endpointPreset && !endpointPreset.editableBaseUrl ? null : (
        <Field>
          <FieldLabel htmlFor="model-base-url" className="font-normal text-muted-foreground">
            <Trans>Server URL</Trans>
          </FieldLabel>
          <Input
            id="model-base-url"
            value={baseUrl}
            onChange={(event) => updateBaseUrl(event.target.value)}
            aria-label={t`OpenAI-compatible server URL`}
            placeholder="http://127.0.0.1:8000/v1"
            autoComplete="off"
            size="lg"
            className="text-foreground"
          />
        </Field>
      )}
      {local ? (
        <div className="mt-2 grid gap-2 text-muted-foreground">
          <p>
            <span className="font-medium text-foreground">
              {locality === "lan" ? t`On your local network` : t`On this computer`}
            </span>
            {" — "}
            <Trans>Start the server first; nothing is sent to a provider.</Trans>
          </p>
          {locality === "lan" ? (
            <Notice tone="warning">
              <span>{t`On your local network: anyone on this network may be able to use this server if it has no key. Only connect a server you control.`}</span>
            </Notice>
          ) : null}
          <p>{t`Zeyluna stores the address, the models you enable and your limits. The model weights and the engine stay where they are: Zeyluna never downloads or stores them, and never starts the server for you.`}</p>
          <p>{t`One request at a time by default for a local server; change it under the connection's limits.`}</p>
          <div>
            <Button
              type="button"
              variant="secondary"
              disabled={busy || probing || !baseUrl.trim()}
              onClick={discoverModels}
            >
              {probing ? <Trans>Testing…</Trans> : t`Test connection`}
            </Button>
          </div>
          {probeHealth ? (
            <p role="status">
              {probeHealth === "ok"
                ? t`Server is responding.`
                : probeHealth === "starting"
                  ? t`Server is starting; the model may still be loading.`
                  : t`Server answered the model list; its health endpoint gave no clear answer.`}
            </p>
          ) : null}
        </div>
      ) : null}
      {keyField}
      <div className="mt-4 block">
        <span>
          <Trans>Model</Trans>
        </span>
        {listed ? (
          <OptionSelect
            size="lg"
            className="mt-2 text-foreground"
            value={modelId || null}
            placeholder={t`Choose a model`}
            onValueChange={(value) => {
              cancelOAuthAttempt("replaced");
              selectionRevisionRef.current += 1;
              setTypingAt(value === OTHER_MODEL ? baseUrl : null);
              setModelId(value === OTHER_MODEL ? "" : value);
              setError(null);
            }}
            aria-label={t`Models from server`}
            options={[
              ...compatibleRows.map((id) => ({ value: id, label: id })),
              { value: OTHER_MODEL, label: t`Other model…` },
            ]}
          />
        ) : (
          <Input
            value={modelId}
            onChange={(event) => {
              cancelOAuthAttempt("replaced");
              selectionRevisionRef.current += 1;
              setTypingAt(baseUrl);
              setModelId(event.target.value);
              setError(null);
            }}
            aria-label={t`Model id`}
            placeholder="exact-model-id"
            size="lg"
            className="mt-2 text-foreground"
          />
        )}
        {compatibleRows.length || hasSearchQuery ? (
          <Disclosure className="mt-4" summary={t`Enabled models`}>
            <div className="mt-3 grid gap-2" data-testid="compatible-model-rows">
              {showSearch ? (
                <ListSearchInput
                  query={query}
                  setQuery={setQuery}
                  label={t`Search models`}
                  placeholder={t`Search`}
                />
              ) : null}
              {hiddenSelectedCount > 0 ? (
                <p className="text-body-sm leading-[1.5] text-muted-foreground">
                  <Plural
                    value={hiddenSelectedCount}
                    one="# selected model is hidden by your search."
                    other="# selected models are hidden by your search."
                  />
                </p>
              ) : null}
              {visibleRows.map((id) => (
                <Label key={id} className="font-normal text-foreground">
                  <Checkbox
                    checked={id === modelId || enabledModelIds.includes(id)}
                    disabled={busy || id === modelId}
                    onCheckedChange={(checked) => {
                      selectionRevisionRef.current += 1;
                      setEnabledModelIds((current) => toggleEnabledModelId(current, id, checked));
                    }}
                  />
                  <span className="min-w-0 break-all">
                    {id}
                    {local ? (
                      <span className="block text-body-sm text-muted-foreground">
                        {probeModelDetails[id]?.contextWindow
                          ? t`Context ${probeModelDetails[id].contextWindow} tokens (from the server)`
                          : t`Context unknown (the server did not report it; you can set it in the model settings)`}
                      </span>
                    ) : null}
                  </span>
                </Label>
              ))}
              {visibleRows.length ? null : (
                <p>
                  <Trans>No matching models</Trans>
                </p>
              )}
            </div>
          </Disclosure>
        ) : null}
        {compatibleRows.length && !listed ? (
          <Button
            type="button"
            variant="link"
            className="mt-2 h-auto px-0 text-body-sm leading-[1.5] text-muted-foreground underline"
            onClick={() => {
              selectionRevisionRef.current += 1;
              setTypingAt(null);
              setModelId("");
            }}
          >
            <Trans>Use a found model</Trans>
          </Button>
        ) : null}
      </div>
      {isUnlistedCompatibleModel(modelId, probeModels) ? (
        <p className="mt-2 text-muted-foreground" role="status">
          <Trans>The server didn’t list this model.</Trans>
        </p>
      ) : null}
      {probing ? (
        <p className="mt-2" role="status">
          <Trans>Finding…</Trans>
        </p>
      ) : null}
      {probeError ? (
        <Notice tone="error" className="mt-2">
          <span>{probeError}</span>
          {local ? (
            <span className="block">
              {engine === "ollama"
                ? t`Start Ollama first (ollama serve), check the address and port, then test again.`
                : engine === "vllm"
                  ? t`Start vLLM first (vllm serve <model>), check the address and port, then test again.`
                  : engine === "llama-cpp"
                    ? t`Start llama.cpp first (llama-server -m <model.gguf>), check the address and port, then test again.`
                    : t`Start your model server first, check the address and port, then test again.`}
            </span>
          ) : null}{" "}
          <Button type="button" variant="text" onClick={discoverModels}>
            {local ? t`Test again` : <Trans>Try again</Trans>}
          </Button>
        </Notice>
      ) : null}
      {!endpointPreset || credential ? (
        <Disclosure className="mt-4 text-body text-muted-foreground" summary={t`Advanced`}>
          <Field className="mt-4">
            <FieldLabel htmlFor="model-protocol" className="font-normal text-muted-foreground">
              <Trans>Protocol</Trans>
            </FieldLabel>
            <OptionSelect<ModelSettingsState["apiProtocol"]>
              id="model-protocol"
              size="lg"
              className="text-foreground"
              value={apiProtocol}
              disabled={busy}
              onValueChange={(value) => {
                selectionRevisionRef.current += 1;
                updateApiProtocol(value);
                setError(null);
              }}
              aria-label={t`Protocol`}
              options={[
                { value: "chat-completions", label: t`Chat Completions` },
                { value: "responses", label: t`Responses` },
                { value: "anthropic-messages", label: t`Anthropic Messages` },
              ]}
            />
          </Field>

          <ModelHeadersEditor
            rows={headerRows}
            savedNames={savedHeaderEndpointMatches ? credential?.headerNames : []}
            disabled={busy}
            onChange={(rows) => {
              setHeaderRows(rows);
              resetOpenAiCompatibleProbe();
            }}
          />
        </Disclosure>
      ) : null}
    </div>
  );
}

/**
 * Qwen fields: region, workspace and plan build the address together, so a
 * key is never sent to a region, workspace or plan it does not belong to.
 * Until the selection is complete the address stays the unusable template:
 * no probe runs and connecting stays disabled.
 */
export function QwenModelStudioFields({
  baseUrl,
  disabled,
  onChangeBaseUrl,
}: {
  baseUrl: string;
  disabled?: boolean;
  onChangeBaseUrl: (baseUrl: string) => void;
}) {
  const { t } = useLingui();
  const [selection, setSelection] = useState<{
    region: QwenModelStudioRegion | "";
    plan: QwenModelStudioPlan;
    workspaceId: string;
  }>(() => {
    const parsed = parseQwenModelStudioBaseUrl(baseUrl);
    return parsed
      ? { region: parsed.region, plan: parsed.plan, workspaceId: parsed.workspaceId ?? "" }
      : { region: "", plan: "pay-as-you-go", workspaceId: "" };
  });
  const regionLabels: Record<QwenModelStudioRegion, string> = {
    "cn-beijing": t`Beijing`,
    "ap-southeast-1": t`Singapore`,
    "eu-central-1": t`Frankfurt`,
    "ap-northeast-1": t`Tokyo`,
    "cn-hongkong": t`Hong Kong`,
    "us-east-1": t`Virginia`,
  };
  const update = (next: typeof selection) => {
    setSelection(next);
    try {
      onChangeBaseUrl(
        next.region
          ? buildQwenModelStudioBaseUrl({
              region: next.region,
              plan: next.plan,
              ...(next.plan === "pay-as-you-go" ? { workspaceId: next.workspaceId } : {}),
            })
          : QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE,
      );
    } catch {
      onChangeBaseUrl(QWEN_MODEL_STUDIO_BASE_URL_TEMPLATE);
    }
  };
  return (
    <div className="grid gap-4">
      <Field>
        <FieldLabel htmlFor="qwen-region" className="font-normal text-muted-foreground">
          <Trans>Region</Trans>
        </FieldLabel>
        <OptionSelect
          id="qwen-region"
          size="lg"
          className="text-foreground"
          value={selection.region || null}
          placeholder={t`Choose the region of this key`}
          disabled={disabled}
          onValueChange={(value) =>
            update({ ...selection, region: value as QwenModelStudioRegion })
          }
          aria-label={t`Region`}
          options={QWEN_MODEL_STUDIO_REGIONS.map((region) => ({
            value: region,
            label: `${regionLabels[region]} (${region})`,
          }))}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="qwen-plan" className="font-normal text-muted-foreground">
          <Trans>Plan</Trans>
        </FieldLabel>
        <OptionSelect
          id="qwen-plan"
          size="lg"
          className="text-foreground"
          value={selection.plan}
          disabled={disabled}
          onValueChange={(value) => update({ ...selection, plan: value as QwenModelStudioPlan })}
          aria-label={t`Plan`}
          options={QWEN_MODEL_STUDIO_PLANS.map((plan) => ({
            value: plan,
            label: plan === "token-plan" ? t`Token Plan` : t`Pay as you go`,
          }))}
        />
      </Field>
      {selection.plan === "pay-as-you-go" ? (
        <Field>
          <FieldLabel htmlFor="qwen-workspace" className="font-normal text-muted-foreground">
            <Trans>Workspace ID</Trans>
          </FieldLabel>
          <Input
            id="qwen-workspace"
            value={selection.workspaceId}
            onChange={(event) => update({ ...selection, workspaceId: event.target.value })}
            aria-label={t`Workspace ID`}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            size="lg"
            className="text-foreground"
          />
        </Field>
      ) : null}
      <p className="text-muted-foreground">
        <Trans>
          Use the region, workspace and plan this key was created for. They cannot be mixed.
        </Trans>
      </p>
    </div>
  );
}
