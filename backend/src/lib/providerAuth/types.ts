/**
 * "Use my CLI account" (Claude Code): instead of an Anthropic API key, Mike
 * runs the official `claude` command-line tool that the person has already
 * signed in to with their Claude subscription. Mike never sees, copies or
 * refreshes their credentials: the CLI owns the login, Mike only invokes it.
 *
 * Built-in Claude CLI tools and external MCP servers are explicitly disabled;
 * Mike's own tools (documents, redlining, web search, tabular reviews,
 * playbooks, citations, memory curation) run through Mike's structured tool
 * loop inside Mike's own backend.
 */

export const CLI_ACCOUNT_PROVIDERS = ["claude"] as const;

export type CliAccountProvider = (typeof CLI_ACCOUNT_PROVIDERS)[number];

export const CLI_ACCOUNT_MARKER = "mike-cli-account-v1";

export type CliAuthType = "subscription" | "api_key" | "unknown";

export function isCliAccountProvider(value: string): value is CliAccountProvider {
    return (CLI_ACCOUNT_PROVIDERS as readonly string[]).includes(value);
}

export function isCliAccountMarker(value: string | null | undefined): boolean {
    return typeof value === "string" && value.trim() === CLI_ACCOUNT_MARKER;
}

/** What Claude's command-line tool is called and how a person installs it. */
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
};

export type CliAccountCapabilities = {
    chat: true;
    tools: true;
    webSearch: true;
    memoryCuration: true;
};

export const CLI_ACCOUNT_CAPABILITIES: CliAccountCapabilities = {
    chat: true,
    tools: true,
    webSearch: true,
    memoryCuration: true,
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
