import { describe, expect, it } from "vitest";
import {
  groupRunsByDay,
  isRunActive,
  isRunMoving,
  runChatHref,
  runDayLabel,
  runDuration,
  runFailureReason,
  runSourceLabel,
  runSourceName,
  runStatusLabel,
} from "./runStatus";

describe("run status helpers", () => {
  it("labels statuses in plain words", () => {
    expect(runStatusLabel("waiting_for_user")).toBe("Waiting for you");
    expect(runStatusLabel("canceled")).toBe("Cancelled");
  });

  it("explains failures by code, and never shows an unknown code", () => {
    expect(runFailureReason({ status: "failed", error_code: "deadline" })).toBe("It took too long and was stopped.");
    expect(runFailureReason({ status: "failed", error_code: "something_new" })).toBe("Something went wrong.");
    expect(runFailureReason({ status: "expired", error_code: null })).toBe("Nothing in it will run any more.");
    expect(runFailureReason({ status: "completed", error_code: null })).toBeNull();
    expect(runFailureReason({ status: "canceled", error_code: null })).toBeNull();
  });

  it("treats queued, running and waiting runs as active", () => {
    expect(["queued", "running", "waiting_for_user", "waiting_for_agents"].every((s) => isRunActive(s as never))).toBe(true);
    expect(isRunActive("completed")).toBe(false);
    expect(isRunMoving("waiting_for_user")).toBe(false);
    // Waiting for remote agents is not moving: nothing generates until they answer.
    expect(isRunMoving("waiting_for_agents")).toBe(false);
    expect(isRunMoving("running")).toBe(true);
  });

  it("links a run to its chat, in its project when it has one", () => {
    expect(runChatHref({ chat_id: "c1", project_id: null })).toBe("/assistant/chat/c1");
    expect(runChatHref({ chat_id: "c1", project_id: "p1" })).toBe("/projects/p1/assistant/chat/c1");
  });

  it("names what started a run, or that it is gone", () => {
    expect(runSourceLabel({ source: "schedule", source_name: "Morning" })).toBe("Schedule: Morning");
    expect(runSourceLabel({ source: "a2a", source_name: "Intake" })).toBe("Incoming agent: Intake");
    expect(runSourceLabel({ source: "a2a", source_name: null })).toBe("An incoming agent whose token was revoked");
  });

  it("names a run's source in a few words for the list", () => {
    expect(runSourceName({ source: "schedule", source_name: "Weekday briefing" })).toBe("Weekday briefing");
    expect(runSourceName({ source: "schedule", source_name: null })).toBe("A deleted schedule");
    expect(runSourceName({ source: "a2a", source_name: "LegalTwin CLI" })).toBe("LegalTwin CLI");
    expect(runSourceName({ source: "a2a", source_name: null })).toBe("A revoked incoming agent");
    expect(runSourceName({ source: "remote_agents", source_name: null })).toBe("Agents you delegated to");
  });

  it("says how long a run took, and how long it has been going while it runs", () => {
    const start = "2026-12-24T08:00:00Z";
    expect(runDuration({ started_at: null, finished_at: null })).toBeNull();
    expect(runDuration({ started_at: start, finished_at: "2026-12-24T08:00:06Z" })).toBe("6 s");
    expect(runDuration({ started_at: start, finished_at: "2026-12-24T08:01:12Z" })).toBe("1 min 12 s");
    expect(runDuration({ started_at: start, finished_at: "2026-12-24T08:02:00Z" })).toBe("2 min");
    expect(runDuration({ started_at: start, finished_at: "2026-12-24T10:05:00Z" })).toBe("2 h 5 min");
    expect(runDuration({ started_at: start, finished_at: null }, new Date("2026-12-24T08:00:42Z"))).toBe("42 s");
  });

  it("groups runs under today, yesterday, or their date, keeping their order", () => {
    const now = new Date(2026, 11, 24, 12, 0);
    const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 0).toISOString();
    expect(runDayLabel(at(24, 8), now)).toBe("Today");
    expect(runDayLabel(at(23, 23), now)).toBe("Yesterday");
    expect(runDayLabel(at(20, 9), now)).not.toMatch(/Today|Yesterday/);
    const groups = groupRunsByDay(
      [{ id: "a", created_at: at(24, 9) }, { id: "b", created_at: at(24, 8) }, { id: "c", created_at: at(23, 17) }],
      now,
    );
    expect(groups.map((group) => [group.label, group.runs.map((run) => run.id)])).toEqual([
      ["Today", ["a", "b"]],
      ["Yesterday", ["c"]],
    ]);
  });
});
