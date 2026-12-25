import { describe, expect, it } from "vitest";
import { SCHEDULE_PRESETS, browserTimeZone, describeCron, formatAutomationTime } from "./automationFormat";

describe("automation formatting", () => {
  it("names a preset schedule in words and shows any other cron as it is", () => {
    expect(describeCron(SCHEDULE_PRESETS[0].cron)).toBe(SCHEDULE_PRESETS[0].label);
    expect(describeCron("30 7 * * 1-5")).toBe("Cron: 30 7 * * 1-5");
  });

  it("formats a time, and falls back for none or an invalid one", () => {
    expect(formatAutomationTime("2026-12-23T07:30:00Z")).toMatch(/2026/);
    expect(formatAutomationTime(null)).toBe("Never");
    expect(formatAutomationTime("not a date", "Not scheduled")).toBe("Not scheduled");
  });

  it("offers the browser's time zone for a new schedule", () => {
    expect(browserTimeZone()).toMatch(/\w/);
  });
});
