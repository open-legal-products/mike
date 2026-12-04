"use client";

import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type CSSProperties,
    type HTMLAttributes,
    type ComponentType,
    type MouseEvent as ReactMouseEvent,
    type ReactNode,
    type RefObject,
} from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/app/lib/utils";
import { usePageSurface } from "./PageSheet";
import {
    Dropdown,
    DropdownAtPoint,
    DropdownContent,
    DropdownItem,
    DropdownSeparator,
    DropdownTrigger,
} from "@mike/ui";
import {
    LIQUID_GLASS_SELECTED_CLASS,
    LIQUID_GLASS_GROUP_HOVER_CLASS,
    LIQUID_GLASS_HOVER_CLASS,
    TABLE_SURFACE_CLASS,
} from "@/app/components/ui/liquid-surface";

export const CLOSE_ROW_ACTIONS_EVENT = "mike:close-row-actions";

export function closeRowActionMenus() {
    document.dispatchEvent(new Event(CLOSE_ROW_ACTIONS_EVENT));
}

export function rowActionSelectionIds(
    rowId: string,
    selectedIds: readonly string[],
): string[] {
    return selectedIds.includes(rowId) ? [...selectedIds] : [rowId];
}

export function selectedIdsAfterShiftClick<T>(
    rowId: T,
    selectedIds: readonly T[],
): T[] {
    return selectedIds.includes(rowId)
        ? [...selectedIds]
        : [...selectedIds, rowId];
}

export function selectionRangeIds<T>(
    orderedIds: readonly T[],
    anchorId: T | null,
    targetId: T,
): T[] {
    const anchorIndex = anchorId === null ? -1 : orderedIds.indexOf(anchorId);
    const targetIndex = orderedIds.indexOf(targetId);
    if (anchorIndex < 0 || targetIndex < 0) return [targetId];
    const start = Math.min(anchorIndex, targetIndex);
    const end = Math.max(anchorIndex, targetIndex);
    return orderedIds.slice(start, end + 1);
}

export function selectionAnchorAfterRowSelection<T>(
    currentAnchorId: T | null,
    targetId: T,
    affectedIds: readonly T[],
    selected: boolean,
): T | null {
    if (selected) return targetId;
    return currentAnchorId !== null && affectedIds.includes(currentAnchorId)
        ? null
        : currentAnchorId;
}

export function selectedIdsAfterRangeClick<T>(
    targetId: T,
    orderedIds: readonly T[],
    selectedIds: readonly T[],
    anchorId: T | null,
): T[] {
    return [
        ...new Set([
            ...selectedIds,
            ...selectionRangeIds(orderedIds, anchorId, targetId),
        ]),
    ];
}

function canPortalToDocument() {
    return typeof document !== "undefined";
}

const TABLE_PRIMARY_CELL_WIDTH_CLASS =
    "w-[248px] sm:w-[292px] md:w-[332px] shrink-0";
export const TABLE_CHECKBOX_CLASS =
    "mr-3 h-2.5 w-2.5 shrink-0 rounded border-gray-200 cursor-pointer accent-black";

// A child checkbox is centered beneath its parent folder's 16px chevron.
// Root padding is 12px; advancing one level crosses the 10px checkbox, its
// 12px margin, and half the 6px width difference between both controls.
const TABLE_TREE_ROOT_PADDING_PX = 12;
const TABLE_TREE_DEPTH_INDENT_PX = 25;

export function tableTreeCellStyle(
    depth: number,
): CSSProperties | undefined {
    if (depth <= 0) return undefined;
    return {
        paddingLeft:
            TABLE_TREE_ROOT_PADDING_PX + depth * TABLE_TREE_DEPTH_INDENT_PX,
    };
}

type DivProps = HTMLAttributes<HTMLDivElement>;

export type TableFilterOption<T extends string> = {
    value: T;
    label: string;
    icon?: ComponentType<{ className?: string }>;
    className?: string;
};

