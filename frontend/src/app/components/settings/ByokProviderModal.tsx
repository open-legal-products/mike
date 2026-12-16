"use client";

import type { ReactNode } from "react";
import { Modal } from "@/app/components/modals/Modal";
import { ApiKeyField, type ApiKeyFieldSetting } from "./ApiKeyField";
import {
  RouterSettingsSection,
  type RouterModelsStore,
} from "./RouterSettingsSection";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { CliAccountSection, supportsCliAccount } from "./CliAccountSection";
import {
  isVertexServiceAccountKey,
  normalizeAwsRegion,
  normalizeAzureEndpoint,
  normalizeAzureFoundryEndpoint,
  normalizeCustomBaseUrl,
  normalizeVertexLocation,
} from "@/app/lib/cloudProviderSettings";
import type { ApiKeyProvider, ApiKeySettings } from "@/app/lib/mikeApi";
import { isRouterSlug } from "@mike/client";

export type ByokProvider = {
  provider: ApiKeyProvider;
  name: string;
  label: string;
  /** What the modal calls the secret; defaults to "API key". */
  keyLabel?: string;
};

type SettingsProvider = keyof ApiKeySettings;

const SETTINGS_PROVIDERS: readonly SettingsProvider[] = [
  "bedrock",
  "azure",
  "azure-foundry",
  "vertex",
  "custom",
];

/** The setting each of these keys is saved with. */
function keySetting(
  provider: SettingsProvider,
  settings: ApiKeySettings | undefined,
): ApiKeyFieldSetting {
  if (provider === "bedrock") {
    return {
      label: "AWS region",
      placeholder: "us-east-1",
      savedValue: settings?.bedrock?.region ?? null,
      normalize: normalizeAwsRegion,
      invalidMessage:
        "Enter the AWS region the key was created in, for example us-east-1.",
    };
  }
  if (provider === "azure-foundry") {
    return {
      label: "Azure AI Foundry resource name or endpoint",
      placeholder:
        "contoso-foundry or https://contoso-foundry.services.ai.azure.com",
      savedValue: settings?.["azure-foundry"]?.endpoint ?? null,
      normalize: normalizeAzureFoundryEndpoint,
      invalidMessage:
        "Enter a resource name, or an https endpoint on services.ai.azure.com, cognitiveservices.azure.com or openai.azure.com.",
    };
  }
  if (provider === "vertex") {
    return {
      label: "Vertex AI location",
      placeholder: "us-central1 or global",
      savedValue: settings?.vertex?.location ?? null,
      normalize: normalizeVertexLocation,
      invalidMessage:
        "Enter the Vertex AI location to call, for example us-central1, europe-west4 or global.",
    };
  }
  if (provider === "custom") {
    return {
      label: "Base URL",
      placeholder: "https://llm.example.com/v1",
      savedValue: settings?.custom?.baseUrl ?? null,
      normalize: normalizeCustomBaseUrl,
      invalidMessage:
        "Enter the endpoint's public https base URL, for example https://llm.example.com/v1.",
    };
  }
  return {
    label: "Azure OpenAI resource name or endpoint",
    placeholder: "contoso-openai or https://contoso-openai.openai.azure.com",
    savedValue: settings?.azure?.endpoint ?? null,
    normalize: normalizeAzureEndpoint,
    invalidMessage:
      "Enter a resource name, or an https endpoint on openai.azure.com, cognitiveservices.azure.com or services.ai.azure.com.",
  };
}

function settingsFor(
  provider: SettingsProvider,
  value: string,
): NonNullable<ApiKeySettings[SettingsProvider]> {
  if (provider === "bedrock") return { region: value };
  if (provider === "vertex") return { location: value };
  if (provider === "custom") return { baseUrl: value };
  return { endpoint: value };
}

function validateVertexKey(value: string): string | null {
  return isVertexServiceAccountKey(value)
    ? null
    : "Paste the full contents of a Google Cloud service-account key file (JSON).";
}

