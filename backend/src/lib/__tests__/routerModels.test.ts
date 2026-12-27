import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetModelRegistryCache } from "../llm/registry";
import {
    getUserRouterModels,
    isRouterModelSelected,
    replaceUserRouterModels,
    resolveRequestedModel,
    routerForModelId,
} from "../routerModels";

function queryResult(data: unknown[], error: unknown = null) {
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order"]) {
        query[method] = vi.fn(() => query);
    }
    query.then = (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
    ) => Promise.resolve({ data, error }).then(resolve, reject);
    return query;
}

describe("router model persistence", () => {
    it("returns one router's models in database order", async () => {
        const query = queryResult([
            { model_id: "anthropic/claude-sonnet-4.5" },
            { model_id: " openai/gpt-5.4 " },
            { model_id: null },
        ]);
        const db = {
            from: vi.fn(() => query),
        };

        await expect(
            getUserRouterModels("user-1", "vercel", db as never),
        ).resolves.toEqual([
            "anthropic/claude-sonnet-4.5",
            "openai/gpt-5.4",
        ]);
        expect(db.from).toHaveBeenCalledWith("user_router_models");
        expect(query.eq).toHaveBeenCalledWith("router", "vercel");
        expect(query.order).toHaveBeenCalledWith("sort_order", {
            ascending: true,
        });
    });

    it.each([
        {
            label: "Postgres undefined_table",
            error: {
                code: "42P01",
                message: 'relation "public.user_router_models" does not exist',
            },
        },
        {
            label: "PostgREST missing relation",
            error: {
                code: "PGRST205",
                message:
                    "Could not find the table 'public.user_router_models' in the schema cache",
            },
        },
    ])(
        "returns empty selections when the table is missing ($label)",
        async ({ error }) => {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
            const db = { from: vi.fn(() => queryResult([], error)) };

            await expect(
                getUserRouterModels("user-1", "openrouter", db as never),
            ).resolves.toEqual([]);
            warn.mockRestore();
        },
    );

    it("still surfaces an undefined_table error about a different relation", async () => {
        // 42P01 says "some relation is missing", not "user_router_models is
        // missing" — a policy or view referencing another dropped table raises
        // it too. Swallowing that would report an empty selection for a real
        // schema fault, exactly what the PGRST205 arm already guards against.
        const db = {
            from: vi.fn(() =>
                queryResult([], {
                    code: "42P01",
                    message: 'relation "public.user_profiles" does not exist',
                }),
            ),
        };

        await expect(
            getUserRouterModels("user-1", "openrouter", db as never),
        ).rejects.toMatchObject({ code: "42P01" });
    });

    it("still surfaces unrelated read errors", async () => {
        const db = {
            from: vi.fn(() =>
                queryResult([], { code: "57014", message: "canceled" }),
            ),
        };

        await expect(
            getUserRouterModels("user-1", "openrouter", db as never),
        ).rejects.toMatchObject({ code: "57014" });
    });

    it("uses the atomic router-neutral replacement function", async () => {
        const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
        const db = { rpc };

        await replaceUserRouterModels(
            "user-1",
            "vercel",
            ["openai/gpt-5.4"],
            db as never,
        );

        expect(rpc).toHaveBeenCalledWith("replace_user_router_models", {
            target_user_id: "user-1",
            target_router: "vercel",
            target_model_ids: ["openai/gpt-5.4"],
        });
    });

    it("surfaces database replacement errors", async () => {
        const db = {
            rpc: vi.fn().mockResolvedValue({
                data: null,
                error: new Error("write failed"),
            }),
        };

        await expect(
            replaceUserRouterModels("user-1", "openrouter", [], db as never),
        ).rejects.toThrow("write failed");
    });
});

