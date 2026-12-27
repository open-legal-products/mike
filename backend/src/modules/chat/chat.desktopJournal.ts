// The bundled desktop backend is the sole writer for this installation. Keep
// only in-flight work here. PostgreSQL owns the transcript, sharing and edits.
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { abortable } from "../../lib/abortable";
import { reportError } from "../../lib/observability/sentry";
import type { Db } from "../../lib/supabase";

type Reservation = {
    id: string;
    chatId: string;
    inputMessageId: string;
    authorUserId: string;
};

type JournalRecord = Reservation & { result: string | null };
type Save = (content: unknown, citations: unknown) => Promise<unknown | null>;

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const interrupted = {
    type: "error",
    message: "Mike closed before this response finished. You can continue the conversation.",
    safe_to_display: true,
};

// Load Pi only in the desktop backend; hosted installations take the
// existing database path without initializing a journal or model runtime.
function loadPiDurable() {
    return Promise.all([
        import("@earendil-works/pi-durable"),
        import("@earendil-works/pi-durable/storage/jsonl/node"),
        import("@earendil-works/chord/context"),
    ]);
}

/** Load the journal at startup so the first turn does not wait for it. */
export function preloadDesktopJournal(): Promise<unknown> {
    return loadPiDurable();
}

async function openJournal(directory: string) {
    const [{ createSession, defineDoc }, { openNodeJsonlStorage }, { BACKGROUND_CONTEXT: ctx }] =
        await loadPiDurable();
    const turn = defineDoc<JournalRecord>({
        kind: "mike.desktop.reserved-answer",
        scope: "session",
        version: 1,
        initial: () => ({ id: "", chatId: "", inputMessageId: "", authorUserId: "", result: null }),
        // Only the reservation and its most recent terminal result are useful.
        checkpointWhen: () => true,
    });
    const storage = await openNodeJsonlStorage(directory, ctx, { fsync: true });
    return { session: createSession(storage), turn, ctx };
}

// Retire atomically before unlinking the files. A crash while removing a
// committed journal must not leave a partially deleted store to reopen.
async function retire(directory: string) {
    const retired = directory + ".done";
    await rename(directory, retired);
    await rm(retired, { recursive: true, force: true });
}

function reportJournalFailure(error: unknown) {
    reportError(error, { tags: { component: "chat-stream", stage: "desktop-turn-journal" } });
}

export async function beginDesktopChatTurn(root: string, reservation: Reservation) {
    if (!uuid.test(reservation.id)) throw new Error("Invalid desktop assistant reservation");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = path.join(root, reservation.id);
    await mkdir(directory, { mode: 0o700 });
    const { session, turn, ctx } = await openJournal(directory);
    try {
        await session.commit(async (tx) => {
            Object.assign(await tx.doc(turn), reservation);
        }, ctx);
    } catch (error) {
        await session.close(ctx);
        throw error;
    }
    let keepForRecovery = false;
    return {
        async save(write: Save, content: unknown, citations: unknown, signal?: AbortSignal) {
            keepForRecovery = true;
            const checkpoint = session.commit(async (tx) => {
                const pending = await tx.doc(turn);
                pending.result = JSON.stringify({ content, citations });
            }, ctx).catch(reportJournalFailure);
            // A completed answer is recoverable before the database write.
            // Stop has a deadline; it may persist its partial answer while the
            // local checkpoint is still draining.
            if (!signal) await checkpoint;
            else if (!signal.aborted) await abortable(checkpoint, signal).catch(() => {});
            const error = await write(content, citations);
            if (error) {
                await checkpoint;
            } else {
                keepForRecovery = false;
            }
            return error;
        },
        async finish() {
            try {
                await session.close(ctx);
                if (!keepForRecovery) await retire(directory);
            } catch (error) {
                reportJournalFailure(error);
            }
        },
    };
}

/** Called before the local API accepts requests, never alongside live turns. */
export async function recoverDesktopChatTurns(db: Db, root: string) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = path.join(root, entry.name);
        try {
            if (entry.name.endsWith(".done") && uuid.test(entry.name.slice(0, -5))) {
                await rm(directory, { recursive: true, force: true });
                continue;
            }
            if (!uuid.test(entry.name)) continue;
            const { session, turn, ctx } = await openJournal(directory);
            try {
                const pending = await session.snapshot(turn, ctx);
                if (pending) {
                    if (pending.id !== entry.name) throw new Error("Desktop reservation identity mismatch");
                    const payload = pending.result ? JSON.parse(pending.result) : { content: [interrupted], citations: null };
                    // No upsert: a deleted or edited message stays that way.
                    // The authenticated originator, input and chat must all
                    // still match the empty row reserved by the original turn.
                    const { error } = await db.from("chat_messages")
                        .update({ content: payload.content, citations: payload.citations })
                        .eq("id", pending.id)
                        .eq("chat_id", pending.chatId)
                        .eq("author_user_id", pending.authorUserId)
                        .eq("memory_input_message_id", pending.inputMessageId)
                        .eq("role", "assistant")
                        .is("content", null);
                    if (error) throw error;
                }
            } finally {
                await session.close(ctx);
            }
            await retire(directory);
        } catch (error) {
            // Keep this turn for the next launch if its journal or database
            // is unavailable. Other chats can still recover independently.
            reportJournalFailure(error);
        }
    }
}