export type TableSortDirection = "asc" | "desc";

export function TableFilters<T extends string>({
    label,
    value,
    allLabel,
    options,
    onChange,
    widthClassName = "w-52",
    contentClassName,
    align = "left",
}: {
    label: string;
    value: T | null;
    allLabel: string;
    options: TableFilterOption<T>[];
    onChange: (value: T | null) => void;
    widthClassName?: string;
    contentClassName?: string;
    /**
     * Which side the menu opens toward. "left" (default) anchors the menu's
     * right edge to the button and extends leftward; "right" anchors the menu's
     * left edge to the button and extends rightward.
     */
    align?: "left" | "right";
}) {
    const [open, setOpen] = useState(false);
    const selected = options.find((option) => option.value === value);

    return (
        <Dropdown open={open} onOpenChange={setOpen}>
            <DropdownTrigger asChild>
                <button
                    type="button"
                    aria-label={label}
                    title={selected?.label ?? label}
                    className={`flex h-[18px] w-[22px] items-center justify-center rounded-sm transition-colors ${
                        value
                            ? `text-gray-700 ${LIQUID_GLASS_HOVER_CLASS} hover:text-gray-900`
                            : `text-gray-400 ${LIQUID_GLASS_HOVER_CLASS} hover:text-gray-700`
                    }`}
                >
                    <ChevronDown
                        className={`h-3 w-3 transition-transform ${
                            open ? "rotate-180" : ""
                        }`}
                    />
                </button>
            </DropdownTrigger>
            <DropdownContent
                align={align === "right" ? "start" : "end"}
                className={cn("overflow-hidden", widthClassName, contentClassName)}
            >
                <DropdownItem
                    selected={value === null}
                    onSelect={() => onChange(null)}
                    className="flex w-full items-center justify-between px-3 py-2"
                >
                    {allLabel}
                    {!value && <Check className="h-3.5 w-3.5 text-gray-400" />}
                </DropdownItem>
                {options.length > 0 && (
                    <DropdownSeparator className="-mx-1 bg-white/60" />
                )}
                {options.map((option) => {
                    const Icon = option.icon;

                    return (
                        <DropdownItem
                            key={option.value}
                            selected={value === option.value}
                            onSelect={() => onChange(option.value)}
                            className="flex w-full items-center justify-between px-3 py-2"
                        >
                            <span
                                className={`truncate pr-2 ${
                                    Icon
                                        ? "inline-flex items-center gap-1.5 font-medium"
                                        : ""
                                } ${option.className ?? ""}`}
                            >
                                {Icon && (
                                    <Icon className="h-3.5 w-3.5 shrink-0" />
                                )}
                                {option.label}
                            </span>
                            {value === option.value && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-gray-400" />
                            )}
                        </DropdownItem>
                    );
                })}
            </DropdownContent>
        </Dropdown>
    );
}

const SORT_OPTIONS: TableFilterOption<TableSortDirection>[] = [
    { value: "asc", label: "Ascending" },
    { value: "desc", label: "Descending" },
];

/** Ascending/descending sort menu for a column header. */
export function TableSortFilter({
    allLabel = "Default Order",
    widthClassName = "w-40",
    ...props
}: {
    label: string;
    value: TableSortDirection | null;
    onChange: (value: TableSortDirection | null) => void;
    allLabel?: string;
    widthClassName?: string;
    align?: "left" | "right";
}) {
    return (
        <TableFilters
            {...props}
            allLabel={allLabel}
            widthClassName={widthClassName}
            options={SORT_OPTIONS}
        />
    );
}

export function SkeletonLine({ className }: { className?: string }) {
    return (
        <div
            className={cn("h-3 rounded bg-gray-100 animate-pulse", className)}
        />
    );
}

export function SkeletonCheckbox({ className }: { className?: string }) {
    return (
        <div
            aria-hidden="true"
            className={cn(
                "mr-3 h-2.5 w-2.5 shrink-0 rounded bg-gray-100 animate-pulse",
                className,
            )}
        />
    );
}

