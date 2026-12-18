import { describe, expect, it } from "vitest";
import type { AuditEvent } from "@/app/lib/mikeApi";
import {
  auditAction,
  auditActor,
  auditDestination,
  auditDetailFields,
  auditSubject,
  auditSubjectEmail,
  auditSummary,
  auditTimestamp,
  auditWorkspace,
} from "./auditPresentation";

const event: AuditEvent = {
  id: "event",
  action: "org.member.role_changed",
  title: "jamie@example.com",
  status: "completed",
  created_at: "2026-10-14T02:42:00Z",
  user_display_name: "Alex Chen",
  user_email: "alex@example.com",
  surface: "organization",
  project_id: null,
  chat_id: null,
  document_id: null,
  review_id: null,
  model: null,
  detail: {
    previous_role: "member",
    role: "admin",
    target_user_id: "target-id",
  },
};

describe("audit event presentation", () => {
  it("names the workspace a personal activity row happened in", () => {
    expect(auditWorkspace({ ...event, org_id: null })).toBe("Personal");
    expect(auditWorkspace({ ...event, org_id: "org-a", org_name: " Acme LLP " })).toBe("Acme LLP");
    // A purged organization is still an organization, never Personal.
    expect(auditWorkspace({ ...event, org_id: "org-a", org_name: null })).toBe("Organization");
  });

  it.each(["org.member.role_changed", "org.invite.created", "org.private_content.permission_changed"])("prefers the affected person's name for %s and retains the recorded email", (action) => {
    const named = { ...event, action, affected_user_display_name: " Jamie Morgan " };
    expect(auditSubject(named).name).toBe("Jamie Morgan");
    expect(auditSubjectEmail(named)).toBe("jamie@example.com");
    expect(auditSubject({ ...named, affected_user_display_name: " " }).name).toBe("jamie@example.com");
  });
  it("never replaces an affected document's title with a person's name", () => {
    const document = { ...event, action: "document.edited", title: "NDA.docx", affected_user_display_name: "Jamie Morgan" };
    expect(auditSubject(document).name).toBe("NDA.docx");
    expect(auditSubjectEmail(document)).toBeNull();
  });
  it("distinguishes the actor, affected member, and recorded role change", () => {
    expect(auditActor(event)).toBe("Alex Chen");
    expect(auditSubject(event)).toEqual({
      type: "Member",
      name: "jamie@example.com",
      context: "Organization",
    });
    expect(auditDetailFields(event)).toEqual([
      { label: "Role", value: "Member → Admin" },
    ]);
    expect(auditSummary(event, false)).toBe(
      "Alex Chen changed the organization role for jamie@example.com.",
    );
    expect(auditSummary(event, true)).toMatch(/^You changed/);
  });
  it("presents an organization rename with its previous name", () => {
    const renamed = {
      ...event,
      action: "org.renamed",
      title: "Acme Partners",
      detail: { previous_name: "Acme LLP", name: "Acme Partners" },
    };
    expect(auditAction(renamed)).toBe("Organization renamed");
    expect(auditSubject(renamed)).toEqual({ type: "Organization", name: "Acme Partners", context: "Organization" });
    expect(auditDetailFields(renamed)).toEqual([{ label: "Previous name", value: "Acme LLP" }]);
  });
  it("presents a created project and links to it", () => {
    const created = { ...event, action: "project.created", title: "Matter 12", surface: "project", project_id: "p-1", detail: null };
    expect(auditAction(created)).toBe("Project created");
    expect(auditSubject(created)).toEqual({ type: "Project", name: "Matter 12", context: "Project" });
    expect(auditDestination(created)).toEqual({ href: "/projects/p-1", label: "Open project" });
  });
  it("does not invent previous values or expose identifiers as names", () => {
    expect(auditDetailFields({ ...event, detail: { role: "admin" } })).toEqual([
      { label: "Role", value: "Admin" },
    ]);
    expect(
      auditSubject({
        ...event,
        title: "00000000-0000-4000-8000-000000000001",
        detail: {},
      }).name,
    ).toBe("-");
    expect(auditSubject({ ...event, title: null, detail: null }).name).toBe(
      "-",
    );
    expect(
      auditDestination({ ...event, title: null, detail: null }),
    ).toBeNull();
  });
  it("presents invitation recipients and invited roles", () => {
    const invite = {
      ...event,
      action: "org.invite.created",
      detail: { role: "member" },
    };
    expect(auditAction(invite)).toBe("Invitation sent");
    expect(auditSubject(invite).type).toBe("Recipient");
    expect(auditDetailFields(invite)).toEqual([
      { label: "Invited role", value: "Member" },
    ]);
  });
  it("uses recorded context without loading private project names", () => {
    expect(
      auditSubject({
        ...event,
        action: "document.uploaded",
        title: "NDA.docx",
        detail: { project_name: "Acquisition", organization_name: "Acme" },
      }),
    ).toEqual({
      type: "Document",
      name: "NDA.docx",
      context: "Acme · Acquisition",
    });
  });
  it("labels playbook activity like the other surfaces instead of generating labels", () => {
    const run = {
      ...event,
      action: "playbook.run",
      title: "negotiation-guide",
      surface: "playbooks",
      detail: { playbook_id: "pb-1", run_id: "run-1", scope: "full" },
    };
    expect(auditAction(run)).toBe("Playbook review run");
    expect(auditSubject(run).type).toBe("Playbook run");
    expect(auditSubject({ ...run, action: "playbook.replaced" }).type).toBe(
      "Playbook",
    );
    const failed = { ...run, status: "failed" };
    expect(auditAction(failed)).toBe("Playbook review");
    expect(auditSummary(failed, false)).toBe("Playbook review failed.");
    expect(auditAction({ ...run, action: "playbook.run.deleted" })).toBe(
      "Playbook run deleted",
    );
  });

  it.each([
    ["export.projects", "Projects exported", "Projects export", "Projects"],
    ["export.library", "Library exported", "Library export", "Library"],
    ["export.playbooks", "Playbooks exported", "Playbooks export", "Playbooks"],
    ["export.skills", "Skills exported", "Skills export", "Skills"],
    ["export.everything", "Everything exported", "Export of everything", "Everything"],
  ])("labels a %s job, whether it finished or not", (action, done, operation, type) => {
    const exported = { ...event, action, title: null, surface: "account", detail: { format: "json" } };
    expect(auditAction(exported)).toBe(done);
    expect(auditAction({ ...exported, status: "failed" })).toBe(operation);
    expect(auditSubject(exported).type).toBe(type);
  });
  it("keeps failed actions from reading as successful changes", () => {
    const failed = { ...event, action: "document.uploaded", status: "failed" };
    expect(auditAction(failed)).toBe("Document upload");
    expect(auditSummary(failed, false)).toBe("Document upload failed.");
    expect(auditSummary({ ...failed, status: "cancelled" }, false)).toBe(
      "Document upload was cancelled.",
    );
  });
  it("keeps zero counts and false values but leaves unknown metadata out of primary details", () => {
    expect(
      auditDetailFields({
        ...event,
        action: "org.router_models.updated",
        detail: { model_count: 0, secret_id: "id" },
      }),
    ).toEqual([{ label: "Models available", value: "0" }]);
    expect(
      auditDetailFields({
        ...event,
        action: "org.api_key.disabled",
        detail: { enabled: false },
      }),
    ).toEqual([{ label: "Enabled", value: "No" }]);
  });
  it("does not send Word chat ids to web chat routes", () => {
    expect(
      auditDestination({ ...event, surface: "word", chat_id: "word-chat" }),
    ).toBeNull();
    expect(
      auditDestination({
        ...event,
        surface: "project",
        project_id: "p",
        chat_id: "c",
      })?.href,
    ).toBe("/projects/p/assistant/chat/c");
  });
  it("handles missing identities and provides an exact timestamp with seconds and timezone", () => {
    expect(auditActor({ ...event, user_display_name: null })).toBe(
      "alex@example.com",
    );
    expect(
      auditActor({ ...event, user_display_name: null, user_email: null }),
    ).toBe("Unknown user");
    expect(auditTimestamp(event.created_at, true)).toBe(
      new Date(event.created_at).toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "short",
      }),
    );
  });
});
