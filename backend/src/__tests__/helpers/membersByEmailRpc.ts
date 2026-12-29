// The database's org_members_by_email, for tests whose Supabase stand-in is a
// map of tables. auth.users is not one of them, so a profile stands for an
// account that has confirmed its address unless it says `unconfirmed: true`.

type Row = Record<string, unknown>;

export function membersByEmailRpcResult(
    tables: Record<string, Row[] | undefined>,
    name: string,
    args: Record<string, unknown> | undefined,
): { data: Row[]; error: null } | undefined {
    if (name !== "org_members_by_email") return undefined;
    const emails = args?.p_emails as string[];
    const data = (tables.user_profiles ?? [])
        .filter((profile) => emails.includes(profile.email as string))
        .flatMap((profile) =>
            (tables.org_members ?? [])
                .filter((member) => member.org_id === args?.p_org_id && member.user_id === profile.user_id)
                .map((member) => ({
                    email: profile.email,
                    user_id: member.user_id,
                    role: member.role,
                    confirmed: profile.unconfirmed !== true,
                })),
        );
    return { data, error: null };
}
