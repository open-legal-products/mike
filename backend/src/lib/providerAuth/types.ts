/**
 * "Use my CLI account": instead of an API key, a provider can run on the
 * official Claude Code, Codex or Gemini command-line tool that the person has
 * already signed in to with their own account. Mike never sees, copies or
 * refreshes their tokens: the CLI owns the login, Mike only starts it.
 *
 * A connected provider is stored in the normal encrypted key table with this
 * marker as its "key", so the existing enable/disable/remove flows still work.
 */

export const CLI_ACCOUNT_PROVIDERS = ["claude", "gemini", "openai"] as const;

export type CliAccountProvider = (typeof CLI_ACCOUNT_PROVIDERS)[number];

export const CLI_ACCOUNT_MARKER = "mike-cli-account-v1";

export type CliAuthType = "subscription" | "api_key" | "unknown";

export function isCliAccountProvider(value: string): value is CliAccountProvider {
    return (CLI_ACCOUNT_PROVIDERS as readonly string[]).includes(value);
}

export function isCliAccountMarker(value: string | null | undefined): boolean {
    return typeof value === "string" && value.trim() === CLI_ACCOUNT_MARKER;
}

/** What each provider's command-line tool is called and how a person installs it. */
export const CLI_ACCOUNT_INFO: Record<
    CliAccountProvider,
    { command: string; product: string; install: string; loginHint: string }
> = {
    claude: {
        command: "claude",
        product: "Claude Code (Claude Pro / Max)",
        install: "npm install -g @anthropic-ai/claude-code",
        loginHint: "claude auth login",
    },
    openai: {
        command: "codex",
        product: "Codex (ChatGPT Plus / Pro)",
        install: "npm install -g @openai/codex",
        loginHint: "codex login",
    },
    gemini: {
        command: "gemini",
        product: "Gemini CLI (Google account)",
        install: "npm install -g @google/gemini-cli",
        loginHint: "gemini   (choose “Login with Google”)",
    },
};

export type CliAccountCapabilities = {
    chat: true;
    tools: false;
    webSearch: false;
    memoryCuration: false;
};

export const CLI_ACCOUNT_CAPABILITIES: CliAccountCapabilities = {
    chat: true,
    tools: false,
    webSearch: false,
    memoryCuration: false,
};

export type CliAccountStatus = {
    provider: CliAccountProvider;
    command: string;
    product: string;
    installed: boolean;
    loggedIn: boolean;
    /** Whether the CLI's active login is a subscription account or an API key. */
    authType: CliAuthType;
    /** Account or plan the CLI reports, when it says so. */
    account: string | null;
    /** Name of an inherited API-key env var ignored in CLI mode, if any. */
    inheritedApiKeyEnv: string | null;
    detail: string | null;
    install: string;
    loginHint: string;
    /** Whether this provider can be signed in from inside Mike. */
    canStartLogin: boolean;
    capabilities: CliAccountCapabilities;
};
