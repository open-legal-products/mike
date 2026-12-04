import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { Db } from "../../lib/supabase";
import { beginDesktopChatTurn, recoverDesktopChatTurns } from "./chat.desktopJournal";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
    const root = await mkdtemp(path.join(tmpdir(), "Mike recovery "));
    roots.push(root);
    return root;
}

function reservation() {
    return { id: randomUUID(), chatId: randomUUID(), inputMessageId: randomUUID(), authorUserId: randomUUID() };
}

function reservedRow(r: ReturnType<typeof reservation>) {
    return {
        id: r.id, chat_id: r.chatId, role: "assistant", author_user_id: r.authorUserId,
        memory_input_message_id: r.inputMessageId, content: null, citations: null,
    };
}

type Row = Record<string, unknown>;
function database(rows: Row[], writes: Row[]) {
    return {
        from(table: string) {
            expect(table).toBe("chat_messages");
            return {
                update(patch: Row) {
                    const filters: [string, unknown][] = [];
                    return {
                        eq(field: string, value: unknown) {
                            filters.push([field, value]);
                            return this;
                        },
                        async is(field: string, value: unknown) {
                            filters.push([field, value]);
                            for (const row of rows) {
                                if (filters.every(([key, expected]) => row[key] === expected)) {
                                    Object.assign(row, patch);
                                    writes.push(patch);
                                }
                            }
                            return { error: null };
                        },
                    };
                },
            };
        },
    } as unknown as Db;
}

const answer = [{ type: "content", text: "Check section 4." }];
const citations = [{ docId: "source", page: 2 }];

it("restores a Pi-checkpointed terminal response exactly once to its original reservation", async () => {
    const root = await workspace();
    const r = reservation();
    const writer = await beginDesktopChatTurn(root, r);
    await writer.save(async () => new Error("database restarting"), answer, citations);
    await writer.finish();
    const row = reservedRow(r);
    const writes: Row[] = [];
    const db = database([row], writes);
    await recoverDesktopChatTurns(db, root);
    await recoverDesktopChatTurns(db, root);
    expect(writes).toEqual([{ content: answer, citations }]);
    expect(row.content).toEqual(answer);
    expect(row.citations).toEqual(citations);
    expect(await readdir(root)).toEqual([]);
});

it.each(["before generation", "before database update"])("recovers after process exit %s", async (stage) => {
    const root = await workspace();
    const r = reservation();
    const script = `
        const { beginDesktopChatTurn } = require("./src/modules/chat/chat.desktopJournal.ts");
        beginDesktopChatTurn(process.argv[1], JSON.parse(process.argv[2])).then(writer => {
            if (process.argv[3] === "before generation") process.exit(0);
            return writer.save(async () => process.exit(0), JSON.parse(process.argv[4]), JSON.parse(process.argv[5]), new AbortController().signal);
        }).catch(() => process.exit(1));
    `;
    await promisify(execFile)(process.execPath, [
        "--import", "tsx", "-e", script, root, JSON.stringify(r), stage, JSON.stringify(answer), JSON.stringify(citations),
    ], {
        cwd: path.resolve(__dirname, "../../.."),
    });
    const row = reservedRow(r);
    await recoverDesktopChatTurns(database([row], []), root);
    if (stage === "before generation") {
        expect(row.content).toEqual([{ type: "error", message: expect.stringContaining("closed"), safe_to_display: true }]);
    } else {
        expect(row.content).toEqual(answer);
        expect(row.citations).toEqual(citations);
    }
});

it("preserves edits, deletions, input associations and chat ownership during recovery", async () => {
    const root = await workspace();
    for (const change of [
        { role: "user" }, { content: "finished" }, { author_user_id: randomUUID() },
        { chat_id: randomUUID() }, { memory_input_message_id: randomUUID() }, { id: randomUUID() },
    ]) {
        const r = reservation();
        const writer = await beginDesktopChatTurn(root, r);
        await writer.save(async () => new Error("failed to save"), answer, citations);
        await writer.finish();
        const writes: Row[] = [];
        await recoverDesktopChatTurns(database([{ ...reservedRow(r), ...change }], writes), root);
        expect(writes).toEqual([]);
    }
    expect(await readdir(root)).toEqual([]);
});

it("removes the journal and its copy of the answer after normal database persistence", async () => {
    const root = await workspace();
    const writer = await beginDesktopChatTurn(root, reservation());
    expect(await writer.save(async () => null, answer, citations)).toBeNull();
    await writer.finish();
    expect(await readdir(root)).toEqual([]);
});