describe("resolveRequestedModel outside-selection behaviour", () => {
    const db = (rows: { model_id: string }[]) => ({
        from: vi.fn(() => queryResult(rows)),
    });

    it("returns a model that is in the saved selection", async () => {
        await expect(
            resolveRequestedModel(
                "openrouter/allowed/model",
                "gemini-3-flash-preview",
                "user-1",
                db([{ model_id: "allowed/model" }]) as never,
                "throw",
            ),
        ).resolves.toBe("openrouter/allowed/model");
    });

    it("throws an actionable error for an explicitly requested non-member", async () => {
        await expect(
            resolveRequestedModel(
                "vercel/pricy/frontier",
                "gemini-3-flash-preview",
                "user-1",
                db([]) as never,
                "throw",
            ),
        ).rejects.toThrow(
            "Model vercel/pricy/frontier is not in your saved Vercel AI Gateway models — open Vercel AI Gateway in Settings → API Keys and add it under Model Selections.",
        );
    });

    it("still degrades silently for stored preferences", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(
            resolveRequestedModel(
                "openrouter/pricy/frontier",
                "gemini-3-flash-preview",
                "user-1",
                db([]) as never,
            ),
        ).resolves.toBe("gemini-3-flash-preview");
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    describe("on the desktop", () => {
        beforeEach(() => vi.stubEnv("MIKE_DESKTOP_BACKEND", "1"));
        afterEach(() => vi.unstubAllEnvs());

        it("refuses a saved Vercel AI Gateway model as not available, before any lookup", async () => {
            const saved = db([{ model_id: "openai/gpt-5.4" }]);

            await expect(
                resolveRequestedModel(
                    "vercel/openai/gpt-5.4",
                    "",
                    "user-1",
                    saved as never,
                    "throw",
                ),
            ).rejects.toThrow(
                "Vercel AI Gateway models are not available in the desktop app. Select another model.",
            );
            await expect(
                resolveRequestedModel(
                    "vercel/openai/gpt-5.4",
                    "gemini-3-flash-preview",
                    "user-1",
                    saved as never,
                ),
            ).resolves.toBe("gemini-3-flash-preview");
            expect(saved.from).not.toHaveBeenCalled();
        });

        it("still offers every other router's saved models", async () => {
            await expect(
                resolveRequestedModel(
                    "openrouter/openai/gpt-5.4",
                    "",
                    "user-1",
                    db([{ model_id: "openai/gpt-5.4" }]) as never,
                    "throw",
                ),
            ).resolves.toBe("openrouter/openai/gpt-5.4");
        });
    });
});

describe("router slugs", () => {
    it("maps each router prefix to its slug", () => {
        expect(routerForModelId("openrouter/openai/gpt-5.4")).toBe(
            "openrouter",
        );
        expect(routerForModelId("vercel/openai/gpt-5.4")).toBe("vercel");
        expect(routerForModelId("opencode-go/glm-5")).toBe("opencode-go");
        expect(routerForModelId("gemini-3-flash-preview")).toBeNull();
    });

    it("gates each router against its own saved selection", () => {
        const selections = {
            openrouter: ["openai/gpt-5.4"],
            vercel: [],
            "opencode-go": ["glm-5"],
            bedrock: ["us.anthropic.claude-opus-5-5"],
            azure: ["claude-opus-5-5"],
            "azure-foundry": [],
            vertex: [],
            xai: ["grok-4.3"],
            custom: [],
        };

        expect(isRouterModelSelected("xai/grok-4.3", selections)).toBe(true);
        // An Azure OpenAI deployment must not unlock the same name on Foundry.
        expect(
            isRouterModelSelected("azure-foundry/claude-opus-5-5", selections),
        ).toBe(false);
        expect(isRouterModelSelected("custom/grok-4.3", selections)).toBe(
            false,
        );

        expect(
            isRouterModelSelected("opencode-go/glm-5", selections),
        ).toBe(true);
        expect(
            isRouterModelSelected("opencode-go/kimi-k3", selections),
        ).toBe(false);
        expect(
            isRouterModelSelected(
                "bedrock/us.anthropic.claude-opus-5-5",
                selections,
            ),
        ).toBe(true);
        expect(
            isRouterModelSelected("azure/us.anthropic.claude-opus-5-5", selections),
        ).toBe(false);
        // A selection is per-router: the same catalog id saved for one router
        // must not unlock another.
        expect(isRouterModelSelected("vercel/openai/gpt-5.4", selections)).toBe(
            false,
        );
        expect(isRouterModelSelected("gemini-3-flash-preview", selections)).toBe(
            true,
        );
    });

    it("names OpenCode Go in the outside-selection error", async () => {
        const query: Record<string, unknown> = {};
        for (const method of ["select", "eq", "order"]) {
            query[method] = vi.fn(() => query);
        }
        query.then = (resolve: (value: unknown) => unknown) =>
            Promise.resolve({ data: [], error: null }).then(resolve);

        await expect(
            resolveRequestedModel(
                "opencode-go/glm-5",
                "gemini-3-flash-preview",
                "user-1",
                { from: vi.fn(() => query) } as never,
                "throw",
            ),
        ).rejects.toThrow(
            "Model opencode-go/glm-5 is not in your saved OpenCode Go models",
        );
    });
});

// PR #608 regression: the new prefixes (azure/, bedrock/, custom/, …) are
// ordinary names an operator may already use in MIKE_MODEL_CONFIG_JSON.
// providerForModel lets configured models win; router gating must agree, or
// the operator's model is rejected as "not in your saved Azure OpenAI models".
describe("operator-configured models that share a router prefix", () => {
    const original = process.env.MIKE_MODEL_CONFIG_JSON;

    beforeEach(() => {
        process.env.MIKE_MODEL_CONFIG_JSON = JSON.stringify({
            models: [
                {
                    id: "azure/gpt-internal",
                    provider: "openai-compatible",
                    location: "cloud",
                    baseUrl: "https://llm.internal.example/v1",
                },
            ],
        });
        resetModelRegistryCache();
    });

    afterEach(() => {
        if (original === undefined) delete process.env.MIKE_MODEL_CONFIG_JSON;
        else process.env.MIKE_MODEL_CONFIG_JSON = original;
        resetModelRegistryCache();
    });

    it("is not classified as a router model", () => {
        expect(routerForModelId("azure/gpt-internal")).toBeNull();
        expect(routerForModelId("azure/my-deployment")).toBe("azure");
    });
});
