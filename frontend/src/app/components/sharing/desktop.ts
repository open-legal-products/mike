// What the desktop app has in place of the web app's sharing and
// organization controls: the same names as ./index.ts, where a component
// draws nothing and a hook or helper answers "none".
//
// The desktop build swaps ./index.ts for this file (frontend/desktopBuild.ts).
// It imports no value from the web app's sharing or organization modules:
// only their types, which are erased. src/__tests__/desktopBuild.test.ts
// checks that, and that the two files export the same names.

import { useCallback, useEffect, useRef } from "react";
import type { AccessModal as WebAccessModal } from "@/app/components/modals/AccessModal";
import type { AccessVisibilityField as WebAccessVisibilityField } from "@/app/components/modals/AccessVisibilityField";
import type { CreateAccessStep as WebCreateAccessStep } from "@/app/components/modals/CreateAccessStep";
import type { ChatAccessModal as WebChatAccessModal } from "@/app/components/assistant/ChatAccessModal";
import type { LeaveChatPopup as WebLeaveChatPopup } from "@/app/components/assistant/LeaveChatPopup";
import type { HistoryActorFilter as WebHistoryActorFilter } from "@/app/components/history/HistoryActorFilter";
import type { ManagedByOrganization as WebManagedByOrganization } from "@/app/components/settings/ManagedByOrganization";
import type { WorkspaceScopePending as WebWorkspaceScopePending } from "@/app/components/settings/WorkspaceScopePending";
import type { AccessScopeLabel as WebAccessScopeLabel } from "@/app/components/shared/AccessScopeLabel";
import type {
    CreatorLabel as WebCreatorLabel,
    CreatorLabelSkeleton as WebCreatorLabelSkeleton,
} from "@/app/components/shared/CreatorLabel";
import type {
    PersonFilter as WebPersonFilter,
    distinctPeople as webDistinctPeople,
    localPeople as webLocalPeople,
} from "@/app/components/shared/PersonFilter";
import type { useOrganizationInvitationCount as useWebOrganizationInvitationCount } from "@/app/hooks/useOrganizationInvitationCount";
import type { useOrganizationLogo as useWebOrganizationLogo } from "@/app/hooks/useOrganizationLogo";
import type { useInvitationsStep as useWebInvitationsStep } from "@/app/onboarding/invitationsStep";
import type { InvitationCountBadge as WebInvitationCountBadge } from "./InvitationCountBadge";
import type {
    OrganizationAreaMenuItem as WebOrganizationAreaMenuItem,
    WorkspaceSwitcher as WebWorkspaceSwitcher,
} from "./WorkspaceSwitcher";

export type {
    PendingDirectGrant,
    PendingOrgOverride,
} from "@/app/components/modals/CreateAccessStep";
export type {
    LoadPeople,
    PersonOption,
    PersonPage,
} from "@/app/components/shared/PersonFilter";

/** A component with the web one's props that draws nothing. */
type Absent<Component extends (props: never) => unknown> = (
    props: Parameters<Component>[0],
) => null;
const nothing = () => null;

export const AccessModal: Absent<typeof WebAccessModal> = nothing;
export const AccessVisibilityField: Absent<typeof WebAccessVisibilityField> = nothing;
export const CreateAccessStep: Absent<typeof WebCreateAccessStep> = nothing;
export const ChatAccessModal: Absent<typeof WebChatAccessModal> = nothing;
export const LeaveChatPopup: Absent<typeof WebLeaveChatPopup> = nothing;
export const HistoryActorFilter: Absent<typeof WebHistoryActorFilter> = nothing;
export const ManagedByOrganization: Absent<typeof WebManagedByOrganization> = nothing;
export const WorkspaceScopePending: Absent<typeof WebWorkspaceScopePending> = nothing;
export const AccessScopeLabel: Absent<typeof WebAccessScopeLabel> = nothing;
export const CreatorLabel: Absent<typeof WebCreatorLabel> = nothing;
export const CreatorLabelSkeleton: Absent<typeof WebCreatorLabelSkeleton> = nothing;
export const PersonFilter: Absent<typeof WebPersonFilter> = nothing;
export const InvitationCountBadge: Absent<typeof WebInvitationCountBadge> = nothing;
export const OrganizationAreaMenuItem: Absent<typeof WebOrganizationAreaMenuItem> =
    nothing;
export const WorkspaceSwitcher: Absent<typeof WebWorkspaceSwitcher> = nothing;

/** Nobody but the one person: no one to filter by. */
export const distinctPeople: typeof webDistinctPeople = () => [];
export const localPeople: typeof webLocalPeople = () => async () => ({
    users: [],
    nextOffset: null,
});

/** No invitations are read. */
export const useOrganizationInvitationCount: typeof useWebOrganizationInvitationCount =
    () => 0;

/** No organization, so no logo of one: the app's own is shown. */
export const useOrganizationLogo: typeof useWebOrganizationLogo = () => null;

/**
 * Onboarding has its three steps and no invitations step among them. As on
 * the web, a step that has been left has nowhere to go on to: a save that
 * ends after the person went back must not carry them forward again.
 */
export const useInvitationsStep: typeof useWebInvitationsStep = () => {
    const shown = useRef(false);
    useEffect(() => {
        shown.current = true;
        return () => {
            shown.current = false;
        };
    }, []);
    const invitationsStepOr = useCallback(
        async (skipTo: string) => (shown.current ? skipTo : null),
        [],
    );
    return { stepCount: 3, invitationsStepOr };
};
