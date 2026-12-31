// The web app's sharing and organization controls, for the screens it shares
// with the desktop app.
//
// A screen both targets draw imports these from "@/app/components/sharing"
// and from nowhere deeper. The desktop build replaces this file with
// ./desktop.ts (frontend/desktopBuild.ts), which exports the same names
// drawing nothing, so none of what is named here reaches the desktop app.
// src/__tests__/desktopBuild.test.ts checks both halves of that.
//
// Web-only pages (`page.web.tsx`) and the modules below import each other
// directly.

export { AccessModal } from "@/app/components/modals/AccessModal";
export { AccessVisibilityField } from "@/app/components/modals/AccessVisibilityField";
export { CreateAccessStep } from "@/app/components/modals/CreateAccessStep";
export type {
    PendingDirectGrant,
    PendingOrgOverride,
} from "@/app/components/modals/CreateAccessStep";
export { ChatAccessModal } from "@/app/components/assistant/ChatAccessModal";
export { LeaveChatPopup } from "@/app/components/assistant/LeaveChatPopup";
export { HistoryActorFilter } from "@/app/components/history/HistoryActorFilter";
export { ManagedByOrganization } from "@/app/components/settings/ManagedByOrganization";
export { WorkspaceScopePending } from "@/app/components/settings/WorkspaceScopePending";
export { AccessScopeLabel } from "@/app/components/shared/AccessScopeLabel";
export {
    CreatorLabel,
    CreatorLabelSkeleton,
} from "@/app/components/shared/CreatorLabel";
export {
    PersonFilter,
    distinctPeople,
    localPeople,
} from "@/app/components/shared/PersonFilter";
export type {
    LoadPeople,
    PersonOption,
    PersonPage,
} from "@/app/components/shared/PersonFilter";
export { useOrganizationInvitationCount } from "@/app/hooks/useOrganizationInvitationCount";
export { useOrganizationLogo } from "@/app/hooks/useOrganizationLogo";
export { useInvitationsStep } from "@/app/onboarding/invitationsStep";
export { InvitationCountBadge } from "./InvitationCountBadge";
export {
    OrganizationAreaMenuItem,
    WorkspaceSwitcher,
} from "./WorkspaceSwitcher";
