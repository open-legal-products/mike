// Account / data deletion (destructive — exact call args + ordering preserved).
//
// Application service invoked by the user HTTP entrypoint. The userDataCleanup helpers + auth-admin deleteUser call are
// invoked with identical args and ordering.
import { deliverDbJobs } from "../../lib/dbq/enqueue";
import { dbJobsEnabled } from "../../lib/dbq/runner";
import {
    deleteUserAccountData,
    listOrgsBlockingAccountDeletion,
    type AccountDeletionOrgBlocker,
} from "./dataCleanup";
import { withKind, type ErrorKind } from "../../lib/appError";
import { reportError } from "../../lib/observability/sentry";
import { authDriver } from "../../lib/auth/driver";
import type { AdminAuth, RequestAuth } from "../../lib/auth/types";
import type { Db } from "../../lib/supabase";
import { requestsActAsUser } from "../../lib/requestAccessMode";

/**
 * The failure as the route's sendInternalError should report it: its kind
 * names the flow that broke, the thrown value (an Error or a PostgREST
 * object) stays the cause so its code still extracts. Nothing is logged
 * here — the route logs the same object once, with the request id.
 */
function deletionFailure(kind: ErrorKind, message: string, cause: unknown): Error {
    return withKind(cause, kind, message);
}

/** Explain which organizations need an owner before account deletion. */
export function describeAccountDeletionBlockers(
    blockers: AccountDeletionOrgBlocker[],
): string {
    const named = (reason: AccountDeletionOrgBlocker["reason"]) =>
        blockers
            .filter((blocker) => blocker.reason === reason)
            .map((blocker) => blocker.name)
            .join(", ");
    const sentences: string[] = [];
    const withMembers = named("members");
    if (withMembers)
        sentences.push(
            `You are the only owner of ${withMembers}. Make another member an owner, or delete the organization, before deleting your account.`,
        );
    const withContent = named("content");
    if (withContent)
        sentences.push(
            `You are the only owner of ${withContent}, and must appoint another owner or explicitly delete the organization before deleting your account.`,
        );
    return sentences.join(" ");
}
export async function deleteUserAccount(
    db: Db,
    accounts: Pick<AdminAuth, "deleteUser" | "deletionRequests">,
    sessions: Pick<RequestAuth, "endSessions">,
    userId: string,
    userEmail: string | undefined,
    token: string | undefined,
): Promise<
    | { ok: true }
    | {
          ok: false;
          kind: "org_successor_required";
          blockers: AccountDeletionOrgBlocker[];
          error?: undefined;
      }
    | { ok: false; kind?: undefined; error: unknown }
> {
    try {
        // ORGANIZATIONS FIRST. An account that is the only owner of an
        // team organization cannot be deleted, even when it is empty:
        // promoting an arbitrary successor hands a firm's matters to whoever
        // joined first (and silently clears their `deny` overrides), while
        // removing the member outright is refused by the last-owner guard
        // (org_members_protect_last_owner), and would otherwise leave the
        // organization memberless, invisible and undeletable. Answer 409 and let the user
        // choose a successor. This check runs BEFORE the enqueue so nothing
        // is scheduled, revoked, or destroyed.
        const blockers = await listOrgsBlockingAccountDeletion(db, userId);
        if (blockers.length > 0)
            return { ok: false, kind: "org_successor_required", blockers };

        // Queue insertion, organization handover, membership removal and the
        // authentication fence commit together. No accepted request leaves a
        // usable account waiting for a background worker.
        // The built-in sign-in also records who asked, which the worker reads
        // before it deletes anything. A request acting as its user has no
        // login to the accounts for that, and asks as the user.
        const asBuiltinUser = !accounts.deletionRequests && requestsActAsUser() && authDriver() === "builtin";
        const { data: jobId, error: requestError } = await (accounts.deletionRequests
            ? accounts.deletionRequests.record(userId)
            : asBuiltinUser
              ? db.rpc("auth_request_own_deletion")
              : db.rpc("request_account_deletion", {
                    p_user_id: userId,
                    p_user_email: userEmail ?? null,
                }));
        if (requestError) {
            if (requestError.code === "23514") {
                const currentBlockers = await listOrgsBlockingAccountDeletion(db, userId);
                if (currentBlockers.length) return { ok: false, kind: "org_successor_required", blockers: currentBlockers };
            }
            return {
                ok: false,
                error: deletionFailure("account.delete_failed", "request_account_deletion failed", requestError),
            };
        }
        // A request that acts as its user holds no secret key (DB_ACCESS_MODE=
        // user): the queued job is always left to the worker, which deletes
        // the data and the Auth user with its own key.
        if (!dbJobsEnabled() && !requestsActAsUser()) {
            // Shares go by the address on record with the request, as in the
            // worker: the one this HTTP request came with may have been replaced
            // before the deletion was recorded. Since then it cannot be.
            let address: string | null | undefined = userEmail;
            if (accounts.deletionRequests) {
                const request = await accounts.deletionRequests.verify({ userId, jobId: jobId as string });
                if (!request) throw new Error("The deletion just recorded is not on record");
                address = request.email;
            }
            await deleteUserAccountData(db, userId, address);
            const { error } = await accounts.deleteUser(userId);
            if (error)
                return {
                    ok: false,
                    error: deletionFailure("account.delete_failed", "auth user deletion failed", error),
                };
            const completed = await db.from("db_jobs").update({ status: "done", finished_at: new Date().toISOString() }).eq("id", jobId);
            if (completed.error)
                return {
                    ok: false,
                    error: deletionFailure("account.delete_failed", "deletion job completion failed", completed.error),
                };
            return { ok: true };
        }

        // Best-effort session revocation. A failure here only means the
        // token may remain valid at the auth provider, but requireAuth already
        // denies this account using its durable deletion flag.
        if (token) {
            try {
                // In user mode this revokes the caller's own sessions with
                // their token and the publishable key (lib/auth/request.ts).
                await sessions.endSessions(token);
            } catch (signOutErr) {
                // The request succeeded; the revoke that did not is a
                // warning with its own kind, logged once it is reported.
                const failure = deletionFailure(
                    "account.delete_failed",
                    "session revoke after deletion request failed",
                    signOutErr,
                );
                reportError(failure, { level: "warning" });
                console.error("[user/account] session revoke failed", {
                    userId,
                    error: failure,
                });
            }
        }
        // The function above inserted the job, so nothing has delivered it yet:
        // with Redis it would wait up to a minute for the poller. After the
        // revocation, which needs the account the job deletes.
        if (typeof jobId === "string") await deliverDbJobs("account.delete", [jobId]);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("account.delete_failed", "account deletion failed", err),
        };
    }
}
