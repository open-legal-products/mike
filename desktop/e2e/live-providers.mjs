// The model providers the live suites (pi-live, pi-compare) can run against,
// and how a user reaches each one in the app: its row in Settings → API Keys,
// the name its rejected-key message uses, and its row in the model picker.
//
//   MIKE_E2E_PROVIDER      openai (default), anthropic, google, mistral, xai, openrouter
//   MIKE_E2E_PROVIDER_KEY  the provider's API key (MIKE_E2E_OPENAI_KEY still works for openai)
//   MIKE_E2E_MODEL         the picker row to use, instead of the provider's default below
//   MIKE_E2E_MODEL_GROUP   the picker group of MIKE_E2E_MODEL, when it differs from the default's
//   MIKE_E2E_ROUTER_MODEL  xai/openrouter only: the model id to add under the key (then also
//                          set MIKE_E2E_MODEL and MIKE_E2E_MODEL_GROUP to the row it makes)
//
// Where each value comes from:
//   key       MODEL_API_KEY_FIELDS[].name in frontend/src/app/components/settings/modelProviders.tsx.
//             The Add/Manage buttons and the dialog are named after it, and the key field
//             after `${key} API Key` (its `label`).
//   rejected  the label passed to InvalidApiKeyError for the provider in
//             backend/src/lib/llm/providers.ts ("The <rejected> API key was rejected.").
//             Read from the AI SDK layer; the Pi layer must reproduce it (plan phase 5).
//   group, model  MODELS in packages/client/src/modelCatalog.ts for direct providers.
//   router    xAI and OpenRouter list only the models saved under the key
//             (RouterSettingsSection: a combobox named `${models} models`, a
//             `Remove ${id}` button per saved id). Their picker row is
//             routerModelOptions(): label from modelDisplayName(id), group from
//             the model's maker, and the source ("xAI", "OpenRouter") shown
//             beside the name, which is why the row is matched by a pattern.
//   confirmed whether this provider has been run end to end through this suite.
//             Only OpenAI has. The others are read from code, never run here.
export const PROVIDERS = {
  openai: {
    key: "OpenAI", rejected: "OpenAI", group: "OpenAI", model: "GPT-6 Luna",
    fakeKey: "sk-proj-not-a-real-key-0000000000000000000000000000", confirmed: true,
  },
  anthropic: {
    key: "Anthropic (Claude)", rejected: "Claude", group: "Anthropic", model: "Claude Sonnet 5.5",
    fakeKey: "sk-ant-api03-not-a-real-key-00000000000000000000000000", confirmed: false,
  },
  google: {
    key: "Google (Gemini)", rejected: "Gemini", group: "Google", model: "Gemini 3.8 Flash",
    fakeKey: "AIzaSyNotARealKey0000000000000000000000", confirmed: false,
  },
  mistral: {
    key: "Mistral AI", rejected: "Mistral", group: "Mistral AI", model: "Mistral Medium 3.5",
    fakeKey: "not-a-real-mistral-key-000000000000", confirmed: false,
  },
  xai: {
    key: "xAI", rejected: "xAI", group: "xAI", model: "Grok 4.3",
    router: { models: "xAI", id: "grok-4.3", source: "xAI" },
    fakeKey: "xai-not-a-real-key-00000000000000000000000000000000", confirmed: false,
  },
  openrouter: {
    key: "OpenRouter", rejected: "OpenRouter", group: "Anthropic", model: "Claude Sonnet 4.5",
    router: { models: "OpenRouter", id: "anthropic/claude-sonnet-4.5", source: "OpenRouter" },
    fakeKey: "sk-or-v1-not-a-real-key-000000000000000000000000000000", confirmed: false,
  },
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The provider, model and key the environment asks for. The key is returned
 * as `secret`, for typing into Settings only; never print it.
 */
export function liveProviderFromEnv(env = process.env) {
  const id = env.MIKE_E2E_PROVIDER || "openai";
  const entry = PROVIDERS[id];
  if (!entry) throw new Error(`MIKE_E2E_PROVIDER must be one of: ${Object.keys(PROVIDERS).join(", ")}`);
  const key = env.MIKE_E2E_PROVIDER_KEY || (id === "openai" ? env.MIKE_E2E_OPENAI_KEY : undefined);
  const model = env.MIKE_E2E_MODEL || (id === "openai" && env.MIKE_E2E_OPENAI_MODEL) || entry.model;
  const router = entry.router && { ...entry.router, id: env.MIKE_E2E_ROUTER_MODEL || entry.router.id };
  return {
    id,
    ...entry,
    router,
    // The provider's key. `key` stays the provider's name in Settings.
    secret: key,
    model,
    group: env.MIKE_E2E_MODEL_GROUP || entry.group,
    // A router's row also shows its source after the name.
    pickName: router ? new RegExp(`^${escape(model)}(?:\\s*${escape(router.source)})?$`) : model,
  };
}

const deadline = { timeout: 90_000 };

/**
 * Save (or replace) the provider's key in Settings → API Keys, as a user
 * would. For a router, also add the model to use under it. The field is
 * masked once the key is saved.
 */
export async function saveProviderKey(page, origin, provider, value) {
  await page.goto(`${origin}/settings/byok`);
  const manage = page.getByRole("button", { name: `Manage ${provider.key}`, exact: true });
  const add = page.getByRole("button", { name: `Add ${provider.key}`, exact: true });
  await manage.or(add).first().waitFor(deadline);
  const dialog = page.getByRole("dialog", { name: provider.key, exact: true });
  if (await manage.isVisible()) {
    await manage.click();
    await dialog.getByRole("button", { name: "Clear", exact: true }).click();
    await add.waitFor(deadline);
  }
  await add.click();
  await dialog.getByRole("textbox", { name: `${provider.key} API Key` }).fill(value);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await dialog.getByRole("button", { name: "Clear", exact: true }).waitFor(deadline);
  if (provider.router) {
    const saved = dialog.getByRole("button", { name: `Remove ${provider.router.id}`, exact: true });
    const field = dialog.getByRole("combobox", { name: `${provider.router.models} models`, exact: true });
    await saved.or(field).first().waitFor(deadline);
    if (!(await saved.isVisible())) {
      await field.fill(provider.router.id);
      await field.press("Enter");
      await saved.waitFor(deadline);
    }
  }
  return dialog;
}

/** The provider's rejected-key message, as the conversation shows it. */
export function rejectedKeyMessage(provider) {
  return new RegExp(`The ${escape(provider.rejected)} API key was rejected\\.`);
}
