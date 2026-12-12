import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ModelGovernanceView,
  ModelLimitScopeKind,
  ModelPoolStrategy,
} from "@rakazo/contracts";
import { canonicalPiProviderId } from "@rakazo/contracts";
import type { ModelGovernanceDraft, ModelLimitFieldKey } from "@rakazo/core";
import {
  applyModelGovernanceDraft,
  emptyModelGovernanceDraft,
  governanceInstantState,
  MODEL_LIMIT_FIELD_DIMENSIONS,
  MODEL_LIMIT_FIELD_ORDER,
  modelConnectionState,
  modelConnectionTestKind,
  modelExecutionPlace,
  modelLimitFieldValues,
  modelPoolOptions,
  modelUsageDisplayRows,
  parseModelLimitFields,
  parseModelPoolKey,
  parseModelPriority,
} from "@rakazo/core";
import {
  modelConnectionStateLabel,
  modelExecutionPlaceLabel,
  modelLimitDimensionLabel,
  modelLimitScopeKindLabel,
  modelUsageSourceLabel,
} from "@rakazo/i18n/model-governance";
import { Button, Disclosure, Field, FieldLabel, Input, OptionSelect } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Notice } from "../../components/Notice";
import {
  SettingsCard,
  SettingsGroup,
  SettingsSwitchRow,
} from "../../components/settings/SettingsRows";
import type { ModelCredential } from "../../lib/models/model-auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";

/** The member's governance state, read once and refreshed by the preferences signal. */
export function useModelGovernance() {
  const queries = useSpaceQueries();
  return useQuery(queries.models.governance.get.queryOptions()).data;
}

const formatNumber = (value: number) => new Intl.NumberFormat().format(value);
const formatInstant = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );

export function PlaceBadge({ place }: { place: ReturnType<typeof modelExecutionPlace> }) {
  return (
    <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 text-body-sm text-muted-foreground">
      {modelExecutionPlaceLabel(place)}
    </span>
  );
}

function LimitFields({
  fields,
  errors,
  disabled,
  onChange,
  idPrefix,
}: {
  fields: Record<ModelLimitFieldKey, string>;
  errors: Partial<Record<ModelLimitFieldKey, string>>;
  disabled?: boolean;
  onChange: (field: ModelLimitFieldKey, value: string) => void;
  idPrefix: string;
}) {
  const { t } = useLingui();
  const primary = MODEL_LIMIT_FIELD_ORDER.slice(0, 4);
  const rest = MODEL_LIMIT_FIELD_ORDER.slice(4);
  const render = (field: ModelLimitFieldKey) => (
    <Field key={field}>
      <FieldLabel htmlFor={`${idPrefix}-${field}`} className="font-normal text-muted-foreground">
        {modelLimitDimensionLabel(MODEL_LIMIT_FIELD_DIMENSIONS[field])}
      </FieldLabel>
      <Input
        id={`${idPrefix}-${field}`}
        inputMode="numeric"
        autoComplete="off"
        disabled={disabled}
        value={fields[field]}
        aria-invalid={Boolean(errors[field])}
        aria-describedby={errors[field] ? `${idPrefix}-${field}-error` : undefined}
        placeholder={t`Not set`}
        onChange={(event) => onChange(field, event.target.value)}
        size="sm"
      />
      {errors[field] ? (
        <p id={`${idPrefix}-${field}-error`} role="alert" className="text-body-sm text-destructive">
          {errors[field]}
        </p>
      ) : null}
    </Field>
  );
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">{primary.map(render)}</div>
      <Disclosure summary={<Trans>More limits</Trans>}>
        <div className="grid grid-cols-2 gap-3 pt-2 max-sm:grid-cols-1">{rest.map(render)}</div>
      </Disclosure>
    </div>
  );
}

export type GovernanceDraft = ModelGovernanceDraft;
export const emptyGovernanceDraft = emptyModelGovernanceDraft;