/**
 * Where the modal reads and saves a key when that is not the caller's own
 * profile — an organization's keys. Same fields, same checks; only the
 * owner differs.
 */
export type ProviderKeyStore = {
  hasSavedKey: boolean;
  settings: ApiKeySettings | undefined;
  /** Resolves false when the save failed; may throw the API error. */
  save: (
    provider: ApiKeyProvider,
    value: string | null,
    settings?: ApiKeySettings[keyof ApiKeySettings],
  ) => Promise<boolean>;
  /** The first breadcrumb, naming whose providers these are. */
  breadcrumb: string;
  /** The owner's Model Selections, for providers that keep a model list. */
  routerModels?: RouterModelsStore;
};

export function ByokProviderModal({ provider, enabledToggle, store, onClose }: {
  provider: ByokProvider | null;
  /** The provider's on/off switch, shown once a key is saved. */
  enabledToggle?: ReactNode;
  /** Omitted for the caller's own keys. */
  store?: ProviderKeyStore;
  onClose: () => void;
}) {
  const { profile, updateApiKey } = useUserProfile();
  const hasSavedKey = store
    ? store.hasSavedKey
    : !!provider && profile?.apiKeys[provider.provider]?.source === "user";
  const savedSettings = store ? store.settings : profile?.apiKeySettings;
  const saveKey = store ? store.save : updateApiKey;
  const settingsProvider =
    SETTINGS_PROVIDERS.find((slug) => slug === provider?.provider) ?? null;
  // Routers (and the cloud providers) also keep Model Selections, once the
  // owner has a key for them.
  const routerSlug =
    provider && isRouterSlug(provider.provider) ? provider.provider : null;
  const router =
    routerSlug &&
    (store
      ? !!store.routerModels && store.hasSavedKey
      : profile?.apiKeys[routerSlug]?.configured === true)
      ? routerSlug
      : null;

  if (!provider) return null;

  return (
    <ApiKeyField
      key={provider.provider}
      variant="modal"
      label={provider.label}
      owner={store ? "the organization's" : "your"}
      hasSavedKey={hasSavedKey}
      keyLabel={provider.keyLabel}
      validateKey={provider.provider === "vertex" ? validateVertexKey : undefined}
      setting={settingsProvider ? keySetting(settingsProvider, savedSettings) : undefined}
      onSave={(value, settingValue) => saveKey(
        provider.provider, value.trim() || null,
        settingsProvider && settingValue ? settingsFor(settingsProvider, settingValue) : undefined,
      )}
      onRemove={async () => {
        const removed = await saveKey(provider.provider, null);
        // Nothing is left to manage once the key is gone.
        if (removed) onClose();
        return removed;
      }}
      render={(fields, saveAction, removeAction) => (
        <Modal
          open
          onClose={onClose}
          breadcrumbs={[store?.breadcrumb ?? "Model Providers", provider.name]}
          // Sized for the model list from the start, so the dialog does not
          // grow the moment a key is saved.
          size={routerSlug && (!store || store.routerModels) ? "md" : "sm"}
          className="h-auto max-h-[calc(100vh-2rem)]"
          primaryAction={{ ...saveAction, variant: "blue" }}
          secondaryAction={removeAction ? { ...removeAction, label: "Clear", variant: "danger" } : undefined}
        >
          <div data-modal-scroll="vertical" className="min-h-0 min-w-0 space-y-6 overflow-y-auto pb-4">
            {enabledToggle && (
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 text-sm font-medium text-gray-700">Enabled</p>
                <div className="shrink-0">{enabledToggle}</div>
              </div>
            )}
            {!store && supportsCliAccount(provider.provider) && (
              <CliAccountSection provider={provider.provider} />
            )}
            {fields}
            {router && (
              <RouterSettingsSection
                provider={router}
                store={store?.routerModels}
              />
            )}
          </div>
        </Modal>
      )}
    />
  );
}
