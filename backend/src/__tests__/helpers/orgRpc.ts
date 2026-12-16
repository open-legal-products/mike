// The database's organization membership and invitation functions
// (create_organization, set_org_member_role, create_org_invitation,
// list_org_invitations, change_org_invitation, list_my_org_invitations,
// answer_org_invitation), for tests whose Supabase stand-in is a map of
// tables. Their authorization is pinned by the stack suite
// (rlsOrgs.supabase.test.ts); these stand-ins reproduce the outcomes the
// service layer maps onto results.

type Row = Record<string, unknown>;
type Tables = Record<string, Row[] | undefined>;
type RpcResult =
    | { data: unknown; error: null }
    | { data: null; error: { code: string; message: string } };

const RANK: Record<string, number> = { owner: 3, admin: 2, member: 1 };
const canManage = (actor: unknown, role: unknown) =>
    actor === "owner" || (RANK[String(actor)] ?? 0) > (RANK[String(role)] ?? 0);

const DAY_MS = 24 * 60 * 60 * 1000;
let counter = 0;
const nextId = (prefix: string) => `${prefix}-rpc-${++counter}`;

function liveOrg(tables: Tables, orgId: unknown) {
    return (tables.organizations ?? []).find(
        (org) => org.id === orgId && !org.deleted_at,
    );
}

function roleOf(tables: Tables, orgId: unknown, userId: unknown): string | null {
    if (!liveOrg(tables, orgId)) return null;
    const member = (tables.org_members ?? []).find(
        (row) => row.org_id === orgId && row.user_id === userId,
    );
    return member ? String(member.role) : null;
}

function withInviter(tables: Tables, invitation: Row): Row {
    const inviter = (tables.user_profiles ?? []).find(
        (profile) => profile.user_id === invitation.invited_by,
    );
    return { ...invitation, invited_by_email: inviter?.email ?? null };
}

const ok = (data: unknown): RpcResult => ({ data, error: null });
const fail = (code: string, message: string): RpcResult => ({
    data: null,
    error: { code, message },
});

/**
 * The answer to one of these functions, or `undefined` for any other
 * function so the caller's own `rpc` stub can handle it.
 */
