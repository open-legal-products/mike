/** "22 Dec 2026, 08:00" in the viewer's locale, or the fallback. */
export function formatAutomationTime(value: string | null | undefined, fallback = "Never"): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** The browser's IANA time zone, for a new schedule. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Common schedules, so most people never type cron. */
export const SCHEDULE_PRESETS: { label: string; cron: string }[] = [
  { label: "Every weekday at 08:00", cron: "0 8 * * 1-5" },
  { label: "Every day at 08:00", cron: "0 8 * * *" },
  { label: "Every Monday at 09:00", cron: "0 9 * * 1" },
  { label: "First day of the month at 09:00", cron: "0 9 1 * *" },
  { label: "Every hour", cron: "0 * * * *" },
];

export function describeCron(cron: string): string {
  return SCHEDULE_PRESETS.find((preset) => preset.cron === cron)?.label ?? `Cron: ${cron}`;
}
