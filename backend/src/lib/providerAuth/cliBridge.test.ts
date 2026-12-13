import { afterEach, describe, expect, it } from "vitest";
import { cliAccountsAllowed, cliPrompt } from "./cliBridge";
import { CLI_ACCOUNT_MARKER, isCliAccountMarker, isCliAccountProvider } from "./types";

describe("cli account marker", () => {
    it("recognises only the exact marker", () => {
        expect(isCliAccountMarker(CLI_ACCOUNT_MARKER)).toBe(true);
        expect(isCliAccountMarker(`  ${CLI_ACCOUNT_MARKER}\n`)).toBe(true);
        expect(isCliAccountMarker("sk-ant-api03-real-key")).toBe(false);
        expect(isCliAccountMarker(null)).toBe(false);
        expect(isCliAccountMarker(undefined)).toBe(false);
    });

    it("supports claude, openai and gemini only", () => {
        expect(isCliAccountProvider("claude")).toBe(true);
        expect(isCliAccountProvider("openai")).toBe(true);
        expect(isCliAccountProvider("gemini")).toBe(true);
        expect(isCliAccountProvider("mistral")).toBe(false);
        expect(isCliAccountProvider("custom")).toBe(false);
    });
});

describe("cliAccountsAllowed", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("is off on a production server unless the operator opts in", () => {
        process.env.NODE_ENV = "production";
        delete process.env.MIKE_DESKTOP_BACKEND;
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
        expect(cliAccountsAllowed()).toBe(false);
        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "true";
        expect(cliAccountsAllowed()).toBe(true);
    });

    it("is on in development and on the desktop", () => {
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
        process.env.NODE_ENV = "development";
        expect(cliAccountsAllowed()).toBe(true);
        process.env.NODE_ENV = "production";
        process.env.MIKE_DESKTOP_BACKEND = "1";
        expect(cliAccountsAllowed()).toBe(true);
    });

    it("can be switched off explicitly", () => {
        process.env.NODE_ENV = "development";
        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "false";
        expect(cliAccountsAllowed()).toBe(false);
    });
});

describe("cliPrompt", () => {
    it("sends a single message without a transcript", () => {
        const prompt = cliPrompt({ systemPrompt: "Be brief.", messages: [{ role: "user", content: "Hi" }] });
        expect(prompt).toContain("Be brief.");
        expect(prompt).toContain("# Message\nHi");
        expect(prompt).not.toContain("# Conversation");
    });

    it("writes a multi-turn conversation as a transcript", () => {
        const prompt = cliPrompt({
            messages: [
                { role: "user", content: "A" },
                { role: "assistant", content: "B" },
                { role: "user", content: "C" },
            ],
        });
        expect(prompt).toContain("User: A\n\nAssistant: B\n\nUser: C");
        expect(prompt).toContain("Reply as the Assistant");
    });

    it("tells the model that tools are unavailable", () => {
        expect(cliPrompt({ messages: [{ role: "user", content: "x" }] })).toMatch(/Tools.*not available/);
    });
});