const TABLE_ROW_SELECTOR = '[data-slot="table-row"]';

/**
 * A row's hover and selected fills have rounded ends (globals.css), except
 * where a selected row meets another: this marks each such join, so the two
 * read as one block. Rows are found at any depth, as a table may nest them
 * in folders or wrappers, and taken in the order they are shown, which CSS
 * `order` can make differ from the document's (DocTable interleaves its
 * folders and documents so). Only rows that touch join: one with something
 * between them, such as an open version list, keeps its corners.
 * `rowSelector` picks the rows: table rows by default, or another list's
 * (FileDirectory's) that marks its rows the same way.
 */
export function markJoinedSelectedRows(
    root: ParentNode,
    rowSelector = TABLE_ROW_SELECTOR,
) {
    const placed = Array.from(
        root.querySelectorAll<HTMLElement>(rowSelector),
        (row) => ({ row, rect: row.getBoundingClientRect() }),
    )
        // Stable, so rows drawn at the same place keep the document's order.
        .sort((a, b) => a.rect.top - b.rect.top);
    const joinedAbove = new Set<HTMLElement>();
    const joinedBelow = new Set<HTMLElement>();
    for (let index = 1; index < placed.length; index++) {
        const above = placed[index - 1];
        const current = placed[index];
        if (
            !above.row.hasAttribute("data-selected") ||
            !current.row.hasAttribute("data-selected")
        ) {
            continue;
        }
        const gap = current.rect.top - above.rect.bottom;
        if (Math.abs(gap) > 0.5) continue;
        joinedBelow.add(above.row);
        joinedAbove.add(current.row);
    }
    for (const { row } of placed) {
        row.toggleAttribute("data-joined-above", joinedAbove.has(row));
        row.toggleAttribute("data-joined-below", joinedBelow.has(row));
    }
}

/**
 * Marks the joins in `root` now, and again whenever its rows come and go or
 * are selected, before the browser paints the change. Returns the function
 * that stops watching.
 */
export function watchJoinedSelectedRows(
    root: HTMLElement,
    rowSelector = TABLE_ROW_SELECTOR,
): () => void {
    markJoinedSelectedRows(root, rowSelector);
    if (typeof MutationObserver === "undefined") return () => {};
    const observer = new MutationObserver(() =>
        markJoinedSelectedRows(root, rowSelector),
    );
    observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-selected"],
    });
    return () => observer.disconnect();
}

export function TableScrollArea({
    children,
    className,
    header,
    viewportOverlay,
    preserveGridBorder = false,
    scrollRef,
    onScroll,
}: DivProps & {
    header?: ReactNode;
    viewportOverlay?: ReactNode;
    preserveGridBorder?: boolean;
    scrollRef?: RefObject<HTMLDivElement | null>;
}) {
    // On a page sheet the table runs to the sheet's edges: its first cell's
    // own padding lines its checkboxes up with the header's title.
    const pageSurface = usePageSurface();
    const onSheet = pageSurface === "sheet";
    // Rows come and go, and are selected, after the table mounts; joins are
    // marked again on each change, before the browser paints it.
    const surfaceRef = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const root = surfaceRef.current;
        return root ? watchJoinedSelectedRows(root) : undefined;
    }, []);
    return (
        <div
            ref={surfaceRef}
            className={cn(
                "min-h-0 min-w-0 flex-1",
                onSheet
                    ? // On a page sheet (md up) the table runs to the sheet's
                      // edges, one with drawn grid lines too: globals.css
                      // drops its side and foot lines there. Below md there
                      // is no sheet, and it lines up with the top bar's 12px.
                      preserveGridBorder
                        ? "mx-3 mb-2 rounded-2xl md:mx-0 md:mb-0 md:rounded-none"
                        : "mb-2 md:mb-0"
                    : cn(
                          "mb-2 md:mb-3",
                          preserveGridBorder
                              ? // A table with drawn grid lines lines its
                                // outer border up with the page header: the
                                // title on the left and the header's buttons
                                // on the right, both 12px in.
                                "mx-3 rounded-2xl"
                              : // Otherwise the first column's own 12px
                                // padding puts its checkbox or text in line
                                // with the title; the surface's clear 1px
                                // border is let past the page's edge.
                                "-mx-px",
                          // An open page runs to the window's edge.
                          pageSurface === "open" && "md:mr-3",
                      ),
                className,
            )}
        >
            <div
                className={cn(
                    "flex h-full min-h-0 min-w-0 flex-col overflow-hidden",
                    TABLE_SURFACE_CLASS,
                    preserveGridBorder && "tabular-review-table-surface rounded-2xl",
                )}
            >
                <div className="relative flex min-h-0 min-w-0 flex-1">
                    <div
                        ref={scrollRef}
                        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto overscroll-x-none"
                        onScroll={onScroll}
                    >
                        {header && (
                            <div className="table-sticky-header sticky top-0 z-[70] w-max min-w-full shrink-0">
                                {header}
                            </div>
                        )}
                        {children}
                    </div>
                    {viewportOverlay}
                </div>
            </div>
        </div>
    );
}

