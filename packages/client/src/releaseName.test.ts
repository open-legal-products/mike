import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    PLATFORM_COMMIT_VARIABLES,
    readGitHead,
    releaseName,
    resolveBuildIdentity,
} from "./releaseName.cjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const roots: string[] = [];
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A scratch repository root with the given files (path → contents). */
function root(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(path.join(tmpdir(), "mike-release-"));
    roots.push(dir);
    for (const [name, contents] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), contents);
    }
    return dir;
}

/** The release a build with this environment and root reports. */
function release(env: Record<string, string>, dir: string, explicit?: string): string {
    const { version, gitSha } = resolveBuildIdentity(env, dir);
    return releaseName(explicit, version, gitSha);
}

describe("resolveBuildIdentity", () => {
    it("lets an explicit release win over everything", () => {
        const dir = root({ VERSION: "2.1.0\n" });
        expect(release({ MIKE_VERSION: "3.0.0", GIT_SHA: SHA }, dir, "myfork@9.9.9")).toBe(
            "myfork@9.9.9",
        );
    });

    it("prefers the MIKE_VERSION and GIT_SHA arguments to every fallback", () => {
        const dir = root({ VERSION: "2.1.0\n", ".git/HEAD": `${OTHER}\n` });
        expect(
            release({ MIKE_VERSION: "2.2.0-dev.7", GIT_SHA: SHA, VERCEL_GIT_COMMIT_SHA: OTHER }, dir),
        ).toBe("mike@2.2.0-dev.7+0123456789ab");
    });

    it("takes the version from the VERSION file when MIKE_VERSION is not given", () => {
        expect(release({}, root({ VERSION: "2.1.0\n" }))).toBe("mike@2.1.0");
        expect(release({ MIKE_VERSION: "" }, root({ VERSION: "2.1.0\n" }))).toBe("mike@2.1.0");
    });

    it.each(PLATFORM_COMMIT_VARIABLES)("takes the commit from %s", (name) => {
        expect(release({ [name]: SHA }, root({ VERSION: "2.1.0\n" }))).toBe(
            "mike@2.1.0+0123456789ab",
        );
    });

    it("prefers a platform commit to the checkout's HEAD", () => {
        const dir = root({ VERSION: "2.1.0\n", ".git/HEAD": `${OTHER}\n` });
        expect(release({ GITHUB_SHA: SHA }, dir)).toBe("mike@2.1.0+0123456789ab");
    });

    it("reads the checkout's HEAD: detached, a loose ref, a packed ref, a worktree", () => {
        expect(readGitHead(root({ ".git/HEAD": `${SHA}\n` }))).toBe(SHA);
        expect(
            readGitHead(
                root({ ".git/HEAD": "ref: refs/heads/main\n", ".git/refs/heads/main": `${SHA}\n` }),
            ),
        ).toBe(SHA);
        expect(
            readGitHead(
                root({
                    ".git/HEAD": "ref: refs/heads/main\n",
                    ".git/packed-refs": `# pack-refs with: peeled\n${OTHER} refs/heads/other\n${SHA} refs/heads/main\n`,
                }),
            ),
        ).toBe(SHA);
        const main = root({ ".git/refs/heads/feature": `${SHA}\n` });
        const worktree = root({
            ".git": `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`,
        });
        mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
        writeFileSync(path.join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/feature\n");
        writeFileSync(path.join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
        expect(readGitHead(worktree)).toBe(SHA);
        expect(release({}, root({ VERSION: "2.1.0\n", ".git/HEAD": `${SHA}\n` }))).toBe(
            "mike@2.1.0+0123456789ab",
        );
    });

    it("rejects malformed values and moves on to the next source", () => {
        const dir = root({ VERSION: "2.1.0\n" });
        expect(release({ MIKE_VERSION: "latest", GIT_SHA: "main", GITHUB_SHA: SHA }, dir)).toBe(
            "mike@2.1.0+0123456789ab",
        );
        expect(release({ GIT_SHA: "not-a-sha", VERCEL_GIT_COMMIT_SHA: "abc" }, dir)).toBe("mike@2.1.0");
        expect(release({}, root({ VERSION: "2.1.0+build\n" }))).toBe("mike@0.0.0");
        expect(readGitHead(root({ ".git/HEAD": "ref: refs/heads/missing\n" }))).toBe("");
        expect(readGitHead(root({ ".git/HEAD": "garbage\n" }))).toBe("");
    });

    it("reports 0.0.0 with no commit when nothing is available", () => {
        expect(resolveBuildIdentity({}, root())).toEqual({ version: "", gitSha: "" });
        expect(release({}, root())).toBe("mike@0.0.0");
    });

    it("finds this repository's VERSION by default", () => {
        expect(resolveBuildIdentity({}).version).toMatch(/^\d+\.\d+\.\d+/);
    });
});
