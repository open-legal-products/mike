// The database's share_playbook, revoke_playbook_access and
// playbook_member_roster, for tests whose Supabase stand-in is a map of
// tables. A sequential model of their contract: the stack suites
// (modeParityPlaybooks, rlsPlaybooks) test the functions themselves.

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: null | { code: string; message: string } };

const refused = (message: string): Answer => ({ data: null, error: { code: "22023", message } });

export function playbookSharingRpcResult(
    tables: Record<string, Row[] | undefined>,
    name: string,
    args: Row,
): Answer | undefined {
    if (!["share_playbook", "revoke_playbook_access", "playbook_member_roster"].includes(name)) return undefined;
    const book = (tables.playbooks ?? []).find((row) => row.id === args.p_playbook_id);
    if (!book) return { data: null, error: { code: "42501", message: "Playbook not found." } };
    const members = (tables.org_members ?? []).filter((member) => member.org_id === book.org_id);
    const profiles = tables.user_profiles ?? [];
    const overrides = (tables.playbook_org_access_overrides ??= []);
    const shares = (tables.playbook_shares ??= []);
    const alwaysOwner = (member: Row) =>
        member.user_id === book.user_id || (member.role === "owner" && book.visibility === "organization");

    if (name === "share_playbook") {
        const role = args.p_role as string;
        const emails = args.p_emails as string[];
        if (!book.org_id) {
            if (!["owner", "editor", "viewer"].includes(role)) return refused("Choose owner, editor or viewer.");
            const missing = emails.find((email) => !profiles.some((profile) => profile.email === email));
            if (missing) return refused(`${missing} does not belong to a Mike user.`);
            for (const email of emails) {
                const existing = shares.find((row) => row.playbook_id === book.id && row.shared_with_email === email);
                if (existing) existing.role = role;
                else shares.push({ id: `share-${book.id}-${email}`, playbook_id: book.id, shared_with_email: email, role, shared_by_user_id: args.p_user_id });
            }
            return { data: null, error: null };
        }
        if (!["owner", "editor", "viewer", "deny"].includes(role)) return refused("Choose owner, editor, viewer or deny.");
        const targets: Row[] = [];
        for (const email of emails) {
            const profile = profiles.find((row) => row.email === email);
            const member = profile && members.find((row) => row.user_id === profile.user_id);
            if (!profile || !member) return refused("Only current organization members can be assigned a role");
            if (member.user_id === book.user_id) return refused("The creator is always an owner");
            if (alwaysOwner(member)) return refused("Organization owners always own a public item");
            if (role !== "deny" && profile.unconfirmed === true)
                return refused("This member hasn't confirmed their email address yet, so they can't be given access");
            targets.push(member);
        }
        for (const member of targets) {
            const existing = overrides.find((row) => row.playbook_id === book.id && row.user_id === member.user_id);
            if (existing) existing.role = role;
            else overrides.push({ playbook_id: book.id, org_id: book.org_id, user_id: member.user_id, role, assigned_by: args.p_user_id });
        }
        return { data: null, error: null };
    }

    if (name === "revoke_playbook_access") {
        const list = book.org_id ? overrides : shares;
        const index = list.findIndex((row) =>
            row.playbook_id === book.id && (book.org_id ? row.user_id : row.id) === args.p_grant_id,
        );
        if (index < 0) return { data: false, error: null };
        list.splice(index, 1);
        return { data: true, error: null };
    }

    const roleOf = (member: Row) =>
        alwaysOwner(member)
            ? "owner"
            : ((overrides.find((row) => row.playbook_id === book.id && row.user_id === member.user_id)?.role as string | undefined) ??
              (book.visibility === "organization" ? "viewer" : null));
    const caller = members.find((member) => member.user_id === args.p_user_id);
    const callerOwns = !!caller && roleOf(caller) === "owner";
    const data = members.flatMap((member) => {
        const profile = profiles.find((row) => row.user_id === member.user_id);
        const role = roleOf(member);
        if (!profile?.email || !role || (role === "deny" && !callerOwns)) return [];
        return [{
            user_id: member.user_id,
            email: profile.email,
            display_name: profile.display_name ?? null,
            profile_photo: profile.profile_photo ?? null,
            role,
            has_override: !alwaysOwner(member) && overrides.some((row) => row.playbook_id === book.id && row.user_id === member.user_id),
        }];
    });
    return { data, error: null };
}
