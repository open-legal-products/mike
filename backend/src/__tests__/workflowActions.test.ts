// What CI runs, and with which permissions, is part of the release: the
// publish workflow pushes the images every Compose install pulls. Two rules
// keep a compromised third-party action from reaching them unreviewed
// (SECURITY.md, "GitHub Actions"):
//
//   1. Every action is referenced by a full commit SHA. A tag can be moved by
//      whoever controls the action's repository; a commit cannot.
//   2. A workflow is read-only by default and grants a write permission to
//      the job that uses it.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const root = path.resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

const workflows = readdirSync(path.join(root, ".github/workflows"))
    .filter(name => /\.ya?ml$/.test(name))
    .map(name => `.github/workflows/${name}`);
const compositeActions = readdirSync(path.join(root, ".github/actions"), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => `.github/actions/${entry.name}/action.yml`);

type Permissions = string | Record<string, string> | undefined;

function grantsWrite(permissions: Permissions): boolean {
    if (permissions === undefined) return false;
    if (typeof permissions === "string") return permissions !== "read-all";
    return Object.values(permissions).includes("write");
}

describe("actions are referenced by commit", () => {
    // `uses: owner/repo[/path]@<40 hex> # vX.Y.Z`, or a local `./path`.
    const pinned = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}\s+#\s+v\d+(?:\.\d+){0,2}$/;

    it.each([...workflows, ...compositeActions])("%s", file => {
        const references = [...read(file).matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)].map(match => match[1]);
        const unpinned = references.filter(reference => !reference.startsWith("./") && !pinned.test(reference));
        expect(unpinned, "pin each to the commit its release tag points at, with `# vX.Y.Z` after it").toEqual([]);
    });

    it("finds the references it is meant to check", () => {
        const count = [...workflows, ...compositeActions]
            .reduce((total, file) => total + [...read(file).matchAll(/^\s*(?:-\s+)?uses:/gm)].length, 0);
        expect(count).toBeGreaterThan(40);
        // Every `uses` key the YAML parser sees is one the line scan saw.
        for (const file of workflows) {
            const jobs = parseYaml(read(file)).jobs as Record<string, { uses?: string; steps?: { uses?: string }[] }>;
            const parsed = Object.values(jobs).flatMap(job => [job.uses, ...(job.steps ?? []).map(step => step.uses)]).filter(Boolean);
            expect([...read(file).matchAll(/^\s*(?:-\s+)?uses:/gm)].length, file).toBe(parsed.length);
        }
    });
});

describe("workflow permissions", () => {
    it.each(workflows)("%s is read-only unless a job asks for more", file => {
        const workflow = parseYaml(read(file)) as { permissions?: Permissions };
        expect(workflow.permissions, "declare top-level permissions").toBeDefined();
        expect(grantsWrite(workflow.permissions)).toBe(false);
    });

    it("gives registry write access only to the jobs that push or tag images", () => {
        const workflow = parseYaml(read(".github/workflows/publish-images.yml")) as {
            jobs: Record<string, { permissions?: Record<string, string> }>;
        };
        const permissions = Object.fromEntries(
            Object.entries(workflow.jobs).map(([name, job]) => [name, job.permissions]),
        );
        expect(permissions).toEqual({
            identity: { contents: "read", packages: "read" },
            build: { contents: "read", packages: "write" },
            publish: { contents: "read", packages: "write" },
        });
    });

    it("looks saved builds up with a pull-only registry token outside publication", () => {
        const script = read("scripts/publish-images.mjs");
        expect(script).toContain("const write = command === 'publish';");
        expect(script).toContain("this.actions = write ? 'pull,push' : 'pull';");
    });
});
