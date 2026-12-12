import { useLingui } from "@lingui/react/macro";
import type {
  ModelCredential,
  ModelGovernanceView,
  ModelLimitScopeKind,
  RpcInput,
  RpcOutput,
  RpcPath,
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
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Alert, Text, TextInput, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";
import { DisclosureRow, LimitField } from "./model-connection-fields";
import { createModelsStyles } from "./model-connection-styles";

export type GovernanceSend = <P extends RpcPath>(
  proc: P,
  input: RpcInput<P>,
) => Promise<RpcOutput<P>>;

/** The member's governance state, read once and refreshed by the preferences signal. */
export function useModelGovernance(spaceId?: string) {
  return useQuery(
    { ...rpcQuery("models/governance/get", undefined, spaceId), enabled: false },
    queryClient,
  ).data;
}

const formatNumber = (value: number) => new Intl.NumberFormat().format(value);
const formatInstant = (iso: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );

function LimitFields({
  fields,
  errors,
  busy,
  onChange,
}: {
  fields: Record<ModelLimitFieldKey, string>;
  errors: Partial<Record<ModelLimitFieldKey, string>>;
  busy: boolean;
  onChange: (field: ModelLimitFieldKey, value: string) => void;
}) {
  const { t } = useLingui();
  const [more, setMore] = useState(false);
  const render = (field: ModelLimitFieldKey) => (
    <View key={field}>
      <LimitField
        label={modelLimitDimensionLabel(MODEL_LIMIT_FIELD_DIMENSIONS[field])}
        value={fields[field]}
        onChangeText={(value) => onChange(field, value)}
        maxLength={10}
        busy={busy}
        placeholder={t`Not set`}
      />
      {errors[field] ? (
        <Text accessibilityRole="alert" style={{ color: mobileTokens().destructive, fontSize: 14 }}>
          {errors[field]}
        </Text>
      ) : null}
    </View>
  );
  return (
    <View style={{ gap: 12 }}>
      {MODEL_LIMIT_FIELD_ORDER.slice(0, 4).map(render)}
      <DisclosureRow
        label={t`More limits`}
        expanded={more}
        onPress={() => setMore((value) => !value)}
      />
      {more ? MODEL_LIMIT_FIELD_ORDER.slice(4).map(render) : null}
    </View>
  );
}

export type GovernanceDraft = ModelGovernanceDraft;
export const emptyGovernanceDraft = emptyModelGovernanceDraft;

/** Applies a draft to the connection just saved: name, scope, pool, limits. */
export async function applyGovernanceDraft(
  send: GovernanceSend,
  input: { credentialId: string; provider: string; draft: GovernanceDraft },
): Promise<void> {
  await applyModelGovernanceDraft((proc, body) => send(proc as never, body as never), input);
}

const SCOPE_KINDS: ModelLimitScopeKind[] = [
  "account",
  "organization",
  "project",
  "team",
  "workspace",
  "region",
  "endpoint",
  "local_server",
];

/** Scope, pool and limits chosen while adding a key, applied once it saves. */
export function NewConnectionGovernance({
  provider,
  governance,
  draft,
  onChange,
  busy,
}: {
  provider: string;
  governance: ModelGovernanceView | undefined;
  draft: GovernanceDraft;
  onChange: (draft: GovernanceDraft) => void;
  busy: boolean;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createModelsStyles);
  const [open, setOpen] = useState(false);
  const scopes = (governance?.scopes ?? []).filter(
    (scope) => canonicalPiProviderId(scope.provider) === canonicalPiProviderId(provider),
  );
  const pools = modelPoolOptions(governance?.connections ?? [], provider);
  const parsed = parseModelLimitFields(draft.fields);
  const set = (patch: Partial<GovernanceDraft>) => onChange({ ...draft, ...patch });
  return (
    <View style={{ gap: 12 }}>
      <DisclosureRow
        label={t`Name, shared limits and pool (optional)`}
        expanded={open}
        onPress={() => setOpen((value) => !value)}
      />
      {open ? (
        <View style={{ gap: 12 }}>
          <Text style={styles.sectionTitle}>{t`Connection name`}</Text>
          <TextInput
            accessibilityLabel={t`Connection name`}
            editable={!busy}
            onChangeText={(label) => set({ label })}
            placeholder={t`For example: Work account`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={draft.label}
          />
          <MenuPicker
            label={t`Limit scope`}
            choices={[
              { key: "", label: t`This connection only` },
              ...scopes.map((scope) => ({ key: scope.id, label: scope.label })),
              { key: "new", label: t`New scope…` },
            ]}
            value={draft.scopeId}
            onChange={(scopeId) => set({ scopeId })}
            disabled={busy}
            plain
          />
          {draft.scopeId === "new" ? (
            <>
              <Text style={styles.sectionTitle}>{t`Scope name`}</Text>
              <TextInput
                accessibilityLabel={t`Scope name`}
                editable={!busy}
                onChangeText={(scopeLabel) => set({ scopeLabel })}
                placeholder={t`For example: Main account`}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.keyInput}
                value={draft.scopeLabel}
              />
              <MenuPicker
                label={t`Shared across`}
                choices={SCOPE_KINDS.map((kind) => ({
                  key: kind,
                  label: modelLimitScopeKindLabel(kind),
                }))}
                value={draft.scopeKind}
                onChange={(scopeKind) => set({ scopeKind: scopeKind as ModelLimitScopeKind })}
                disabled={busy}
                plain
              />
              <Text style={styles.sectionTitle}>{t`Region (optional)`}</Text>
              <TextInput
                accessibilityLabel={t`Region (optional)`}
                autoCapitalize="none"
                editable={!busy}
                onChangeText={(scopeRegion) => set({ scopeRegion })}
                placeholderTextColor={native.tertiaryLabel}
                style={styles.keyInput}
                value={draft.scopeRegion}
              />
            </>
          ) : null}
          <Text style={styles.secondary}>
            {t`Several keys on the same account usually share one provider limit. Grouping them in a scope keeps Zeyluna honest about that; it never multiplies the limit.`}
          </Text>
          <Text style={styles.sectionTitle}>{t`Pool (optional)`}</Text>
          <TextInput
            accessibilityLabel={t`Pool (optional)`}
            autoCapitalize="none"
            editable={!busy}
            onChangeText={(poolKey) => set({ poolKey })}
            placeholder={pools.length ? pools.map((pool) => pool.poolKey).join(", ") : t`Pool name`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={draft.poolKey}
          />
          <LimitFields
            fields={draft.fields}
            errors={Object.fromEntries(
              Object.keys(parsed.errors).map((field) => [field, t`Enter a positive whole number`]),
            )}
            busy={busy}
            onChange={(field, value) => set({ fields: { ...draft.fields, [field]: value } })}
          />
          {parsed.empty ? (
            <Text style={styles.secondary}>
              {t`Provider limit not exposed: leave these empty and Zeyluna reacts to the provider's responses instead of inventing a limit.`}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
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
  governance,
  send,
  catalogProbe,
  typedKey,
  busy: parentBusy,
  onChanged,
}: {
  credential: ModelCredential;
  providerName: string;
  models: Array<{ id: string; label: string }>;
  governance: ModelGovernanceView | undefined;
  send: GovernanceSend;
  catalogProbe?: boolean;
  typedKey?: string;
  busy?: boolean;
  onChanged?: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createModelsStyles);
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
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const busy = Boolean(parentBusy) || pending;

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

  async function run(action: () => Promise<unknown>, failureText: string) {
    setPending(true);
    setFailure(null);
    try {
      await action();
      onChanged?.();
    } catch (error) {
      setFailure(errorText(error, failureText));
    } finally {
      setPending(false);
    }
  }

  async function runTest() {
    setNotice(null);
    if (testKind === "model_call_confirmation") {
      Alert.alert(
        t`Test connection`,
        t`${providerName} offers no free key check. Testing would need a model call, which can cost money, so Zeyluna does not run one from here. Saving a replacement key verifies it instead.`,
      );
      return;
    }
    await run(async () => {
      if (testKind === "compatible_probe") {
        const result = await send("models/probeOpenAiCompatible", {
          baseUrl: credential.baseUrl ?? "",
          credentialId: credential.id,
        });
        setNotice(t`Connection works. ${result.models.length} models listed, no generation used.`);
      } else if (testKind === "catalog_probe") {
        const result = await send("models/probeCatalog", {
          provider: credential.provider,
          apiKey: typedKey?.trim() ?? "",
        });
        setNotice(t`Key works. ${result.models.length} models listed, no generation used.`);
      } else if (testKind === "cli_probe") {
        const result = await send("models/probeCli", { provider: credential.provider });
        setNotice(t`Local sign-in works. ${result.models.length} models listed.`);
      }
      if (entry && entry.healthStatus !== "healthy")
        await send("models/governance/resetHealth", {
          credentialId: credential.id,
          reason: "tested",
        });
    }, t`The test failed`);
  }

  if (!governance) return null;
  const cooldown = governanceInstantState(entry?.cooldownUntil);
  const quotaReset = governanceInstantState(entry?.quotaResetAt);
  const detailLines = [
    modelExecutionPlaceLabel(place),
    scope ? t`Scope: ${scope.label}` : null,
    entry?.poolKey ? t`Pool: ${entry.poolKey}` : null,
    entry?.lastSuccessAt ? t`Last success ${formatInstant(entry.lastSuccessAt)}` : null,
    entry?.lastErrorCode
      ? t`Last error: ${entry.lastErrorCode}${entry.lastErrorAt ? ` · ${formatInstant(entry.lastErrorAt)}` : ""}`
      : null,
    cooldown.kind === "future" && entry?.cooldownUntil
      ? t`Cooling down until ${formatInstant(entry.cooldownUntil)}`
      : null,
    quotaReset.kind === "future" && entry?.quotaResetAt
      ? t`Quota resets ${formatInstant(entry.quotaResetAt)}`
      : null,
  ].filter(Boolean);
  return (
    <View style={{ gap: 12 }}>
      <SettingsGroup label={t`Limits and quotas`}>
        <SettingsRow title={modelConnectionStateLabel(state)} detail={detailLines.join("\n")} />
        {usageRows.map((row) => (
          <SettingsRow
            key={row.dimension}
            title={modelLimitDimensionLabel(row.dimension)}
            detail={[
              row.used !== null && row.limit !== null
                ? `${formatNumber(row.used)} / ${formatNumber(row.limit)}`
                : row.used !== null
                  ? formatNumber(row.used)
                  : row.limit !== null
                    ? t`Limit ${formatNumber(row.limit)}`
                    : "",
              row.remaining !== null ? t`${formatNumber(row.remaining)} left` : null,
              modelUsageSourceLabel(row.source),
              row.observedAt ? formatInstant(row.observedAt) : null,
              row.resetAt ? t`Resets ${formatInstant(row.resetAt)}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
        <SettingsSwitch
          label={t`Connection enabled`}
          value={entry?.enabled ?? true}
          disabled={busy || !entry}
          onChange={(enabled) =>
            void run(
              () =>
                send("models/governance/updateConnection", {
                  credentialId: credential.id,
                  enabled,
                }),
              t`Could not save connection settings`,
            )
          }
        />
      </SettingsGroup>
      {usageRows.length ? null : (
        <Text style={styles.secondary}>
          {t`No usage or limit known yet. Provider limit not exposed: Zeyluna reacts to ${providerName}'s responses instead of inventing one.`}
        </Text>
      )}
      {notice ? (
        <Text accessibilityRole="alert" style={styles.secondary}>
          {notice}
        </Text>
      ) : null}
      {failure ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {failure}
        </Text>
      ) : null}
      {credential.authKind === "oauth" ? null : testKind === "needs_typed_key" ? (
        <Text
          style={styles.secondary}
        >{t`Paste a key above to test it without any generation.`}</Text>
      ) : (
        <NativeActionButton
          disabled={busy}
          label={t`Test connection`}
          onPress={() => void runTest()}
          prominence="secondary"
        />
      )}
      {entry && entry.healthStatus !== "healthy" && entry.healthStatus !== "unknown" ? (
        <NativeActionButton
          disabled={busy}
          label={t`Reset health`}
          onPress={() =>
            void run(
              () =>
                send("models/governance/resetHealth", {
                  credentialId: credential.id,
                  reason: "manual",
                }),
              t`Could not save connection settings`,
            )
          }
          prominence="secondary"
        />
      ) : null}
      <DisclosureRow
        label={t`Edit scope, pool and limits`}
        expanded={editOpen}
        onPress={() => setEditOpen((value) => !value)}
      />
      {editOpen ? (
        <View style={{ gap: 12 }}>
          <MenuPicker
            label={t`Limit scope`}
            choices={[
              { key: "", label: t`This connection only` },
              ...scopes.map((item) => ({ key: item.id, label: item.label })),
            ]}
            value={entry?.limitScopeId ?? ""}
            onChange={(value) =>
              void run(
                () =>
                  send("models/governance/updateConnection", {
                    credentialId: credential.id,
                    limitScopeId: value || null,
                  }),
                t`Could not save connection settings`,
              )
            }
            disabled={busy}
            plain
          />
          <Text style={styles.sectionTitle}>{t`Pool`}</Text>
          <TextInput
            accessibilityLabel={t`Pool`}
            autoCapitalize="none"
            editable={!busy}
            onChangeText={setPoolDraft}
            placeholder={pools.length ? pools.map((pool) => pool.poolKey).join(", ") : t`No pool`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={poolDraft ?? entry?.poolKey ?? ""}
          />
          <NativeActionButton
            disabled={busy || poolDraft === null || parseModelPoolKey(poolDraft) === undefined}
            label={t`Save pool`}
            onPress={() => {
              const poolKey = parseModelPoolKey(poolDraft ?? "");
              if (poolKey === undefined) return;
              setPoolDraft(null);
              void run(
                () =>
                  send("models/governance/updateConnection", {
                    credentialId: credential.id,
                    poolKey,
                  }),
                t`Could not save connection settings`,
              );
            }}
            prominence="secondary"
          />
          <Text style={styles.sectionTitle}>{t`Priority in pool`}</Text>
          <TextInput
            accessibilityLabel={t`Priority in pool`}
            editable={!busy}
            keyboardType="numbers-and-punctuation"
            onChangeText={setPriorityDraft}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={priorityDraft ?? String(entry?.priority ?? 0)}
          />
          <NativeActionButton
            disabled={
              busy || priorityDraft === null || parseModelPriority(priorityDraft) === undefined
            }
            label={t`Save priority`}
            onPress={() => {
              const priority = parseModelPriority(priorityDraft ?? "");
              if (priority === undefined) return;
              setPriorityDraft(null);
              void run(
                () =>
                  send("models/governance/updateConnection", {
                    credentialId: credential.id,
                    priority,
                  }),
                t`Could not save connection settings`,
              );
            }}
            prominence="secondary"
          />
          <Text style={styles.sectionTitle}>{t`New scope name`}</Text>
          <TextInput
            accessibilityLabel={t`New scope name`}
            editable={!busy}
            onChangeText={setNewScopeLabel}
            placeholder={t`For example: Main account`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.keyInput}
            value={newScopeLabel}
          />
          <MenuPicker
            label={t`Shared across`}
            choices={SCOPE_KINDS.map((kind) => ({
              key: kind,
              label: modelLimitScopeKindLabel(kind),
            }))}
            value={newScopeKind}
            onChange={(kind) => setNewScopeKind(kind as ModelLimitScopeKind)}
            disabled={busy}
            plain
          />
          <NativeActionButton
            disabled={busy || !newScopeLabel.trim()}
            label={t`Create scope`}
            onPress={() =>
              void run(async () => {
                const created = await send("models/governance/createScope", {
                  provider: credential.provider,
                  label: newScopeLabel.trim(),
                  kind: newScopeKind,
                });
                await send("models/governance/updateConnection", {
                  credentialId: credential.id,
                  limitScopeId: created.id,
                });
                setNewScopeLabel("");
              }, t`Could not save connection settings`)
            }
            prominence="secondary"
          />
          <Text style={styles.secondary}>
            {t`Several keys on the same account usually share one provider limit. A scope keeps that shared limit in one place; adding keys never multiplies it.`}
          </Text>
          <MenuPicker
            label={t`Limits apply to`}
            choices={[
              { key: "connection", label: t`This connection` },
              ...(entry?.limitScopeId
                ? [{ key: "scope", label: scope ? t`Scope: ${scope.label}` : t`Scope` }]
                : []),
            ]}
            value={limitTarget}
            onChange={(value) => setLimitTarget(value as "connection" | "scope")}
            disabled={busy}
            plain
          />
          <MenuPicker
            label={t`Model`}
            choices={[
              { key: "", label: t`All models` },
              ...models.map((model) => ({ key: model.id, label: model.label })),
            ]}
            value={limitModel}
            onChange={setLimitModel}
            disabled={busy}
            plain
          />
          <LimitFields
            fields={fields}
            errors={Object.fromEntries(
              Object.keys(parsed.errors).map((field) => [field, t`Enter a positive whole number`]),
            )}
            busy={busy}
            onChange={(field, value) => setFields({ ...fields, [field]: value })}
          />
          {parsed.empty ? (
            <Text style={styles.secondary}>
              {t`Empty means not governed locally. Provider limit not exposed: Zeyluna reacts to the provider's responses instead of inventing a limit.`}
            </Text>
          ) : null}
          <NativeActionButton
            disabled={busy || Boolean(Object.keys(parsed.errors).length)}
            label={t`Save limits`}
            onPress={() =>
              void run(
                () =>
                  send("models/governance/setLimit", {
                    ...(limitTarget === "scope" && entry?.limitScopeId
                      ? { scopeId: entry.limitScopeId }
                      : { credentialId: credential.id }),
                    modelId: limitModel || null,
                    limits: parsed.limits,
                  }),
                t`Could not save connection settings`,
              )
            }
            prominence="secondary"
          />
          {storedRule ? (
            <NativeActionButton
              disabled={busy}
              label={t`Remove limits`}
              onPress={() =>
                void run(
                  () =>
                    send("models/governance/removeLimit", {
                      ...(limitTarget === "scope" && entry?.limitScopeId
                        ? { scopeId: entry.limitScopeId }
                        : { credentialId: credential.id }),
                      modelId: limitModel || null,
                    }),
                  t`Could not save connection settings`,
                )
              }
              prominence="secondary"
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