export function TableHeaderRow({ children, className, ...props }: DivProps) {
    return (
        <div
            className={cn(
                "z-[70] flex h-10 min-w-max items-center pr-3 text-xs font-medium text-gray-700 select-none",
                className,
            )}
            {...props}
        >
            {children}
        </div>
    );
}

export function TableRow({
    children,
    className,
    interactive = true,
    selected = false,
    onContextMenu,
    rightClickDropdown,
    ...props
}: DivProps & {
    interactive?: boolean;
    selected?: boolean;
    /**
     * Dropdown items for this row's right-click menu, rendered inside a
     * `DropdownAtPoint` at the cursor.
     */
    rightClickDropdown?: ReactNode | ((close: () => void) => ReactNode);
}) {
    const [menuPoint, setMenuPoint] = useState<{
        x: number;
        y: number;
    } | null>(null);

    useEffect(() => {
        if (!menuPoint) return;
        function handleCloseRowActions() {
            setMenuPoint(null);
        }
        document.addEventListener(
            CLOSE_ROW_ACTIONS_EVENT,
            handleCloseRowActions,
        );
        return () => {
            document.removeEventListener(
                CLOSE_ROW_ACTIONS_EVENT,
                handleCloseRowActions,
            );
        };
    }, [menuPoint]);

    function closeRightClickDropdown() {
        setMenuPoint(null);
    }

    function handleContextMenu(e: ReactMouseEvent<HTMLDivElement>) {
        onContextMenu?.(e);
        if (!rightClickDropdown || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        closeRowActionMenus();
        setMenuPoint({ x: e.clientX, y: e.clientY });
    }

    return (
        <>
            <div
                data-slot="table-row"
                data-selected={selected ? "true" : undefined}
                className={cn(
                    "group flex h-10 min-w-max items-center pr-3 transition-colors",
                    interactive && "cursor-pointer",
                    interactive && !selected && LIQUID_GLASS_HOVER_CLASS,
                    selected && LIQUID_GLASS_SELECTED_CLASS,
                    className,
                )}
                onContextMenu={handleContextMenu}
                {...props}
            >
                {children}
            </div>
            {menuPoint && rightClickDropdown && canPortalToDocument() && (
                <DropdownAtPoint
                    point={menuPoint}
                    onClose={closeRightClickDropdown}
                    className="w-48"
                    // React events bubble through the portal to the row.
                    onClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.preventDefault()}
                >
                    {typeof rightClickDropdown === "function"
                        ? rightClickDropdown(closeRightClickDropdown)
                        : rightClickDropdown}
                </DropdownAtPoint>
            )}
        </>
    );
}

