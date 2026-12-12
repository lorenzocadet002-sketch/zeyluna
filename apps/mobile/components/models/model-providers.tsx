import type { MenuAction } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry, ModelCredential, ModelGovernanceView } from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  MAX_MODEL_CONNECTION_LABEL,
  modelConnectionNames,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts";
import {
  constrainingUsageRow,
  groupModelProviders,
  modelConnectionState,
  modelExecutionPlace,
  modelProviderState,
  modelUsageDisplayRows,
} from "@rakazo/core";
import {
  modelConnectionStateLabel,
  modelExecutionPlaceLabel,
  modelLimitDimensionLabel,
} from "@rakazo/i18n/model-governance";
import { localizeModelEntry, modelProviderGroupLabel } from "@rakazo/i18n/model-provider";
import { useState } from "react";
import { Alert, Platform, View } from "react-native";
import { useConfirmModelDisconnect } from "../../lib/models/model-disconnect";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { DisclosureRow } from "./model-connection-fields";
import type { ConnectableProvider } from "./model-role-settings";
import { RowMenu } from "./model-role-settings";

/**
 * Providers in their curated groups — main, other, on this computer, then the
 * rest — each with its state, connection count, execution place and most
 * constraining known limit, and its connections underneath.
 */
export function ModelProviders({
  catalog,
  credentials,
  providers,
  governance,
  onManage,
  onAdd,
  onRename,
  onDisconnect,
}: {
  catalog: ModelCatalogEntry[];
  credentials: ModelCredential[];
  providers: ConnectableProvider[];
  governance?: ModelGovernanceView;
  onManage: (credential: ModelCredential) => void;
  onAdd: (provider?: ConnectableProvider) => void;
  onRename: (credential: ModelCredential, label: string) => void;
  onDisconnect: (credential: ModelCredential) => void;
}) {
  const { t } = useLingui();
  const confirmModelDisconnect = useConfirmModelDisconnect();
  const [secondaryOpen, setSecondaryOpen] = useState(false);
  const catalogEntry = (credential: ModelCredential) =>
    catalog.find(
      (entry) =>
        canonicalPiProviderId(entry.provider) === canonicalPiProviderId(credential.provider),
    );
  const governanceOf = (credential: ModelCredential) =>
    governance?.connections?.find((entry) => entry.credentialId === credential.id);
  const presetUrls = providers.flatMap((provider) => (provider.baseUrl ? [provider.baseUrl] : []));
  const connectionsOf = (provider: ConnectableProvider) =>
    credentials.filter((credential) => {
      if (provider.baseUrl)
        return (
          credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
          savedCompatibleEndpointMatches(credential.baseUrl ?? "", provider.baseUrl)
        );
      if (provider.id === OPENAI_COMPATIBLE_PROVIDER_ID)
        return (
          credential.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
          !presetUrls.some((url) => savedCompatibleEndpointMatches(credential.baseUrl ?? "", url))
        );
      return canonicalPiProviderId(credential.provider) === canonicalPiProviderId(provider.id);
    });
  const nameOf = (credential: ModelCredential) =>
    modelConnectionNames(
      localizeModelEntry(catalogEntry(credential) ?? { provider: credential.provider }),
      credential,
    ).connectionName;

  function act(credential: ModelCredential, name: string, id: string) {
    if (id === "manage") onManage(credential);
    else if (id === "rename")
      Alert.prompt(
        t`Rename`,
        undefined,
        [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Save`,
            onPress: (value?: string) => {
              const label = value?.trim().slice(0, MAX_MODEL_CONNECTION_LABEL);
              if (label && label !== credential.label) onRename(credential, label);
            },
          },
        ],
        "plain-text",
        credential.label,
      );
    else if (id === "disconnect")
      void confirmModelDisconnect(name, credential, () => onDisconnect(credential));
  }

  const groups = groupModelProviders(
    providers,
    (provider) => ({ provider: provider.id, presetId: provider.presetId }),
    (provider) => provider.name,
  );
  const renderGroup = (group: (typeof groups)[number]) => (
    <SettingsGroup
      key={group.id}
      accessibilityLabel={modelProviderGroupLabel(group.id)}
      label={modelProviderGroupLabel(group.id)}
    >
      {group.items.flatMap((provider) => {
        const connections = connectionsOf(provider);
        const entries = connections.flatMap((credential) => {
          const entry = governanceOf(credential);
          return entry ? [entry] : [];
        });
        const state = modelProviderState(connections.length, entries);
        const place = modelExecutionPlace({
          provider: provider.id,
          baseUrl: connections[0]?.baseUrl ?? provider.baseUrl,
          authKind: connections[0]?.authKind,
          presetGroup: group.id === "local" ? "local" : undefined,
        });
        const constraining = governance
          ? constrainingUsageRow(
              connections.flatMap((credential) =>
                modelUsageDisplayRows({
                  usage: governance.usage ?? [],
                  limits: governance.limits ?? [],
                  credentialId: credential.id,
                  scopeId: governanceOf(credential)?.limitScopeId,
                }),
              ),
            )
          : null;
        const detail = [
          modelConnectionStateLabel(state),
          connections.length ? t`${connections.length} connections` : null,
          modelExecutionPlaceLabel(place),
          constraining
            ? `${modelLimitDimensionLabel(constraining.dimension)}${
                constraining.used !== null && constraining.limit !== null
                  ? `: ${constraining.used} / ${constraining.limit}`
                  : constraining.limit !== null
                    ? `: ${t`limit ${constraining.limit}`}`
                    : ""
              }`
            : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return [
          <SettingsRow
            key={`${provider.id}:${provider.baseUrl ?? ""}`}
            accessibilityRole="button"
            accessibilityLabel={t`Add a connection for ${provider.name}`}
            title={provider.name}
            detail={detail}
            chevron="right"
            onPress={() => onAdd(provider)}
          />,
          ...[...connections]
            .sort((left, right) => nameOf(left).localeCompare(nameOf(right)))
            .map((credential) => {
              const name = nameOf(credential);
              const actions: MenuAction[] = [
                ...(Platform.OS === "ios"
                  ? [{ id: "rename", title: t`Rename`, image: "pencil" as const }]
                  : []),
                ...(credential.authKind !== "oauth"
                  ? [{ id: "manage", title: t`Replace API key`, image: "key" as const }]
                  : credential.reconnectRequired
                    ? [{ id: "manage", title: t`Sign in again`, image: "arrow.clockwise" as const }]
                    : []),
                {
                  id: "disconnect",
                  title: t`Disconnect`,
                  image: "minus.circle",
                  attributes: { destructive: true },
                },
              ];
              return (
                <RowMenu
                  key={credential.id}
                  title={name}
                  actions={actions}
                  onAction={(id) => act(credential, name, id)}
                >
                  <SettingsRow
                    accessibilityRole="button"
                    title={name}
                    detail={[
                      credential.reconnectRequired
                        ? t`Sign in again`
                        : modelConnectionStateLabel(modelConnectionState(governanceOf(credential))),
                      modelExecutionPlaceLabel(
                        modelExecutionPlace({
                          provider: credential.provider,
                          baseUrl: credential.baseUrl,
                          authKind: credential.authKind,
                        }),
                      ),
                    ].join(" · ")}
                    chevron="right"
                    onPress={() => onManage(credential)}
                    accessibilityActions={actions.map((action) => ({
                      name: action.id ?? action.title,
                      label: action.title,
                    }))}
                    onAccessibilityAction={({ nativeEvent }) =>
                      act(credential, name, nativeEvent.actionName)
                    }
                  />
                </RowMenu>
              );
            }),
        ];
      })}
    </SettingsGroup>
  );
  return (
    <View style={{ gap: 24 }}>
      {groups.filter((group) => group.id !== "secondary").map(renderGroup)}
      {groups
        .filter((group) => group.id === "secondary")
        .map((group) => (
          <View key={group.id} style={{ gap: 12 }}>
            <DisclosureRow
              label={modelProviderGroupLabel(group.id)}
              expanded={secondaryOpen}
              onPress={() => setSecondaryOpen((value) => !value)}
            />
            {secondaryOpen ? renderGroup(group) : null}
          </View>
        ))}
      <SettingsGroup>
        <SettingsRow title={t`Add provider`} onPress={() => onAdd()} />
      </SettingsGroup>
    </View>
  );
}
