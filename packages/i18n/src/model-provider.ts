import { i18n } from "@lingui/core";
import type { ModelCatalogEntry } from "@rakazo/contracts";
import { organizationModelProviders, providerDisplayName } from "@rakazo/contracts";
import type { ModelProviderGroupId } from "@rakazo/core";
import { popularModelProvidersFirst } from "@rakazo/core";

/** The heading over one group of the provider list. */
export function modelProviderGroupLabel(group: ModelProviderGroupId): string {
  switch (group) {
    case "main":
      return i18n._({ id: "Main providers", message: "Main providers" });
    case "other":
      return i18n._({ id: "Other providers", message: "Other providers" });
    case "local":
      return i18n._({ id: "On this computer", message: "On this computer" });
    case "secondary":
      return i18n._({ id: "More providers", message: "More providers" });
  }
}

export function localizeModelEntry<
  T extends Pick<ModelCatalogEntry, "provider" | "subscriptionName" | "subscriptionNameId">,
>(entry: T): T {
  return entry.subscriptionName
    ? {
        ...entry,
        subscriptionName: /* lingui-extract-ignore */ i18n._({
          id: entry.subscriptionNameId ?? entry.subscriptionName,
          message: entry.subscriptionName,
        }),
      }
    : entry;
}

/** The providers an organization admin can add a shared model for, popular ones first. */
export function organizationProviderChoices(catalog: readonly ModelCatalogEntry[]) {
  return organizationModelProviders(
    popularModelProvidersFirst(
      [
        ...new Map(
          catalog.filter((entry) => entry.auth !== "cli").map((entry) => [entry.provider, entry]),
        ).values(),
      ].map((entry) => ({
        id: entry.provider,
        name: providerDisplayName(localizeModelEntry(entry)),
      })),
      (entry) => entry.id,
      (entry) => entry.name,
    ),
  );
}
