/**
 * One scenario through both database access modes, for the suites that prove
 * a service function answers the same either way (docs/backend-architecture.md,
 * "Database access mode").
 *
 *   service  the deployment's own handle, DB_ACCESS_MODE unset
 *   user     the acting user's handle, DB_ACCESS_MODE=user
 *
 * Each path gets its own seeded rows, so what one writes cannot change what
 * the other finds. Ids and times differ between seeds and are masked by order
 * of appearance before the two outcomes are compared.
 */
import { expect } from "vitest";
import type { Db } from "../../lib/supabase";
import type { RlsStack, RlsUser } from "./rlsStack";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?/g;

type Outcome = { answer: unknown; state: unknown };

/** `value` with every id named by where it first appears, and every time alike. */
function masked(value: unknown, known: Record<string, string>): unknown {
    const seen = new Map<string, string>(Object.entries(known).map(([name, id]) => [id.toLowerCase(), `<${name}>`]));
    const text = JSON.stringify(value ?? null, (_key, item: unknown) =>
        item instanceof Error ? { thrown: item.name, message: item.message, ...(item as object) } : item,
    );
    return JSON.parse(
        text
            .replace(UUID, (id) => {
                const key = id.toLowerCase();
                if (!seen.has(key)) seen.set(key, `<id ${seen.size - Object.keys(known).length + 1}>`);
                return seen.get(key)!;
            })
            .replace(TIME, "<time>"),
    );
}

async function inMode<T>(mode: "service" | "user", run: () => Promise<T>): Promise<T> {
    const saved = process.env.DB_ACCESS_MODE;
    if (mode === "user") process.env.DB_ACCESS_MODE = "user";
    else delete process.env.DB_ACCESS_MODE;
    try {
        return await run();
    } finally {
        if (saved === undefined) delete process.env.DB_ACCESS_MODE;
        else process.env.DB_ACCESS_MODE = saved;
    }
}

export type ParityScenario<Seed> = {
    /** Who acts. Their handle is the user path's. */
    actor: RlsUser;
    /** Rows for one path, made with the privileged handle. */
    seed: () => Promise<Seed>;
    /** The service call under test. A throw is an answer too. */
    act: (db: Db, seeded: Seed) => Promise<unknown>;
    /** What the call left behind, read with the privileged handle. */
    state?: (seeded: Seed) => Promise<unknown>;
    /** Ids that are the same on both paths (users, organizations), by name. */
    known?: Record<string, string>;
};

/** The scenario's outcome on each path, masked. */
export async function inBothModes<Seed>(
    stack: RlsStack,
    scenario: ParityScenario<Seed>,
): Promise<{ service: Outcome; user: Outcome; trusted: Outcome | null }> {
    const run = async (mode: "service" | "user", db: Db): Promise<Outcome> => {
        const seeded = await scenario.seed();
        const answer = await inMode(mode, () => scenario.act(db, seeded)).catch((error: unknown) => ({
            thrown: error instanceof Error ? error.name : typeof error,
            message: (error as { message?: unknown } | null)?.message ?? String(error),
            status: (error as { status?: unknown } | null)?.status,
            code: (error as { code?: unknown } | null)?.code,
        }));
        const state = scenario.state ? await scenario.state(seeded) : null;
        return masked({ answer, state }, scenario.known ?? {}) as Outcome;
    };
    return {
        service: await run("service", stack.admin),
        user: await run("user", scenario.actor.db),
        // For a call site that still branches on the mode: what the
        // deployment's handle would get from the user-mode code path, which
        // is what service mode answers once the branch is gone.
        trusted: process.env.MODE_PARITY_TRUSTED === "1" ? await run("user", stack.admin) : null,
    };
}

/**
 * Runs the scenario on each path and expects one outcome. Returns it, masked,
 * for the suite to say what the outcome should be.
 */
export async function expectSameInBothModes<Seed>(
    stack: RlsStack,
    scenario: ParityScenario<Seed>,
): Promise<Outcome> {
    const { service, user, trusted } = await inBothModes(stack, scenario);
    expect(user, "as the signed-in user it differs from the deployment's own handle").toEqual(service);
    if (trusted) expect(trusted, "the deployment's handle on the user-mode path differs").toEqual(service);
    return service;
}
