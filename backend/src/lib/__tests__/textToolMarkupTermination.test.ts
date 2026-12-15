import { spawn } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Replies from a tolerant local model must always come back. A filter that
// stops making progress loops synchronously, which a Vitest timeout cannot
// interrupt, so each scenario runs in a child process that is killed if it
// does not finish. The fixture prints the visible text it got back.
const backendRoot = path.resolve(__dirname, "../../..");
const fixture = path.join(__dirname, "textToolMarkup.fixture.ts");
// Loading TypeScript through tsx on a cold runner takes several seconds; a
// healthy scenario then finishes in milliseconds.
const KILL_AFTER_MS = 20_000;

function runScenario(
    name: string,
): Promise<{ killed: boolean; code: number | null; stdout: string }> {
    return new Promise((resolve) => {
        const child = spawn(
            process.execPath,
            [
                "--import",
                path.join(backendRoot, "node_modules/tsx/dist/loader.mjs"),
                fixture,
                name,
            ],
            { cwd: backendRoot, stdio: ["ignore", "pipe", "inherit"] },
        );
        let stdout = "";
        let killed = false;
        child.stdout.on("data", (chunk) => (stdout += chunk));
        const timer = setTimeout(() => {
            killed = true;
            child.kill("SIGKILL");
        }, KILL_AFTER_MS);
        child.on("exit", (code) => {
            clearTimeout(timer);
            resolve({ killed, code, stdout });
        });
    });
}

describe("TextToolMarkupFilter terminates on text that only looks like markup", () => {
    it.concurrent.each([
        ["filter-leading-tag", ["<b>Summary</b>", ""]],
        ["filter-leading-lt", ["< 5", ""]],
        ["filter-split-chunk", ["See the ", "<table> below", ""]],
        ["filter-lone-lt-chunk", ["", "<b>", " text <i>", ""]],
        ["middleware-generate", "<b>Summary</b>"],
        ["middleware-stream-tools", "< 5 days"],
        ["middleware-stream-text", "See the <table> below"],
    ])(
        "%s",
        async (name, expected) => {
            const result = await runScenario(name);
            expect(result.killed, `${name} did not finish`).toBe(false);
            expect(result.code).toBe(0);
            expect(JSON.parse(result.stdout)).toEqual(expected);
        },
        KILL_AFTER_MS + 10_000,
    );
});
