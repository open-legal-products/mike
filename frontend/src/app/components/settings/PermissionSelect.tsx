"use client";

import { ChevronDown, Loader2 } from "lucide-react";
import {
  authInputUIClassName,
  Dropdown,
  DropdownContent,
  DropdownRadioGroup,
  DropdownRadioItem,
  DropdownTrigger,
} from "@mike/ui";
import { cn } from "@/app/lib/utils";
import type { ToolPermission } from "@/app/lib/mikeApi";

/** The menu's width, shared with the loading rows that stand in for it. */
export const PERMISSION_SELECT_WIDTH_CLASS = "w-[11rem]";

const OPTIONS: { value: ToolPermission; label: string }[] = [
  { value: "allow", label: "Always allow" },
  { value: "ask", label: "Ask" },
  { value: "never", label: "Never" },
];

export function permissionLabel(value: ToolPermission): string {
  return OPTIONS.find((option) => option.value === value)?.label ?? value;
}

function defaultLabel(value: ToolPermission): string {
  return `Default: ${permissionLabel(value)}`;
}

/**
 * What a call to one tool or agent does in a conversation: runs at once,
 * waits for the person's approval, or is never offered to the assistant.
 *
 * With `defaultValue`, the menu also offers "Default" (a write asks, a read
 * runs), shown with what it means for this tool; choosing the same behavior
 * by name keeps it if the tool is ever reclassified.
 */
export function PermissionSelect({
  label,
  value,
  chosen = true,
  defaultValue,
  disabled = false,
  busy = false,
  onChange,
}: {
  /** Names the tool or agent, for the control's accessible name. */
  label: string;
  value: ToolPermission;
  /** False when `value` is only the default, not the person's choice. */
  chosen?: boolean;
  /** What the default means for this tool; omit for a control without one. */
  defaultValue?: ToolPermission;
  disabled?: boolean;
  busy?: boolean;
  onChange: (value: ToolPermission | "default") => void;
}) {
  const followsDefault = defaultValue !== undefined && !chosen;
  const selected = followsDefault ? "default" : value;
  const shown = followsDefault ? defaultLabel(defaultValue) : permissionLabel(value);
  return (
    <Dropdown>
      <DropdownTrigger asChild>
        <button
          type="button"
          aria-label={`${label}: ${shown}`}
          aria-busy={busy}
          disabled={disabled}
          className={cn(
            "flex h-8 shrink-0 items-center justify-between gap-1.5 px-2.5 text-left text-xs outline-none disabled:cursor-not-allowed disabled:opacity-60",
            PERMISSION_SELECT_WIDTH_CLASS,
            authInputUIClassName,
          )}
        >
          <span className={cn("truncate", followsDefault && "text-gray-500")}>{shown}</span>
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-gray-400" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-gray-400" />
          )}
        </button>
      </DropdownTrigger>
      <DropdownContent align="end" sideOffset={6} className={PERMISSION_SELECT_WIDTH_CLASS}>
        <DropdownRadioGroup
          value={selected}
          onValueChange={(next) => {
            if (next !== selected) onChange(next as ToolPermission | "default");
          }}
        >
          {defaultValue !== undefined && (
            <DropdownRadioItem value="default" className="text-xs">
              {defaultLabel(defaultValue)}
            </DropdownRadioItem>
          )}
          {OPTIONS.map((option) => (
            <DropdownRadioItem key={option.value} value={option.value} className="text-xs">
              {option.label}
            </DropdownRadioItem>
          ))}
        </DropdownRadioGroup>
      </DropdownContent>
    </Dropdown>
  );
}
