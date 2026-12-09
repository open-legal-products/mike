"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ApiKeyUsageSection } from "@/app/components/usage/ApiKeyUsageSection";
import { WorkspaceScopePending } from "@/app/components/settings/WorkspaceScopePending";
import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { useWorkspaceSettingsScope } from "@/app/hooks/useWorkspaceSettingsScope";

/**
 * Settings > Usage: model usage on API keys in Personal. Settings lists it
 * only in Personal; an organization's usage is on its own Usage page, so a
 * link followed in its workspace goes there.
 */
export default function UsageSettingsPage() {
    const scope = useWorkspaceSettingsScope();
    const { activeOrganization } = useWorkspace();
    const router = useRouter();
    const organizationHref =
        scope.kind === "organization" || scope.kind === "managed"
            ? activeOrganization
                ? `/organizations/${activeOrganization.id}/settings/usage`
                : null
            : null;

    useEffect(() => {
        if (organizationHref) router.replace(organizationHref);
    }, [organizationHref, router]);

    if (scope.kind === "personal") return <ApiKeyUsageSection orgId={null} />;
    return <WorkspaceScopePending unavailable={scope.kind === "unavailable"} />;
}
