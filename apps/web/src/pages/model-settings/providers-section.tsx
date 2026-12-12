import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type { ModelGovernanceView } from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  MAX_MODEL_CONNECTION_LABEL,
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
import { modelProviderGroupLabel } from "@rakazo/i18n/model-provider";
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  Disclosure,
  Input,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@rakazo/ui-web";
import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { SettingsGroup, SettingsListRow } from "../../components/settings/SettingsRows";
import type { ModelCredential } from "../../lib/models/model-auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { PlaceBadge } from "./governance-section";
import type { ConnectableProvider } from "./role-model-picker";

/**
 * Providers in their curated groups — main, other, on this computer, then the
 * rest — each with its state, connection count, execution place and most
 * constraining known limit, and its connections underneath.
 */
export function ProvidersSection({
  credentials,
  providers,
  governance,
  name: nameOf,
  disabled,
  onAdd,
  onOpen,
  panel,
}: {
  credentials: ModelCredential[];
  /** Every provider that can be connected, connected ones included. */
  providers: ConnectableProvider[];
  governance?: ModelGovernanceView;
  /** A connection's name, such as "OpenAI" or "OpenAI (Work)". */
  name: (credential: ModelCredential) => string;
  disabled?: boolean;
  onAdd: (provider: ConnectableProvider) => void;
  /** Opens a connection's page. */
  onOpen: (credential: ModelCredential) => void;
  /** The form for a new connection, shown after the list. */
  panel?: ReactNode;
}) {
  const { t } = useLingui();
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
  const groups = groupModelProviders(
    providers,
    (provider) => ({ provider: provider.id, presetId: provider.presetId }),
    (provider) => provider.name,
  );
  const renderGroup = (group: (typeof groups)[number], hideTitle = false) => (
    <SettingsGroup
      key={group.id}
      as="ul"
      title={hideTitle ? undefined : modelProviderGroupLabel(group.id)}
      className="mb-6"
      data-testid={`model-provider-group-${group.id}`}
    >
      {group.items.map((provider) => {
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
        return (
          <li key={`${provider.id}:${provider.baseUrl ?? ""}`}>
            <div className="flex min-h-[52px] flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-body-lg text-foreground">
                {provider.name}
              </span>
              <span className="shrink-0 text-body-sm text-muted-foreground">
                {modelConnectionStateLabel(state)}
                {connections.length ? ` · ${t`${connections.length} connections`}` : ""}
              </span>
              <PlaceBadge place={place} />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={disabled}
                aria-label={t`Add a connection for ${provider.name}`}
                onClick={() => onAdd(provider)}
              >
                <Plus className="size-4" aria-hidden />
              </Button>
            </div>
            {constraining ? (
              <p className="px-3 pb-2 text-body-sm text-muted-foreground">
                {modelLimitDimensionLabel(constraining.dimension)}
                {constraining.used !== null && constraining.limit !== null
                  ? `: ${constraining.used} / ${constraining.limit}`
                  : constraining.limit !== null
                    ? `: ${t`limit ${constraining.limit}`}`
                    : ""}
              </p>
            ) : null}
            {connections.length ? (
              <ul className="border-t border-border/60">
                {[...connections]
                  .sort((left, right) => nameOf(left).localeCompare(nameOf(right)))
                  .map((credential) => (
                    <li
                      key={credential.id}
                      data-testid={`model-provider-${credential.id}`}
                      className="ps-4"
                    >
                      <SettingsListRow
                        disabled={disabled}
                        onClick={() => onOpen(credential)}
                        label={nameOf(credential)}
                        labelTestId="provider-row-name"
                      >
                        <span className="shrink-0 text-body-sm text-muted-foreground">
                          {credential.reconnectRequired
                            ? t`Sign in again`
                            : modelConnectionStateLabel(
                                modelConnectionState(governanceOf(credential)),
                              )}
                        </span>
                        <span className="sr-only">
                          {modelExecutionPlaceLabel(
                            modelExecutionPlace({
                              provider: credential.provider,
                              baseUrl: credential.baseUrl,
                              authKind: credential.authKind,
                            }),
                          )}
                        </span>
                      </SettingsListRow>
                    </li>
                  ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </SettingsGroup>
  );
  return (
    <div className="mb-8" data-testid="model-providers">
      <h3 className="sr-only">
        <Trans>Providers</Trans>
      </h3>
      {groups.filter((group) => group.id !== "secondary").map((group) => renderGroup(group))}
      {groups
        .filter((group) => group.id === "secondary")
        .map((group) => (
          <Disclosure key={group.id} className="mb-6" summary={modelProviderGroupLabel(group.id)}>
            <div className="pt-2">{renderGroup(group, true)}</div>
          </Disclosure>
        ))}
      <SettingsGroup as="ul">
        <li>
          <AddProvider providers={providers} disabled={disabled} onPick={onAdd} />
        </li>
      </SettingsGroup>
      {panel}
    </div>
  );
}

/** Renames a connection: a button that opens its name field, saved on its own. */
export function ConnectionNameField({
  credential,
  disabled,
}: {
  credential: ModelCredential;
  /** Another save on the connection is in flight. */
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [name, setName] = useState<string | null>(null);
  const rename = useSave({
    failed: t`Could not rename connection`,
    save: (label: string, rpc) => rpc.models.rename({ credentialId: credential.id, label }),
    stale: [queries.models.credentials.key()],
    onSaved: () => setName(null),
  });
  const saving = rename.pending;
  if (name === null)
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => setName(credential.label)}
      >
        <Trans>Rename</Trans>
      </Button>
    );
  const trimmed = name.trim();
  return (
    <form
      className="w-80 max-w-full"
      onSubmit={(event) => {
        event.preventDefault();
        if (!trimmed || trimmed === credential.label) return setName(null);
        rename.run(trimmed);
      }}
    >
      <div className="flex gap-2">
        <Input
          aria-label={t`Name`}
          autoFocus
          maxLength={MAX_MODEL_CONNECTION_LABEL}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setName(null);
          }}
          size="sm"
          className="text-foreground"
        />
        <Button
          type="submit"
          variant="secondary"
          size="sm"
          disabled={saving || disabled || !trimmed}
        >
          {saving ? <Trans>Saving…</Trans> : <Trans>Save</Trans>}
        </Button>
      </div>
    </form>
  );
}

function AddProvider({
  providers,
  disabled,
  onPick,
}: {
  providers: ConnectableProvider[];
  disabled?: boolean;
  onPick: (provider: ConnectableProvider) => void;
}) {
  const { t } = useLingui();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const {
    query,
    setQuery,
    showSearch,
    visible: matching,
  } = useListSearch(providers, { text: (provider) => provider.name });
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setQuery("");
        setOpen(next);
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-b-xl px-3 py-3 text-start text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Plus className="size-4" aria-hidden />
            <Trans>Add provider</Trans>
          </button>
        }
      />
      <PopoverContent
        align="start"
        sideOffset={6}
        initialFocus={showSearch ? searchRef : undefined}
        className="w-[min(360px,var(--available-width))] gap-0 overflow-hidden p-0 motion-reduce:animate-none"
      >
        <Command
          tabIndex={showSearch ? undefined : 0}
          label={t`Add provider`}
          shouldFilter={false}
          loop
        >
          {showSearch ? (
            <ListSearchInput
              command
              inputRef={searchRef}
              query={query}
              setQuery={setQuery}
              label={t`Add provider`}
              placeholder={t`Search`}
            />
          ) : null}
          <CommandList className="rk-scroll max-h-80">
            <CommandEmpty>
              <Trans>No results</Trans>
            </CommandEmpty>
            {groupModelProviders(
              matching,
              (provider) => ({ provider: provider.id, presetId: provider.presetId }),
              (provider) => provider.name,
            ).map((group) => (
              <CommandGroup key={group.id} heading={modelProviderGroupLabel(group.id)}>
                {group.items.map((provider) => (
                  <CommandItem
                    key={`${provider.id}:${provider.baseUrl ?? ""}`}
                    value={`${provider.id}:${provider.baseUrl ?? ""}`}
                    onSelect={() => {
                      setOpen(false);
                      onPick(provider);
                    }}
                  >
                    <span className="min-w-0 truncate">{provider.name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
