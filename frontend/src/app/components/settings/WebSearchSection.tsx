"use client";

import { useEffect, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import { ApiKeyField } from "@/app/components/settings/ApiKeyField";
import { GlassCardUI, PillButtonUI, ToggleSwitchUI } from "@mike/ui";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsRow } from "@/app/components/settings/SettingsRow";
import { SettingsTextInput } from "@/app/components/settings/SettingsTextInput";
import {
  SettingsSelectRow,
  type SettingsSelectOption,
} from "@/app/components/settings/SettingsSelectRow";
import {
  SettingsDescription,
  SettingsLabel,
} from "@/app/components/settings/SettingsText";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { useAssignLatest } from "@/app/hooks/useLatestRef";
import { useModelApiKeys } from "@/app/hooks/useModelApiKeys";
import { isProviderAvailable } from "@/app/lib/modelAvailability";
import {
  getOrgPreferences,
  getWebSearchSettings,
  saveOrgApiKey,
  updateWebSearchSettings,
  WEB_SEARCH_BACKENDS,
  type ApiKeyState,
  type OrgPreferences,
  type OrgPreferencesUpdate,
  type WebSearchBackend,
  type WebSearchSettings,
  type WebSearchSettingsResponse,
} from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";

const SEARCH_SERVICES: Record<
  WebSearchBackend,
  { label: string; description: string; keyLabel: string }
> = {
  brave: {
    label: "Brave Search",
    description: "Mike searches with Brave Search. Works with any model.",
    keyLabel: "Brave Search API Key",
  },
  tavily: {
    label: "Tavily",
    description: "Tavily searches and reads pages. Works with any model.",
    keyLabel: "Tavily API Key",
  },
  deepseek: {
    label: "DeepSeek Search",
    description: "DeepSeek searches and reads pages. Works with any model.",
    keyLabel: "DeepSeek API Key",
  },
};

const SEARCH_SERVICE_OPTIONS: SettingsSelectOption[] = WEB_SEARCH_BACKENDS.map(
  (backend) => {
    const { label, description } = SEARCH_SERVICES[backend];
    return { value: backend, label, description };
  },
);

const DUCKDUCKGO_OPTION: SettingsSelectOption = {
  value: "duckduckgo",
  label: "DuckDuckGo",
  description:
    "Mike searches DuckDuckGo from this computer. No API key needed. Works with any model.",
};

type Field = keyof WebSearchSettings;

type Family = Exclude<
  Field,
  "enabled" | "restrictToAllowedDomains" | "allowedDomains"
>;

const MAX_ALLOWED_DOMAINS = 25;
const VALID_DOMAIN_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9]{2,59})$/;

function normalizeDomainInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return null;
    }
  } else {
    candidate = (candidate.split(/[/?#]/, 1)[0] ?? "").replace(/:\d+$/, "");
  }
  const host = candidate.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return null;
  }
  return VALID_DOMAIN_RE.test(host) ? host : null;
}

const PROVIDER_FAMILIES: Array<{
  family: "claude" | "openai" | "openrouter";
  label: string;
  provider: { label: string; runs: string; key: string };
}> = [
  {
    family: "claude",
    label: "Claude models",
    provider: { label: "Anthropic Search", runs: "Anthropic", key: "Claude" },
  },
  {
    family: "openai",
    label: "OpenAI models",
    provider: { label: "OpenAI Search", runs: "OpenAI", key: "OpenAI" },
  },
  // Offered only by the desktop backend, which lists it in its choices.
  {
    family: "openrouter",
    label: "OpenRouter models",
    provider: { label: "OpenRouter Search", runs: "OpenRouter", key: "OpenRouter" },
  },
];

/**
 * Where the section's settings and search-service keys live: the caller's
 * own in Personal, the organization's in its workspace.
 */
export interface WebSearchStore {
  load: (signal: AbortSignal) => Promise<WebSearchSettingsResponse>;
  save: (
    update: Partial<WebSearchSettings>,
  ) => Promise<WebSearchSettingsResponse>;
  /** The keys that decide which model families can search; unknown while loading. */
  apiKeys: ApiKeyState | undefined;
  hasSavedKey: (service: WebSearchBackend) => boolean;
  saveKey: (service: WebSearchBackend, value: string | null) => Promise<boolean>;
  /** Whose keys a search is billed to, and whose settings these are. */
  owner: "your" | "the organization's";
}

const OFF_OPTION = {
  value: "off",
  label: "Off",
  description: "These models won't search the web.",
};

/** The options for the choices a backend sent, in its order. */
function optionsFor(
  choices: readonly string[],
  providerOption?: SettingsSelectOption,
): SettingsSelectOption[] {
  return choices.flatMap((choice) => {
    if (choice === "provider") return providerOption ? [providerOption] : [];
    if (choice === "duckduckgo") return [DUCKDUCKGO_OPTION];
    if (choice === "off") return [OFF_OPTION];
    return SEARCH_SERVICE_OPTIONS.filter((option) => option.value === choice);
  });
}

function saveAction(field: Field, next: WebSearchSettings[Field]): string {
  if (field === "enabled") {
    return next ? "turn on web search" : "turn off web search";
  }
  if (field === "restrictToAllowedDomains") {
    return next
      ? "restrict web search to trusted websites"
      : "allow web search across all websites";
  }
  if (field === "allowedDomains") {
    return "update trusted reference websites";
  }
  const family = PROVIDER_FAMILIES.find((entry) => entry.family === field);
  return `change web search for ${family?.label ?? "other models"}`;
}

/** The caller's own web search settings, for the Personal workspace. */
export function WebSearchSection() {
  const { profile, updateApiKey } = useUserProfile();
  const store: WebSearchStore = {
    load: getWebSearchSettings,
    save: updateWebSearchSettings,
    apiKeys: profile?.apiKeys,
    hasSavedKey: (service) => profile?.apiKeys[service].source === "user",
    saveKey: (service, value) => updateApiKey(service, value),
    owner: "your",
  };
  return <WebSearchCard store={store} />;
}

/**
 * An organization's web search settings, which govern work in its workspace:
 * its owners and admins choose them, and searches run on its keys.
 */
export function OrganizationWebSearchSection({
  orgId,
  save,
}: {
  orgId: string;
  /** Saves the organization's preferences and puts the answer in place. */
  save: (update: OrgPreferencesUpdate) => Promise<OrgPreferences>;
}) {
  const { orgApiKeys, refreshOrgApiKeys } = useWorkspace();
  const apiKeys = useModelApiKeys();
  const store: WebSearchStore = {
    load: (signal) =>
      getOrgPreferences(orgId, signal).then((loaded) => loaded.web_search),
    save: (update) =>
      save({ web_search: update }).then((saved) => saved.web_search),
    apiKeys,
    // Saved by the organization itself: a deployment-wide key also reads as
    // configured, but there is no organization key to show or remove.
    hasSavedKey: (service) => orgApiKeys?.keys.sources?.[service] === "org",
    saveKey: async (service, value) => {
      await saveOrgApiKey(orgId, service, value);
      await refreshOrgApiKeys();
      return true;
    },
    owner: "the organization's",
  };
  return <WebSearchCard key={orgId} store={store} />;
}

function WebSearchCard({ store }: { store: WebSearchStore }) {
  const { apiKeys } = store;
  const [settings, setSettings] = useState<WebSearchSettingsResponse | null>(
    null,
  );
  const [loadError, setLoadError] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const [domainDraft, setDomainDraft] = useState("");
  const [domainError, setDomainError] = useState<string | null>(null);
  const domainInputId = useId();
  // Per setting, only the newest choice may settle the UI; an older save
  // that resolves late must not overwrite it.
  const latestRequestRef = useRef<Record<Field, number>>({
    enabled: 0,
    restrictToAllowedDomains: 0,
    allowedDomains: 0,
    claude: 0,
    openai: 0,
    openrouter: 0,
    other: 0,
  });
  const retryRef = useRef<
    ((field: Field, next: WebSearchSettings[Field]) => Promise<void>) | null
  >(null);

  useEffect(() => {
    const controller = new AbortController();
    store
      .load(controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setSettings(loaded);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
    // Loaded once per store owner (the caller keys the card by it) and on Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadVersion]);

  const save = async <F extends Field>(field: F, next: WebSearchSettings[F]) => {
    if (!settings || settings[field] === next) return;
    const previous = settings[field];
    const request = ++latestRequestRef.current[field];
    const settle = (value: WebSearchSettings[F]) =>
      setSettings((current) =>
        current ? { ...current, [field]: value } : current,
      );
    settle(next);
    try {
      const saved = await store.save({ [field]: next });
      if (request !== latestRequestRef.current[field]) return;
      settle(saved[field]);
    } catch (error) {
      if (request !== latestRequestRef.current[field]) return;
      settle(previous);
      notifyError(error, {
        action: saveAction(field, next),
        onRetry: () => void retryRef.current?.(field, next),
      });
    }
  };
  useAssignLatest(retryRef, save);

  const toggleWebSearch = async (enabled: boolean) => {
    setSaving(true);
    await save("enabled", enabled);
    setSaving(false);
  };

  const allowedDomains = settings?.allowedDomains ?? [];
  const restrictToAllowedDomains = settings?.restrictToAllowedDomains === true;

  const addDomains = async () => {
    const tokens = domainDraft
      .split(/[\s,;]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const next = [...allowedDomains];
    for (const token of tokens) {
      const normalized = normalizeDomainInput(token);
      if (!normalized) {
        setDomainError(
          `Enter a valid website domain (for example, laws.boe.gov.sa or moj.gov.sa).`,
        );
        return;
      }
      if (!next.includes(normalized)) next.push(normalized);
    }
    if (next.length > MAX_ALLOWED_DOMAINS) {
      setDomainError(
        `You can add at most ${MAX_ALLOWED_DOMAINS} trusted websites.`,
      );
      return;
    }
    setDomainError(null);
    setDomainDraft("");
    await save("allowedDomains", next);
  };

  const removeDomain = async (domain: string) => {
    setDomainError(null);
    await save(
      "allowedDomains",
      allowedDomains.filter((item) => item !== domain),
    );
  };

  // Sent only by the desktop backend, whose choices differ from the web's:
  // DuckDuckGo for any model, and an OpenRouter family of its own.
  const choices = settings?.choices;
  const providerFamilies = PROVIDER_FAMILIES.filter(
    ({ family }) =>
      apiKeys &&
      isProviderAvailable(family, apiKeys) &&
      (family !== "openrouter" || !!choices?.openrouter),
  ).map(({ family, label, provider }) => {
    const providerOption = {
      value: "provider",
      label: provider.label,
      description: `${provider.runs} runs the search. Billed to ${store.owner} ${provider.key} API key.`,
    };
    const offered = choices?.[family];
    return {
      family,
      label,
      options: offered
        ? optionsFor(offered, providerOption)
        : [providerOption, ...SEARCH_SERVICE_OPTIONS, OFF_OPTION],
    };
  });
  const families: Array<{
    family: Family;
    label: string;
    options: SettingsSelectOption[];
  }> = [
    ...providerFamilies,
    {
      family: "other",
      label: providerFamilies.length > 0 ? "Other models" : "All models",
      options: choices
        ? optionsFor(choices.other)
        : [...SEARCH_SERVICE_OPTIONS, OFF_OPTION],
    },
  ];
  const chosenServices =
    settings?.enabled && apiKeys
      ? WEB_SEARCH_BACKENDS.filter((backend) =>
          families.some(({ family }) => settings[family] === backend),
        )
      : [];

  return (
    <section className="space-y-3" aria-labelledby="web-search-heading">
      <SettingsHeading id="web-search-heading">Web Search</SettingsHeading>
      <GlassCardUI>
        {loadError ? (
          <SettingsRow>
            <p className="text-sm text-red-600" role="alert">
              Could not load {store.owner} web search settings.
            </p>
            <PillButtonUI
              tone="white"
              size="sm"
              onClick={() => {
                setLoadError(false);
                setLoadVersion((current) => current + 1);
              }}
            >
              Retry
            </PillButtonUI>
          </SettingsRow>
        ) : (
          <>
            <SettingsRow>
              <div className="min-w-0 space-y-1">
                <SettingsLabel>Enable web search</SettingsLabel>
                <SettingsDescription>
                  Let Mike search the web and read pages when an answer needs
                  current or public information.
                </SettingsDescription>
              </div>
              {settings ? (
                <ToggleSwitchUI
                  checked={settings.enabled}
                  disabled={saving}
                  aria-busy={saving}
                  aria-label="Enable web search"
                  onCheckedChange={(enabled) => void toggleWebSearch(enabled)}
                />
              ) : (
                <div
                  className="h-5 w-9 shrink-0 animate-pulse rounded-full bg-app-surface"
                  aria-hidden="true"
                />
              )}
            </SettingsRow>
            {settings?.enabled &&
              apiKeys &&
              families.map(({ family, label, options }) => (
                <SettingsSelectRow
                  key={family}
                  id={`web-search-${family}`}
                  label={label}
                  options={options}
                  value={settings[family] ?? "provider"}
                  onChange={(next) =>
                    void save(family, next as WebSearchSettings[Family])
                  }
                />
              ))}
            {chosenServices.map((service) => (
              <ApiKeyField
                key={service}
                label={SEARCH_SERVICES[service].keyLabel}
                owner={store.owner}
                hasSavedKey={store.hasSavedKey(service)}
                onSave={(value) => store.saveKey(service, value.trim() || null)}
                onRemove={() => store.saveKey(service, null)}
              />
            ))}
            {settings?.enabled && (
              <>
                <SettingsRow>
                  <div className="min-w-0 space-y-1">
                    <SettingsLabel>
                      Restrict search to trusted websites
                    </SettingsLabel>
                    <SettingsDescription>
                      Only search and read pages from the domains you add below
                      (for example, official legal or government websites).
                      {allowedDomains.length === 0 && !restrictToAllowedDomains
                        ? " Add at least one website below before turning this on."
                        : ""}
                    </SettingsDescription>
                  </div>
                  <ToggleSwitchUI
                    checked={restrictToAllowedDomains}
                    disabled={
                      !restrictToAllowedDomains && allowedDomains.length === 0
                    }
                    aria-label="Restrict search to trusted websites"
                    onCheckedChange={(checked) => {
                      if (checked && allowedDomains.length === 0) {
                        setDomainError(
                          "Add at least one trusted website before turning on domain restriction.",
                        );
                        return;
                      }
                      setDomainError(null);
                      void save("restrictToAllowedDomains", checked);
                    }}
                  />
                </SettingsRow>
                <SettingsRow layout="stacked">
                  <div className="space-y-1">
                    <label
                      htmlFor={domainInputId}
                      className="block text-sm font-medium text-gray-700"
                    >
                      Trusted reference websites
                    </label>
                    <SettingsDescription>
                      Paste a domain or URL (e.g.{" "}
                      <code>laws.boe.gov.sa</code>, <code>moj.gov.sa</code>).
                      Subdomains of listed domains are included. Redirects to
                      unlisted domains are blocked.
                    </SettingsDescription>
                  </div>
                  <div className="flex items-center gap-2">
                    <SettingsTextInput
                      id={domainInputId}
                      type="text"
                      value={domainDraft}
                      onChange={(event) => {
                        setDomainDraft(event.target.value);
                        if (domainError) setDomainError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void addDomains();
                        }
                      }}
                      placeholder="laws.boe.gov.sa"
                      aria-invalid={domainError ? true : undefined}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <PillButtonUI
                      tone="blue"
                      size="sm"
                      disabled={!domainDraft.trim()}
                      onClick={() => void addDomains()}
                    >
                      Add
                    </PillButtonUI>
                  </div>
                  {domainError && (
                    <p className="text-xs text-red-600" role="alert">
                      {domainError}
                    </p>
                  )}
                  {restrictToAllowedDomains && allowedDomains.length === 0 && (
                    <p
                      className="text-xs text-amber-700 dark:text-amber-400"
                      role="alert"
                    >
                      Web search is paused because trusted-website restriction
                      is on with no websites listed. Add at least one domain
                      above or turn off the restriction.
                    </p>
                  )}
                  {allowedDomains.length > 0 && (
                    <ul
                      className="flex flex-wrap gap-1.5 pt-1"
                      aria-label="Trusted reference websites"
                    >
                      {allowedDomains.map((domain) => (
                        <li
                          key={domain}
                          className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white/70 px-2.5 py-1 text-xs font-medium text-gray-700 dark:border-white/15 dark:bg-white/10 dark:text-gray-200"
                        >
                          <span>{domain}</span>
                          <button
                            type="button"
                            onClick={() => void removeDomain(domain)}
                            aria-label={`Remove ${domain}`}
                            className="rounded-full p-0.5 text-gray-400 transition-colors hover:bg-gray-200/70 hover:text-gray-700 dark:hover:bg-white/15 dark:hover:text-white"
                          >
                            <X className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </SettingsRow>
              </>
            )}
          </>
        )}
      </GlassCardUI>
    </section>
  );
}
