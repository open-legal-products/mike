/** The count of pending invitations after Organizations in the settings navigation. */
export function InvitationCountBadge({ count }: { count: number }) {
    return (
        <span className="ml-2 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 px-1.5 text-xs font-semibold tabular-nums text-white">
            {count}{" "}
            <span className="sr-only">
                {count === 1 ? "pending invitation" : "pending invitations"}
            </span>
        </span>
    );
}