export function orgRpcResult(
    tables: Tables,
    name: string,
    args: Record<string, unknown> | undefined,
): RpcResult | undefined {
    const a = args ?? {};
    switch (name) {
        case "create_organization": {
            const org = {
                id: nextId("org"),
                name: String(a.p_name ?? "").trim(),
                created_by: a.p_actor_id,
                kind: "team",
            };
            (tables.organizations ??= []).push(org);
            (tables.org_members ??= []).push({
                id: nextId("m"),
                org_id: org.id,
                user_id: a.p_actor_id,
                role: "owner",
                created_at: new Date().toISOString(),
            });
            return ok([org]);
        }
        case "set_org_member_role": {
            const actor = roleOf(tables, a.p_org_id, a.p_actor_id);
            if (!actor) return fail("P0002", "Organization not found");
            if (!["owner", "admin"].includes(actor))
                return fail("42501", "Only an organization admin can do that");
            const target = (tables.org_members ?? []).find(
                (row) => row.org_id === a.p_org_id && row.user_id === a.p_target_user_id,
            );
            if (!target) return fail("P0002", "Member not found");
            if (!canManage(actor, target.role) || !canManage(actor, a.p_role))
                return fail("42501", "Only an organization owner can do that");
            target.role = a.p_role;
            target.updated_at = new Date().toISOString();
            return ok([{ ...target }]);
        }
        case "create_org_invitation": {
            const actor = roleOf(tables, a.p_org_id, a.p_actor_id);
            if (!actor) return ok([{ outcome: "not_found", invitation: null }]);
            if (!["owner", "admin"].includes(actor))
                return ok([{ outcome: "forbidden", invitation: null }]);
            if (!canManage(actor, a.p_role))
                return ok([{ outcome: "owner_required", invitation: null }]);
            const email = String(a.p_email ?? "").trim().toLowerCase();
            const profile = (tables.user_profiles ?? []).find(
                (row) => row.email === email,
            );
            if (profile && roleOf(tables, a.p_org_id, profile.user_id))
                return ok([{ outcome: "member_exists", invitation: null }]);
            const invitations = (tables.org_invitations ??= []);
            const live = invitations.find(
                (row) => row.org_id === a.p_org_id && row.email === email && row.status === "pending",
            );
            const expires = new Date(Date.now() + 14 * DAY_MS).toISOString();
            if (live) {
                if (new Date(String(live.expires_at)).getTime() > Date.now())
                    return ok([{ outcome: "pending_exists", invitation: null }]);
                Object.assign(live, { role: a.p_role, invited_by: a.p_actor_id, expires_at: expires });
                return ok([{ outcome: "refreshed", invitation: withInviter(tables, live) }]);
            }
            const row = {
                id: nextId("inv"),
                org_id: a.p_org_id,
                email,
                role: a.p_role,
                invited_by: a.p_actor_id,
                status: "pending",
                expires_at: expires,
                created_at: new Date().toISOString(),
                accepted_at: null,
                declined_at: null,
                cancelled_at: null,
            };
            invitations.push(row);
            return ok([{ outcome: "created", invitation: withInviter(tables, row) }]);
        }
        case "list_org_invitations": {
            const actor = roleOf(tables, a.p_org_id, a.p_actor_id);
            if (!actor || !["owner", "admin"].includes(actor))
                return fail("42501", "Only an organization admin can do that");
            return ok(
                (tables.org_invitations ?? [])
                    .filter((row) => row.org_id === a.p_org_id)
                    .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))
                    .map((row) => withInviter(tables, row)),
            );
        }
        case "change_org_invitation": {
            const actor = roleOf(tables, a.p_org_id, a.p_actor_id);
            if (!actor) return ok([{ outcome: "not_found", invitation: null }]);
            if (!["owner", "admin"].includes(actor))
                return ok([{ outcome: "forbidden", invitation: null }]);
            const row = (tables.org_invitations ?? []).find(
                (inv) => inv.id === a.p_invitation_id && inv.org_id === a.p_org_id,
            );
            if (!row) return ok([{ outcome: "not_found", invitation: null }]);
            if (!canManage(actor, row.role))
                return ok([{ outcome: "owner_required", invitation: null }]);
            if (row.status === "cancelled") return ok([{ outcome: "not_found", invitation: null }]);
            if (row.status !== "pending") return ok([{ outcome: "answered", invitation: null }]);
            if (a.p_action === "cancel") {
                Object.assign(row, { status: "cancelled", cancelled_at: new Date().toISOString() });
                return ok([{ outcome: "cancelled", invitation: withInviter(tables, row) }]);
            }
            row.expires_at = new Date(Date.now() + 14 * DAY_MS).toISOString();
            return ok([{ outcome: "resent", invitation: withInviter(tables, row) }]);
        }
        case "list_my_org_invitations": {
            const email = String(a.p_user_email ?? "").trim().toLowerCase();
            if (!email) return ok([]);
            return ok(
                (tables.org_invitations ?? [])
                    .filter((row) =>
                        row.email === email && row.status === "pending" &&
                        new Date(String(row.expires_at)).getTime() > Date.now() &&
                        liveOrg(tables, row.org_id))
                    .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))
                    .map((row) => ({
                        ...withInviter(tables, row),
                        org_name: liveOrg(tables, row.org_id)?.name ?? null,
                    })),
            );
        }
        case "answer_org_invitation": {
            const none = { outcome: "not_found", org_id: null, role: null, invited_role: null, email: null };
            const email = String(a.p_user_email ?? "").trim().toLowerCase();
            const row = (tables.org_invitations ?? []).find((inv) => inv.id === a.p_invitation_id);
            if (!row || !liveOrg(tables, row.org_id) || !email || row.email !== email) return ok([none]);
            if (row.status === "cancelled") return ok([none]);
            const base = { org_id: row.org_id, role: null, invited_role: row.role, email: row.email };
            if (row.status !== "pending") return ok([{ outcome: "answered", ...base }]);
            if (new Date(String(row.expires_at)).getTime() <= Date.now())
                return ok([{ outcome: "expired", ...base }]);
            if (!a.p_accept) {
                Object.assign(row, { status: "declined", declined_at: new Date().toISOString() });
                return ok([{ outcome: "declined", ...base }]);
            }
            const members = (tables.org_members ??= []);
            const existing = members.find((m) => m.org_id === row.org_id && m.user_id === a.p_user_id);
            const effective = existing && (RANK[String(existing.role)] ?? 0) >= (RANK[String(row.role)] ?? 0)
                ? existing.role
                : row.role;
            if (!existing)
                members.push({
                    id: nextId("m"),
                    org_id: row.org_id,
                    user_id: a.p_user_id,
                    role: effective,
                    created_at: new Date().toISOString(),
                });
            else existing.role = effective;
            Object.assign(row, { status: "accepted", accepted_at: new Date().toISOString() });
            return ok([{ outcome: "accepted", ...base, role: effective }]);
        }
        default:
            return undefined;
    }
}
