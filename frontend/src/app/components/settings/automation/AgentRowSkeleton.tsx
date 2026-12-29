import { PERMISSION_SELECT_WIDTH_CLASS } from "@/app/components/settings/PermissionSelect";
import { cn } from "@/app/lib/utils";

/**
 * One loading row of an agent list: name, two detail lines and an action, or
 * for remote agents the permission menu and the row's icon buttons.
 */
export function AgentRowSkeleton({ permissionMenu = false }: { permissionMenu?: boolean } = {}) {
  return (
    <div className="flex flex-wrap items-start gap-3 px-4 py-3" aria-hidden="true">
      <div className="min-w-0 flex-1 space-y-2">
        <div className="h-3.5 w-40 animate-pulse rounded bg-gray-200" />
        <div className="h-3 w-32 animate-pulse rounded bg-gray-100" />
        <div className="h-3 w-48 max-w-full animate-pulse rounded bg-gray-100" />
      </div>
      {permissionMenu ? (
        <div className="flex shrink-0 items-center gap-2">
          <div className={cn("h-8 animate-pulse rounded-lg bg-gray-100", PERMISSION_SELECT_WIDTH_CLASS)} />
          <div className="size-6 animate-pulse rounded-full bg-gray-100" />
          <div className="size-6 animate-pulse rounded-full bg-gray-100" />
          <div className="size-6 animate-pulse rounded-full bg-gray-100" />
        </div>
      ) : (
        <div className="size-6 animate-pulse rounded-full bg-gray-100" />
      )}
    </div>
  );
}
