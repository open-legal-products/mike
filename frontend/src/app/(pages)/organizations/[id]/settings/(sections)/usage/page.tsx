"use client";

import { useOrganizationSettings } from "@/app/components/organizations/OrganizationSettingsShell";
import { ApiKeyUsageSection } from "@/app/components/usage/ApiKeyUsageSection";

/**
 * An organization's Usage page: model usage on API keys in its workspace.
 * Its owners and admins see everyone's; a member sees their own.
 */
export default function OrganizationUsageSettingsPage() {
  const { orgId } = useOrganizationSettings();
  return <ApiKeyUsageSection orgId={orgId} />;
}