export function TableStickyCell({
    children,
    className,
    style,
    widthClassName = TABLE_PRIMARY_CELL_WIDTH_CLASS,
    bgClassName,
    header = false,
    hover = true,
}: DivProps & {
    widthClassName?: string;
    bgClassName?: string;
    header?: boolean;
    hover?: boolean;
}) {
    return (
        <div
            style={style}
            className={cn(
                "sticky left-0 z-[60] flex pl-3 pr-2 text-left",
                "table-sticky-cell",
                widthClassName,
                bgClassName,
                header
                    ? "z-[80] items-center self-stretch"
                    : "py-2 transition-colors",
                !header && hover && LIQUID_GLASS_GROUP_HOVER_CLASS,
                className,
            )}
        >
            {children}
        </div>
    );
}

export function TablePrimaryCell({
    children,
    className,
    style,
    widthClassName = TABLE_PRIMARY_CELL_WIDTH_CLASS,
    bgClassName,
    selected,
    onSelectionChange,
    selectionIndicator,
    checkboxTitle,
    label,
    editing = false,
    editValue,
    onEditValueChange,
    onEditCommit,
    onEditCancel,
}: DivProps & {
    widthClassName?: string;
    bgClassName?: string;
    selected: boolean;
    onSelectionChange: () => void;
    selectionIndicator?: ReactNode;
    checkboxTitle?: string;
    label?: ReactNode;
    editing?: boolean;
    editValue?: string;
    onEditValueChange?: (value: string) => void;
    onEditCommit?: () => void;
    onEditCancel?: () => void;
}) {
    const content =
        label !== undefined ? (
            editing ? (
                <input
                    autoFocus
                    value={editValue ?? ""}
                    onChange={(e) => onEditValueChange?.(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") onEditCommit?.();
                        if (e.key === "Escape") onEditCancel?.();
                    }}
                    onBlur={onEditCommit}
                    onClick={(e) => e.stopPropagation()}
                    className="min-w-0 flex-1 text-xs text-gray-800 bg-transparent outline-none"
                />
            ) : (
                <span className="min-w-0 flex-1 truncate text-xs text-gray-800">
                    {label}
                </span>
            )
        ) : (
            children
        );

    return (
        <TableStickyCell
            style={style}
            widthClassName={widthClassName}
            bgClassName={selected ? LIQUID_GLASS_SELECTED_CLASS : bgClassName}
            className={className}
            hover={!selected}
        >
            <div className="flex min-w-0 items-center">
                {selectionIndicator ?? (
                    <input
                        type="checkbox"
                        checked={selected}
                        onChange={onSelectionChange}
                        onClick={(e) => e.stopPropagation()}
                        className={TABLE_CHECKBOX_CLASS}
                        title={checkboxTitle}
                        aria-label={
                            checkboxTitle ??
                            (typeof label === "string"
                                ? `Select ${label}`
                                : undefined)
                        }
                    />
                )}
                {content}
            </div>
        </TableStickyCell>
    );
}

export function TableHeaderCell({ children, className, ...props }: DivProps) {
    return (
        <div
            className={cn("flex shrink-0 items-center text-left", className)}
            {...props}
        >
            {children}
        </div>
    );
}

export function TableCell({ children, className, ...props }: DivProps) {
    return (
        <div
            className={cn("shrink-0 truncate text-xs text-gray-500", className)}
            {...props}
        >
            {children}
        </div>
    );
}

export function TableBody({ children, className, ...props }: DivProps) {
    return (
        <div className={cn("flex-1", className)} {...props}>
            {children}
        </div>
    );
}

export function TableEmptyState({
    children,
    className,
}: {
    children: ReactNode;
    className?: string;
}) {
    return (
        <div
            className={cn(
                "mx-auto flex w-full max-w-[260px] flex-1 flex-col items-start justify-center py-24 text-left",
                className,
            )}
        >
            {children}
        </div>
    );
}
