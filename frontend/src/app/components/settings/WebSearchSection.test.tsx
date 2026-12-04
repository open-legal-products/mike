import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWebSearchSettings,
  updateWebSearchSettings,
} from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { WebSearchSection } from "./WebSearchSection";

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
  getWebSearchSettings: vi.fn(),
  updateWebSearchSettings: vi.fn(),
}));

vi.mock("@/app/lib/userFacingError", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/app/lib/userFacingError")>()),
  notifyError: vi.fn(),
}));

const keys = vi.hoisted(() => ({ configured: ["claude"] as string[] }));

vi.mock("@/app/contexts/UserProfileContext", () => ({
  useUserProfile: () => ({
    profile: {
      apiKeys: Object.fromEntries(
        ["claude", "openai", "openrouter", "brave", "tavily", "deepseek"].map((provider) => [
          provider,
          {
            configured: keys.configured.includes(provider),
            enabled: true,
            source: null,
          },
        ]),
      ),
    },
    updateApiKey: vi.fn(),
  }),
}));

const OFF = {
  enabled: false,
  claude: "provider",
  openai: "provider",
  other: "off",
} as const;

const toggle = () => screen.getByRole("switch", { name: "Enable web search" });

const trigger = (name: string) => screen.getByRole("button", { name });

describe("WebSearchSection", () => {
  beforeEach(() => {
    keys.configured = ["claude"];
    vi.mocked(updateWebSearchSettings).mockReset();
    vi.mocked(notifyError).mockReset();
    vi.mocked(getWebSearchSettings).mockResolvedValue(OFF);
  });

  it("offers a choice for each kind of model the user has set up", async () => {
    vi.mocked(updateWebSearchSettings).mockResolvedValue({ ...OFF, enabled: true });
    render(<WebSearchSection />);
    await waitFor(() => expect(toggle()).toHaveAttribute("aria-checked", "false"));

    fireEvent.click(toggle());

    expect(updateWebSearchSettings).toHaveBeenCalledWith({ enabled: true });
    expect(trigger("Claude models")).toHaveTextContent("Anthropic Search");
    expect(trigger("Other models")).toHaveTextContent("Off");
    expect(screen.queryByRole("button", { name: "OpenAI models" })).toBeNull();
    expect(screen.queryByLabelText("Brave Search API Key")).toBeNull();
  });

  it("asks for a key for each search service chosen", async () => {
    vi.mocked(getWebSearchSettings).mockResolvedValue({
      ...OFF,
      enabled: true,
      claude: "brave",
      other: "tavily",
    });
    render(<WebSearchSection />);

    expect(await screen.findByLabelText("Brave Search API Key")).toBeInTheDocument();
    expect(screen.getByLabelText("Tavily API Key")).toBeInTheDocument();
    expect(screen.queryByLabelText("DeepSeek API Key")).toBeNull();
    expect(trigger("Other models")).toHaveTextContent("Tavily");
  });

  it("puts the switch back and raises a notice when the save fails", async () => {
    const failure = new Error("boom");
    vi.mocked(updateWebSearchSettings).mockRejectedValue(failure);
    render(<WebSearchSection />);
    await waitFor(() => expect(toggle()).toBeInTheDocument());

    fireEvent.click(toggle());

    await waitFor(() =>
      expect(notifyError).toHaveBeenCalledWith(failure, expect.anything()),
    );
    expect(toggle()).toHaveAttribute("aria-checked", "false");
  });
});

