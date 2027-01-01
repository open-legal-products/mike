"use client";

import type { ReactNode } from "react";
import {
    Dropdown,
    DropdownContent,
    DropdownItem,
    DropdownTrigger,
    WorkspaceMenuUI,
} from "@mike/ui";
import { OrganizationSkeuoIcon } from "@/app/components/shared/AppSidebarSkeuoIcons";
import { WorkspaceMenuIcon } from "@/app/components/shared/WorkspaceMenuIcon";
import type { Org } from "@/app/lib/mikeApi";
import { organizationAreaName } from "@/app/lib/organizationAreaName";

/**
 * The sidebar's header as the place the workspace is switched: the logo and
 * name (`children`) open a menu of Personal and the person's organizations.
 */
export function WorkspaceSwitcher({
    workspaceId,
    organizations,
    onSelect,
    title,
    children,
}: {
    workspaceId: string | null;
    organizations: Org[] | null;
    onSelect: (workspaceId: string) => void;
    title?: string;
    children: ReactNode;
}) {
    return (
        <Dropdown>
            <DropdownTrigger asChild>
                {/* Reaches the sidebar's inner edge, its
                    own padding keeping the logo 6px in,
                    so the menu opens from that edge. */}
                <button
                    type="button"
                    aria-label="Switch workspace"
                    title={title}
                    className="flex w-full min-w-0 items-center gap-1.5 px-1.5 text-left transition-opacity hover:opacity-80"
                >
                    {children}
                </button>
            </DropdownTrigger>
            {/* As wide as the account menu: the sidebar's
                inner width, which is this button plus
                the 28px toggle and 4px gap beside it. */}
            <DropdownContent
                align="start"
                className="w-[calc(var(--radix-dropdown-menu-trigger-width)+32px)] whitespace-nowrap"
            >
                <WorkspaceMenuUI
                    workspaceId={workspaceId}
                    organizations={organizations}
                    onSelect={onSelect}
                    renderIcon={(option) => (
                        <WorkspaceMenuIcon
                            organization={
                                organizations?.find(
                                    (org) => org.id === option.id,
                                ) ?? null
                            }
                        />
                    )}
                />
            </DropdownContent>
        </Dropdown>
    );
}

/**
 * The account menu's entry for the active organization's own settings. In
 * the personal workspace there is none: the organizations a person belongs
 * to are listed under Settings.
 */
export function OrganizationAreaMenuItem({
    organization,
    onOpen,
}: {
    organization: Pick<Org, "id" | "role">;
    onOpen: (href: string) => void;
}) {
    return (
        <DropdownItem
            onSelect={() => onOpen(`/organizations/${organization.id}/settings`)}
            className="h-8 gap-2 rounded-md px-2 py-2 text-sm font-medium text-gray-700 hover:text-gray-700 focus:text-gray-700 data-[selected=true]:text-gray-900 data-[selected=true]:hover:text-gray-900 data-[selected=true]:focus:text-gray-900"
        >
            <OrganizationSkeuoIcon className="h-4 w-4 text-black" />
            {organizationAreaName(organization.role)}
        </DropdownItem>
    );
}