/** Applies a draft to the connection just saved: name, scope, pool, limits. */
export async function applyGovernanceDraft(
  rpc: ReturnType<typeof useSpaceRpc>,
  input: { credentialId: string; provider: string; draft: GovernanceDraft },
): Promise<void> {
  const send = async (proc: string, body: Record<string, unknown>) => {
    switch (proc) {
      case "models/rename":
        return rpc.models.rename(body as never);
      case "models/governance/createScope":
        return rpc.models.governance.createScope(body as never);
      case "models/governance/updateConnection":
        return rpc.models.governance.updateConnection(body as never);
      case "models/governance/setLimit":
        return rpc.models.governance.setLimit(body as never);
      default:
        throw new Error(`Unknown governance procedure ${proc}`);
    }
  };
  await applyModelGovernanceDraft(send, input);
}

/** Scope, pool and limits chosen while adding a key, applied once it saves. */
export function NewConnectionGovernance({
  provider,
  governance,
  draft,
  onChange,
  disabled,
}: {
  provider: string;
  governance: ModelGovernanceView | undefined;
  draft: GovernanceDraft;
  onChange: (draft: GovernanceDraft) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const scopes = (governance?.scopes ?? []).filter(
    (scope) => canonicalPiProviderId(scope.provider) === canonicalPiProviderId(provider),
  );
  const pools = modelPoolOptions(governance?.connections ?? [], provider);
  const parsed = parseModelLimitFields(draft.fields);
  const set = (patch: Partial<GovernanceDraft>) => onChange({ ...draft, ...patch });
  return (
    <Disclosure className="mt-5" summary={<Trans>Name, shared limits and pool (optional)</Trans>}>
      <div className="space-y-4 pt-2">
        <Field>
          <FieldLabel htmlFor="governance-label" className="font-normal text-muted-foreground">
            <Trans>Connection name</Trans>
          </FieldLabel>
          <Input
            id="governance-label"
            disabled={disabled}
            value={draft.label}
            placeholder={t`For example: Work account`}
            onChange={(event) => set({ label: event.target.value })}
            size="sm"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="governance-scope" className="font-normal text-muted-foreground">
            <Trans>Limit scope</Trans>
          </FieldLabel>
          <OptionSelect
            id="governance-scope"
            aria-label={t`Limit scope`}
            disabled={disabled}
            options={[
              { value: "", label: t`This connection only` },
              ...scopes.map((scope) => ({ value: scope.id, label: scope.label })),
              { value: "new", label: t`New scope…` },
            ]}
            value={draft.scopeId}
            onValueChange={(scopeId) => set({ scopeId })}
            size="sm"
          />
        </Field>
        {draft.scopeId === "new" ? (
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Field>
              <FieldLabel
                htmlFor="governance-scope-label"
                className="font-normal text-muted-foreground"
              >
                <Trans>Scope name</Trans>
              </FieldLabel>
              <Input
                id="governance-scope-label"
                disabled={disabled}
                value={draft.scopeLabel}
                placeholder={t`For example: Main account`}
                onChange={(event) => set({ scopeLabel: event.target.value })}
                size="sm"
              />
            </Field>
            <Field>
              <FieldLabel
                htmlFor="governance-scope-kind"
                className="font-normal text-muted-foreground"
              >
                <Trans>Shared across</Trans>
              </FieldLabel>
              <OptionSelect
                id="governance-scope-kind"
                aria-label={t`Shared across`}
                disabled={disabled}
                options={(
                  [
                    "account",
                    "organization",
                    "project",
                    "team",
                    "workspace",
                    "region",
                    "endpoint",
                    "local_server",
                  ] as ModelLimitScopeKind[]
                ).map((kind) => ({ value: kind, label: modelLimitScopeKindLabel(kind) }))}
                value={draft.scopeKind}
                onValueChange={(scopeKind) => set({ scopeKind: scopeKind as ModelLimitScopeKind })}
                size="sm"
              />
            </Field>
            <Field>
              <FieldLabel
                htmlFor="governance-scope-region"
                className="font-normal text-muted-foreground"
              >
                <Trans>Region (optional)</Trans>
              </FieldLabel>
              <Input
                id="governance-scope-region"
                disabled={disabled}
                value={draft.scopeRegion}
                onChange={(event) => set({ scopeRegion: event.target.value })}
                size="sm"
              />
            </Field>
          </div>
        ) : null}
        <p className="text-body-sm leading-[1.5] text-muted-foreground">
          <Trans>
            Several keys on the same account usually share one provider limit. Grouping them in a
            scope keeps Zeyluna honest about that; it never multiplies the limit.
          </Trans>
        </p>
        <Field>
          <FieldLabel htmlFor="governance-pool" className="font-normal text-muted-foreground">
            <Trans>Pool (optional)</Trans>
          </FieldLabel>
          <Input
            id="governance-pool"
            disabled={disabled}
            value={draft.poolKey}
            placeholder={pools.length ? pools.map((pool) => pool.poolKey).join(", ") : t`Pool name`}
            onChange={(event) => set({ poolKey: event.target.value })}
            size="sm"
          />
        </Field>
        <LimitFields
          idPrefix="governance-new-limit"
          fields={draft.fields}
          errors={Object.fromEntries(
            Object.keys(parsed.errors).map((field) => [field, t`Enter a positive whole number`]),
          )}
          disabled={disabled}
          onChange={(field, value) => set({ fields: { ...draft.fields, [field]: value } })}
        />
        {parsed.empty ? (
          <p className="text-body-sm leading-[1.5] text-muted-foreground">
            <Trans>
              Provider limit not exposed: leave these empty and Zeyluna reacts to the provider's
              responses instead of inventing a limit.
            </Trans>
          </p>
        ) : null}
      </div>
    </Disclosure>
  );
}

/**
 * One connection's governance card: state, place, quotas with their source,
 * scope, pool, editable limits and the actions that act on the key.
 */
export function GovernanceSection({
  credential,
  providerName,
  models,
  catalogProbe,
  typedKey,
  disabled,
}: {
  credential: ModelCredential;
  providerName: string;
  models: Array<{ id: string; label: string }>;
  catalogProbe?: boolean;
  /** A replacement key typed in the form above, for a free catalog test. */
  typedKey?: string;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const queries = useSpaceQueries();
  const governance = useModelGovernance();
  const entry = governance?.connections?.find((item) => item.credentialId === credential.id);
  const scope = governance?.scopes?.find((item) => item.id === entry?.limitScopeId);
  const place = modelExecutionPlace({
    provider: credential.provider,
    baseUrl: credential.baseUrl,
    authKind: credential.authKind,
  });
  const state = modelConnectionState(entry);
  const usageRows = governance
    ? modelUsageDisplayRows({
        usage: governance.usage ?? [],
        limits: governance.limits ?? [],
        credentialId: credential.id,
        scopeId: entry?.limitScopeId,
      })
    : [];
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirmModelCall, setConfirmModelCall] = useState(false);
  const stale = [queries.models.governance.get.key()];
  const save = useSave({
    failed: t`Could not save connection settings`,
    save: async (action: (client: typeof rpc) => Promise<unknown>, client) => action(client),
    stale,
    onSaved: () => setFailure(null),
    onFailed: (error) => setFailure(errorText(error, t`Could not save connection settings`)),
  });
  const busy = disabled || save.pending;

  // Limit editor: target (this connection or its scope) and model.
  const [limitTarget, setLimitTarget] = useState<"connection" | "scope">("connection");
  const [limitModel, setLimitModel] = useState("");
  const storedRule = governance?.limits?.find(
    (rule) =>
      (limitTarget === "scope"
        ? rule.scopeId === entry?.limitScopeId
        : rule.credentialId === credential.id) && (rule.modelId ?? "") === limitModel,
  );
  const [fields, setFields] = useState(() => modelLimitFieldValues(null));
  const [fieldsKey, setFieldsKey] = useState("");
  const currentFieldsKey = `${credential.id}:${limitTarget}:${limitModel}:${storedRule?.id ?? ""}:${storedRule ? JSON.stringify(storedRule.limits) : ""}`;
  useEffect(() => {
    if (fieldsKey === currentFieldsKey) return;
    setFieldsKey(currentFieldsKey);
    setFields(modelLimitFieldValues(storedRule?.limits));
  }, [currentFieldsKey, fieldsKey, storedRule]);
  const parsed = parseModelLimitFields(fields);

  const [newScopeLabel, setNewScopeLabel] = useState("");
  const [newScopeKind, setNewScopeKind] = useState<ModelLimitScopeKind>("account");
  const [poolDraft, setPoolDraft] = useState<string | null>(null);
  const [priorityDraft, setPriorityDraft] = useState<string | null>(null);
  const scopes = (governance?.scopes ?? []).filter(
    (item) => canonicalPiProviderId(item.provider) === canonicalPiProviderId(credential.provider),
  );
  const pools = modelPoolOptions(governance?.connections ?? [], credential.provider);
  const testKind = modelConnectionTestKind({
    provider: credential.provider,
    catalogProbe,
    authKind: credential.authKind,
    hasTypedKey: Boolean(typedKey?.trim()),
  });

  async function runTest() {
    setNotice(null);
    setFailure(null);
    try {
      if (testKind === "compatible_probe") {
        const result = await rpc.models.probeOpenAiCompatible({
          baseUrl: credential.baseUrl ?? "",
          credentialId: credential.id,
        });
        setNotice(t`Connection works. ${result.models.length} models listed, no generation used.`);
      } else if (testKind === "catalog_probe") {
        const result = await rpc.models.probeCatalog({
          provider: credential.provider,
          apiKey: typedKey?.trim() ?? "",
        });
        setNotice(t`Key works. ${result.models.length} models listed, no generation used.`);
      } else if (testKind === "cli_probe") {
        const result = await rpc.models.probeCli({ provider: credential.provider });
        setNotice(t`Local sign-in works. ${result.models.length} models listed.`);
      }
      if (entry && entry.healthStatus !== "healthy")
        save.run((client) =>
          client.models.governance.resetHealth({ credentialId: credential.id, reason: "tested" }),
        );
    } catch (error) {
      setFailure(errorText(error, t`The test failed`));
    }
  }

  if (!governance) return null;
  const cooldown = governanceInstantState(entry?.cooldownUntil);
  const quotaReset = governanceInstantState(entry?.quotaResetAt);
  return (
    <section className="mt-8" data-testid="model-governance">
      <SettingsGroup title={<Trans>Limits and quotas</Trans>}>
        <div className="px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body text-foreground">{modelConnectionStateLabel(state)}</span>
            <PlaceBadge place={place} />
            {scope ? (
              <span className="text-body-sm text-muted-foreground">
                <Trans>Scope: {scope.label}</Trans>
              </span>
            ) : null}
            {entry?.poolKey ? (
              <span className="text-body-sm text-muted-foreground">
                <Trans>Pool: {entry.poolKey}</Trans>
              </span>
            ) : null}
          </div>
          <dl className="mt-2 space-y-1 text-body-sm text-muted-foreground">
            {entry?.lastSuccessAt ? (
              <div>
                <Trans>Last success {formatInstant(entry.lastSuccessAt)}</Trans>
              </div>
            ) : null}
            {entry?.lastErrorCode ? (
              <div>
                <Trans>
                  Last error: {entry.lastErrorCode}
                  {entry.lastErrorAt ? ` · ${formatInstant(entry.lastErrorAt)}` : ""}
                </Trans>
              </div>
            ) : null}
            {cooldown.kind === "future" && entry?.cooldownUntil ? (
              <div>
                <Trans>Cooling down until {formatInstant(entry.cooldownUntil)}</Trans>
              </div>
            ) : null}
            {quotaReset.kind === "future" && entry?.quotaResetAt ? (
              <div>
                <Trans>Quota resets {formatInstant(entry.quotaResetAt)}</Trans>
              </div>
            ) : null}
          </dl>
          {usageRows.length ? (
            <ul className="mt-3 space-y-3">
              {usageRows.map((row) => (
                <li key={row.dimension}>
                  <div className="flex flex-wrap items-baseline gap-x-2 text-body-sm">
                    <span className="text-foreground">
                      {modelLimitDimensionLabel(row.dimension)}
                    </span>
                    <span className="text-muted-foreground">
                      {row.used !== null && row.limit !== null
                        ? `${formatNumber(row.used)} / ${formatNumber(row.limit)}`
                        : row.used !== null
                          ? formatNumber(row.used)
                          : row.limit !== null
                            ? t`Limit ${formatNumber(row.limit)}`
                            : ""}
                      {row.remaining !== null ? ` · ${t`${formatNumber(row.remaining)} left`}` : ""}
                    </span>
                  </div>
                  {row.limit !== null && row.used !== null ? (
                    <div
                      role="progressbar"
                      aria-label={modelLimitDimensionLabel(row.dimension)}
                      aria-valuemin={0}
                      aria-valuemax={row.limit}
                      aria-valuenow={Math.min(row.used, row.limit)}
                      className="mt-1 h-1.5 overflow-hidden rounded-full bg-accent"
                    >
                      <div
                        className="h-full rounded-full bg-foreground/60"
                        style={{ width: `${Math.min(100, (row.ratio ?? 0) * 100)}%` }}
                      />
                    </div>
                  ) : null}
                  <p className="mt-0.5 text-body-sm text-muted-foreground">
                    {modelUsageSourceLabel(row.source)}
                    {row.observedAt ? ` · ${formatInstant(row.observedAt)}` : ""}
                    {row.resetAt ? ` · ${t`Resets ${formatInstant(row.resetAt)}`}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-body-sm leading-[1.5] text-muted-foreground">
              <Trans>
                No usage or limit known yet. Provider limit not exposed: Zeyluna reacts to{" "}
                {providerName}'s responses instead of inventing one.
              </Trans>
            </p>
          )}
          {notice ? (
            <Notice tone="success" className="mt-3">
              {notice}
            </Notice>
          ) : null}
          {failure ? (
            <Notice tone="error" className="mt-3">
              {failure}
            </Notice>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {credential.authKind === "oauth" ? null : testKind === "model_call_confirmation" ? (
              confirmModelCall ? (
                <>
                  <span className="text-body-sm text-muted-foreground">
                    <Trans>
                      {providerName} offers no free key check. Testing would need a model call,
                      which can cost money, so Zeyluna does not run one from here. Saving a
                      replacement key verifies it instead.
                    </Trans>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setConfirmModelCall(false)}
                  >
                    <Trans>Got it</Trans>
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => setConfirmModelCall(true)}
                >
                  <Trans>Test connection</Trans>
                </Button>
              )
            ) : testKind === "needs_typed_key" ? (
              <span className="text-body-sm text-muted-foreground">
                <Trans>Paste a key above to test it without any generation.</Trans>
              </span>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void runTest()}
              >
                <Trans>Test connection</Trans>
              </Button>
            )}
            {entry && entry.healthStatus !== "healthy" && entry.healthStatus !== "unknown" ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  save.run((client) =>
                    client.models.governance.resetHealth({
                      credentialId: credential.id,
                      reason: "manual",
                    }),
                  )
                }
              >
                <Trans>Reset health</Trans>
              </Button>
            ) : null}
          </div>
        </div>
        <SettingsSwitchRow
          label={<Trans>Connection enabled</Trans>}
          description={<Trans>A disabled connection is never used, pool or not.</Trans>}
          checked={entry?.enabled ?? true}
          disabled={busy || !entry}
          onCheckedChange={(enabled) =>
            save.run((client) =>
              client.models.governance.updateConnection({ credentialId: credential.id, enabled }),
            )
          }
        />
      </SettingsGroup>

      <Disclosure className="mt-4" summary={<Trans>Edit scope, pool and limits</Trans>}>
        <SettingsCard className="mt-2 space-y-5">
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Field>
              <FieldLabel
                htmlFor="governance-edit-scope"
                className="font-normal text-muted-foreground"
              >
                <Trans>Limit scope</Trans>
              </FieldLabel>
              <OptionSelect
                id="governance-edit-scope"
                aria-label={t`Limit scope`}
                disabled={busy}
                options={[
                  { value: "", label: t`This connection only` },
                  ...scopes.map((item) => ({ value: item.id, label: item.label })),
                ]}
                value={entry?.limitScopeId ?? ""}
                onValueChange={(value) =>
                  save.run((client) =>
                    client.models.governance.updateConnection({
                      credentialId: credential.id,
                      limitScopeId: value || null,
                    }),
                  )
                }
                size="sm"
              />
            </Field>
            <Field>
              <FieldLabel
                htmlFor="governance-edit-pool"
                className="font-normal text-muted-foreground"
              >
                <Trans>Pool</Trans>
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="governance-edit-pool"
                  disabled={busy}
                  value={poolDraft ?? entry?.poolKey ?? ""}
                  placeholder={
                    pools.length ? pools.map((pool) => pool.poolKey).join(", ") : t`No pool`
                  }
                  onChange={(event) => setPoolDraft(event.target.value)}
                  size="sm"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={
                    busy || poolDraft === null || parseModelPoolKey(poolDraft) === undefined
                  }
                  onClick={() => {
                    const poolKey = parseModelPoolKey(poolDraft ?? "");
                    if (poolKey === undefined) return;
                    setPoolDraft(null);
                    save.run((client) =>
                      client.models.governance.updateConnection({
                        credentialId: credential.id,
                        poolKey,
                      }),
                    );
                  }}
                >
                  <Trans>Save pool</Trans>
                </Button>
              </div>
            </Field>
            <Field>
              <FieldLabel
                htmlFor="governance-priority"
                className="font-normal text-muted-foreground"
              >
                <Trans>Priority in pool</Trans>
              </FieldLabel>
              <div className="flex gap-2">
                <Input
                  id="governance-priority"
                  inputMode="numeric"
                  disabled={busy}
                  value={priorityDraft ?? String(entry?.priority ?? 0)}
                  aria-invalid={
                    priorityDraft !== null && parseModelPriority(priorityDraft) === undefined
                  }
                  onChange={(event) => setPriorityDraft(event.target.value)}
                  size="sm"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={
                    busy ||
                    priorityDraft === null ||
                    parseModelPriority(priorityDraft) === undefined
                  }
                  onClick={() => {
                    const priority = parseModelPriority(priorityDraft ?? "");
                    if (priority === undefined) return;
                    setPriorityDraft(null);
                    save.run((client) =>
                      client.models.governance.updateConnection({
                        credentialId: credential.id,
                        priority,
                      }),
                    );
                  }}
                >
                  <Trans>Save priority</Trans>
                </Button>
              </div>
            </Field>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <Field className="min-w-48 flex-1">
              <FieldLabel
                htmlFor="governance-new-scope"
                className="font-normal text-muted-foreground"
              >
                <Trans>New scope name</Trans>
              </FieldLabel>
              <Input
                id="governance-new-scope"
                disabled={busy}
                value={newScopeLabel}
                placeholder={t`For example: Main account`}
                onChange={(event) => setNewScopeLabel(event.target.value)}
                size="sm"
              />
            </Field>
            <OptionSelect
              aria-label={t`Shared across`}
              disabled={busy}
              options={(
                [
                  "account",
                  "organization",
                  "project",
                  "team",
                  "workspace",
                  "region",
                  "endpoint",
                  "local_server",
                ] as ModelLimitScopeKind[]
              ).map((kind) => ({ value: kind, label: modelLimitScopeKindLabel(kind) }))}
              value={newScopeKind}
              onValueChange={(kind) => setNewScopeKind(kind as ModelLimitScopeKind)}
              size="sm"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || !newScopeLabel.trim()}
              onClick={() =>
                save.run(async (client) => {
                  const created = await client.models.governance.createScope({
                    provider: credential.provider,
                    label: newScopeLabel.trim(),
                    kind: newScopeKind,
                  });
                  await client.models.governance.updateConnection({
                    credentialId: credential.id,
                    limitScopeId: created.id,
                  });
                  setNewScopeLabel("");
                })
              }
            >
              <Trans>Create scope</Trans>
            </Button>
          </div>
          <p className="text-body-sm leading-[1.5] text-muted-foreground">
            <Trans>
              Several keys on the same account usually share one provider limit. A scope keeps that
              shared limit in one place; adding keys never multiplies it.
            </Trans>
          </p>
          <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
            <Field>
              <FieldLabel
                htmlFor="governance-limit-target"
                className="font-normal text-muted-foreground"
              >
                <Trans>Limits apply to</Trans>
              </FieldLabel>
              <OptionSelect
                id="governance-limit-target"
                aria-label={t`Limits apply to`}
                disabled={busy || !entry?.limitScopeId}
                options={[
                  { value: "connection", label: t`This connection` },
                  ...(entry?.limitScopeId
                    ? [{ value: "scope", label: scope ? t`Scope: ${scope.label}` : t`Scope` }]
                    : []),
                ]}
                value={limitTarget}
                onValueChange={(value) => setLimitTarget(value as "connection" | "scope")}
                size="sm"
              />
            </Field>
            <Field>
              <FieldLabel
                htmlFor="governance-limit-model"
                className="font-normal text-muted-foreground"
              >
                <Trans>Model</Trans>
              </FieldLabel>
              <OptionSelect
                id="governance-limit-model"
                aria-label={t`Model`}
                disabled={busy}
                options={[
                  { value: "", label: t`All models` },
                  ...models.map((model) => ({ value: model.id, label: model.label })),
                ]}
                value={limitModel}
                onValueChange={setLimitModel}
                size="sm"
              />
            </Field>
          </div>
          <LimitFields
            idPrefix="governance-limit"
            fields={fields}
            errors={Object.fromEntries(
              Object.keys(parsed.errors).map((field) => [field, t`Enter a positive whole number`]),
            )}
            disabled={busy}
            onChange={(field, value) => setFields({ ...fields, [field]: value })}
          />
          {parsed.empty ? (
            <p className="text-body-sm leading-[1.5] text-muted-foreground">
              <Trans>
                Empty means not governed locally. Provider limit not exposed: Zeyluna reacts to the
                provider's responses instead of inventing a limit.
              </Trans>
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || Boolean(Object.keys(parsed.errors).length)}
              onClick={() =>
                save.run((client) =>
                  client.models.governance.setLimit({
                    ...(limitTarget === "scope" && entry?.limitScopeId
                      ? { scopeId: entry.limitScopeId }
                      : { credentialId: credential.id }),
                    modelId: limitModel || null,
                    limits: parsed.limits,
                  }),
                )
              }
            >
              <Trans>Save limits</Trans>
            </Button>
            {storedRule ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  save.run((client) =>
                    client.models.governance.removeLimit({
                      ...(limitTarget === "scope" && entry?.limitScopeId
                        ? { scopeId: entry.limitScopeId }
                        : { credentialId: credential.id }),
                      modelId: limitModel || null,
                    }),
                  )
                }
              >
                <Trans>Remove limits</Trans>
              </Button>
            ) : null}
          </div>
        </SettingsCard>
      </Disclosure>
    </section>
  );
}

export type { ModelPoolStrategy };
