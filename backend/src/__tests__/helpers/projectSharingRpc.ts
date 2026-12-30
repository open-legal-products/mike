// The database's project sharing functions (upsert_project_access_grant,
// delete_project_access_grant, list_project_access_grants,
// set_project_org_access_overrides, delete_project_org_access_override), for
// tests whose Supabase stand-in is a map of tables.
//
// Grants and overrides are permission rows, so the backend never writes them
// directly: it calls these functions, which check that the actor may manage
// the project's access and then write. The route under test has already made
// the ownership check by the time it calls one, so the stand-in applies the
// write and the rules only the database checks: a direct grant's recipient
// must be a Mike user, and taking back a role that leaves a member with more
// (deny or viewer on a public project) needs their address confirmed.

type Row = Record<string, unknown>;
type Tables = Record<string, Row[] | undefined>;
type Result = { data: unknown; error: { code: string; message: string } | null };

let sequence = 0;
const now = () => new Date().toISOString();

export function projectSharingRpcResult(
    tables: Tables,
    name: string,
    args: Record<string, unknown> | undefined,
): Result | null {
    if (!args) return null;
    const projectId = args.p_project_id;
    switch (name) {
        case "upsert_project_access_grant": {
            const email = String(args.p_email ?? "").trim().toLowerCase();
            const isUser = (tables.user_profiles ?? []).some(
                (profile) => String(profile.email ?? "").toLowerCase() === email,
            );
            if (!isUser)
                return { data: null, error: { code: "22023", message: `${email} does not belong to a Mike user.` } };
            const grants = (tables.project_access_grants ??= []);
            const existing = grants.find((row) => row.project_id === projectId && row.email === email);
            if (existing) {
                Object.assign(existing, { role: args.p_role, created_by: args.p_actor_id, updated_at: now() });
                return { data: existing, error: null };
            }
            const grant = {
                id: `grant-${++sequence}`,
                project_id: projectId,
                email,
                role: args.p_role,
                created_by: args.p_actor_id,
                created_at: now(),
                updated_at: now(),
            };
            grants.push(grant);
            return { data: grant, error: null };
        }
        case "delete_project_access_grant": {
            const email = String(args.p_email ?? "").trim().toLowerCase();
            const grants = tables.project_access_grants ?? [];
            const kept = grants.filter((row) => !(row.project_id === projectId && row.email === email));
            tables.project_access_grants = kept;
            return { data: kept.length < grants.length, error: null };
        }
        case "list_project_access_grants":
            return {
                data: (tables.project_access_grants ?? []).filter((row) => row.project_id === projectId),
                error: null,
            };
        case "set_project_org_access_overrides": {
            const project = (tables.projects ?? []).find((row) => row.id === projectId);
            const overrides = (tables.project_org_access_overrides ??= []);
            const written: Row[] = [];
            for (const userId of (args.p_user_ids as string[]) ?? []) {
                const existing = overrides.find((row) => row.project_id === projectId && row.user_id === userId);
                if (existing) {
                    Object.assign(existing, { role: args.p_role, assigned_by: args.p_actor_id, updated_at: now() });
                    written.push(existing);
                    continue;
                }
                const override = {
                    id: `override-${++sequence}`,
                    project_id: projectId,
                    org_id: project?.org_id ?? null,
                    user_id: userId,
                    role: args.p_role,
                    assigned_by: args.p_actor_id,
                    created_at: now(),
                    updated_at: now(),
                };
                overrides.push(override);
                written.push(override);
            }
            return { data: written, error: null };
        }
        case "delete_project_org_access_override": {
            const overrides = tables.project_org_access_overrides ?? [];
            const held = overrides.find((row) => row.project_id === projectId && row.user_id === args.p_user_id);
            const project = (tables.projects ?? []).find((row) => row.id === projectId);
            const profile = (tables.user_profiles ?? []).find((row) => row.user_id === args.p_user_id);
            if (
                held &&
                project?.visibility === "organization" &&
                (held.role === "deny" || held.role === "viewer") &&
                profile?.unconfirmed === true
            )
                return {
                    data: null,
                    error: {
                        code: "22023",
                        message: "This member hasn't confirmed their email address yet, so they can't be given access",
                    },
                };
            const kept = overrides.filter((row) => !(row.project_id === projectId && row.user_id === args.p_user_id));
            tables.project_org_access_overrides = kept;
            return { data: kept.length < overrides.length, error: null };
        }
        default:
            return null;
    }
}
