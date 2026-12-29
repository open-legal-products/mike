/**
 * The browser's IANA time zone (e.g. "Europe/London"), sent with chat requests
 * so the assistant knows the user's local date and time, and with a range of
 * calendar days so the server reads them as days on the user's calendar.
 */
export function browserTimeZone(): string | undefined {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
        return undefined;
    }
}