describe("WebSearchSection on the desktop app", () => {
  const DESKTOP_CHOICES = {
    claude: ["provider", "duckduckgo", "brave", "tavily", "deepseek", "off"],
    openai: ["provider", "duckduckgo", "brave", "tavily", "deepseek", "off"],
    openrouter: ["provider", "duckduckgo", "brave", "tavily", "deepseek", "off"],
    other: ["duckduckgo", "brave", "tavily", "deepseek", "off"],
  } as const;
  const DESKTOP = {
    enabled: true,
    claude: "provider",
    openai: "provider",
    openrouter: "provider",
    other: "duckduckgo",
    choices: DESKTOP_CHOICES,
  } as never;

  beforeEach(() => {
    keys.configured = ["claude"];
    vi.mocked(updateWebSearchSettings).mockReset();
    vi.mocked(getWebSearchSettings).mockResolvedValue(DESKTOP);
  });

  it("uses the provider's own search by default, and DuckDuckGo for other models", async () => {
    render(<WebSearchSection />);

    expect(await screen.findByRole("button", { name: "Claude models" })).toHaveTextContent(
      "Anthropic Search",
    );
    expect(toggle()).toHaveAttribute("aria-checked", "true");
    expect(trigger("Other models")).toHaveTextContent("DuckDuckGo");
    expect(screen.queryByLabelText(/API Key/)).toBeNull();

    const options = await menuOf("Claude models");
    expect(options).toHaveLength(6);
    expect(options[0]).toContain("Anthropic Search");
    expect(
      screen.getByText("Anthropic runs the search. Billed to your Claude API key."),
    ).toBeInTheDocument();
    expect(options[1]).toContain("DuckDuckGo");
  });

  it("offers OpenRouter's own search for OpenRouter models once its key is set up", async () => {
    keys.configured = ["claude", "openai", "openrouter"];
    render(<WebSearchSection />);

    expect(await screen.findByRole("button", { name: "OpenRouter models" })).toHaveTextContent(
      "OpenRouter Search",
    );
    expect(trigger("OpenAI models")).toHaveTextContent("OpenAI Search");
    const options = await menuOf("OpenRouter models");
    expect(options[0]).toContain("OpenRouter Search");
    expect(
      screen.getByText("OpenRouter runs the search. Billed to your OpenRouter API key."),
    ).toBeInTheDocument();
  });

  it("does not list OpenRouter models without an OpenRouter key", async () => {
    render(<WebSearchSection />);

    await screen.findByRole("button", { name: "Claude models" });
    expect(screen.queryByRole("button", { name: "OpenRouter models" })).toBeNull();
  });

  it("saves a change to the OpenRouter models' search", async () => {
    keys.configured = ["openrouter"];
    vi.mocked(updateWebSearchSettings).mockResolvedValue({
      ...(DESKTOP as object),
      openrouter: "duckduckgo",
    } as never);
    render(<WebSearchSection />);
    await screen.findByRole("button", { name: "OpenRouter models" });

    await menuOf("OpenRouter models");
    fireEvent.click(screen.getByRole("menuitemradio", { name: /DuckDuckGo/ }));

    expect(updateWebSearchSettings).toHaveBeenCalledWith({ openrouter: "duckduckgo" });
    await waitFor(() => expect(trigger("OpenRouter models")).toHaveTextContent("DuckDuckGo"));
  });

  it("still asks for a key when a keyed service is chosen", async () => {
    vi.mocked(getWebSearchSettings).mockResolvedValue({
      ...(DESKTOP as object),
      other: "brave",
    } as never);
    render(<WebSearchSection />);

    expect(await screen.findByLabelText("Brave Search API Key")).toBeInTheDocument();
    expect(trigger("Claude models")).toHaveTextContent("Anthropic Search");
  });
});

describe("WebSearchSection on a web deployment", () => {
  beforeEach(() => {
    vi.mocked(getWebSearchSettings).mockResolvedValue({ ...OFF, enabled: true });
  });

  it("has no OpenRouter row even with an OpenRouter key, and no DuckDuckGo", async () => {
    keys.configured = ["claude", "openrouter"];
    render(<WebSearchSection />);

    expect(await screen.findByRole("button", { name: "Claude models" })).toHaveTextContent(
      "Anthropic Search",
    );
    expect(screen.queryByRole("button", { name: "OpenRouter models" })).toBeNull();
    const options = await menuOf("Other models");
    expect(options.join(" ")).not.toContain("DuckDuckGo");
    expect(options.join(" ")).not.toContain("OpenRouter Search");
  });
});

async function menuOf(name: string) {
  fireEvent(
    trigger(name),
    new MouseEvent("pointerdown", { bubbles: true, cancelable: true }),
  );
  return (await screen.findAllByRole("menuitemradio")).map(
    (option) => option.textContent,
  );
}
