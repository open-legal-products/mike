"use client";

import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { IncomingAgentsSection } from "@/app/components/settings/automation/IncomingAgentsSection";
import { RemoteAgentsSection } from "@/app/components/settings/automation/RemoteAgentsSection";
import { SchedulesSection } from "@/app/components/settings/automation/SchedulesSection";

// Work Mike does without you in the chat: scheduled runs, runs other agents
// start over A2A, and the remote agents Mike may delegate to. All of it is
// per workspace, and anything done on your behalf waits for your approval.
export default function AutomationSettingsPage() {
  const { workspaceId } = useWorkspace();
  const workspace = workspaceId ?? undefined;
  return (
    <div className="space-y-8">
      <SchedulesSection key={`schedules-${workspace}`} workspace={workspace} />
      <IncomingAgentsSection key={`incoming-${workspace}`} workspace={workspace} />
      <RemoteAgentsSection key={`remote-${workspace}`} workspace={workspace} />
    </div>
  );
}
