import { useMarkdownCheckpoint } from "./markdownCheckpoint";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { useReasoningDisclosure, DocEditBlockUI, DocFindBlockUI, DocReadBlockUI, EventSourceUI } from "@mike/ui";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download, Loader2 } from "lucide-react";
import {
    EventDisclosureButton,
    EventLabel,
} from "@/app/components/assistant/message/EventDisclosure";
import Link from "next/link";
import {
    FolderSkeuoIcon,
    WorkflowSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import { VersionChip } from "@/app/components/shared/VersionChip";
import { API_BASE } from "@/app/lib/mikeApi";
import { authenticatedFetch } from "@/app/lib/authEvents";
import type { AssistantEvent } from "../../shared/types";
import { FileTypeIcon } from "../../shared/FileTypeIcon";
import { RESPONSE_GLASS_SURFACE, withoutMarkdownNode } from "./messageStyles";
import { SourceTypeIcon } from "./CitationSources";

const THINKING_PHRASES = [
    "Thinking...",
    "Pondering...",
    "Analyzing...",
    "Reviewing...",
    "Reasoning...",
];

// ---------------------------------------------------------------------------
// Event block primitives
// ---------------------------------------------------------------------------

function EventConnector() {
    return (
        <div
            aria-hidden="true"
            data-slot="event-connector"
            className="absolute w-[1px] bg-gray-300 top-[14px] left-[3px] translate-x-[-50%] h-[calc(100%+10px)]"
        />
    );
}

export function EventBlock({
    showConnector,
    isStreaming,
    dotColor = "green",
    children,
}: {
    showConnector?: boolean;
    isStreaming?: boolean;
    dotColor?: "green" | "gray" | "red";
    children: ReactNode;
}) {
    const dotColorClass =
        dotColor === "green"
            ? "bg-green-400 shadow-[0_1px_3px_rgba(15,23,42,0.15),inset_0_1px_0_rgba(255,255,255,0.5)]"
            : dotColor === "red"
              ? "bg-red-400 shadow-[0_1px_3px_rgba(15,23,42,0.15),inset_0_1px_0_rgba(255,255,255,0.5)]"
              : "bg-gray-500 shadow-[0_1px_3px_rgba(15,23,42,0.15)]";
    return (
        <div className="flex items-start text-sm font-serif text-gray-500 relative">
            {showConnector && <EventConnector />}
            {isStreaming ? (
                <div className="mt-2 w-1.5 h-1.5 shrink-0 rounded-full border border-gray-400 border-t-transparent animate-spin" />
            ) : (
                <div
                    className={`mt-2 w-1.5 h-1.5 shrink-0 rounded-full ${dotColorClass}`}
                />
            )}
            <div className="ml-2 min-w-0 flex-1 whitespace-normal break-words">
                {children}
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------

export function ReasoningContent({
    text,
    label = "Thought process",
    streaming = false,
}: {
    text: string;
    label?: string;
    streaming?: boolean;
}) {
    const {richText, plainTail} = useMarkdownCheckpoint(text, streaming);
    const viewportRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const [hasMoreBelow, setHasMoreBelow] = useState(false);
    const hasMoreBelowRef = useRef(false);

    useEffect(() => {
        const viewport = viewportRef.current;
        const content = contentRef.current;
        if (!viewport || !content) return;

        let frame: number | null = null;
        let disposed = false;
        const measure = () => {
            frame = null;
            if (disposed) return;
            const visible =
                viewport.scrollHeight > viewport.clientHeight &&
                viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 2;
            // Streaming can trigger many layout notifications. Dispatch only
            // when visibility changes, rather than on every incoming chunk.
            if (visible === hasMoreBelowRef.current) return;
            hasMoreBelowRef.current = visible;
            setHasMoreBelow(visible);
        };
        const scheduleMeasure = () => {
            if (!disposed && frame === null) {
                frame = requestAnimationFrame(measure);
            }
        };
        const observer = new ResizeObserver(scheduleMeasure);
        observer.observe(viewport);
        observer.observe(content);
        viewport.addEventListener("scroll", scheduleMeasure, { passive: true });
        scheduleMeasure();
        return () => {
            disposed = true;
            observer.disconnect();
            viewport.removeEventListener("scroll", scheduleMeasure);
            if (frame !== null) cancelAnimationFrame(frame);
        };
    }, []);

    return (
        <div className="relative mt-2">
            <div
                ref={viewportRef}
                role="region"
                aria-label={label}
                tabIndex={0}
                className="max-h-36 overflow-y-auto overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
            >
                <div
                    ref={contentRef}
                    className="text-sm font-serif text-gray-400 prose prose-sm max-w-none [&>*]:text-gray-400 [&>*]:text-sm"
                >
                    <ReasoningMarkdown text={richText} />
                    {plainTail && <span className="whitespace-pre-wrap">{plainTail}</span>}
                </div>
            </div>
            {hasMoreBelow && (
                <div
                    aria-hidden="true"
                    data-slot="reasoning-scroll-fade"
                    className="activity-scroll-fade pointer-events-none absolute inset-x-0 bottom-0 h-12"
                />
            )}
        </div>
    );
}

const ReasoningMarkdown = memo(function ReasoningMarkdown({text}: {text: string}) {
    return (<ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                            code: (props) => (
                                <code
                                    className="font-serif text-gray-600"
                                    {...withoutMarkdownNode(props)}
                                />
                            ),
                        }}
                    >
                        {text}
                    </ReactMarkdown>);
});

export function ReasoningBlock({
    text,
    isStreaming,
    showConnector,
}: {
    text: string;
    isStreaming: boolean;
    showConnector?: boolean;
}) {
    const { isContentOpen, toggleContent } = useReasoningDisclosure(isStreaming);
    const [thinkingIndex, setThinkingIndex] = useState(0);

    useEffect(() => {
        if (!isStreaming) return;
        const interval = setInterval(() => {
            setThinkingIndex((i) => (i + 1) % THINKING_PHRASES.length);
        }, 2000);
        return () => clearInterval(interval);
    }, [isStreaming]);

    return (
        <EventBlock
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor="gray"
        >
            <EventDisclosureButton
                open={isContentOpen}
                onToggle={toggleContent}
                label={
                    isStreaming
                        ? THINKING_PHRASES[thinkingIndex]
                        : "Thought process"
                }
            />
            {isContentOpen && <ReasoningContent text={text} streaming={isStreaming} />}
        </EventBlock>
    );
}

export function DocReadBlock({
    filename,
    onClick,
    showConnector,
    isStreaming,
    interrupted,
    showFileIcon = true,
}: {
    filename: string;
    onClick?: () => void;
    showConnector?: boolean;
    isStreaming?: boolean;
    /** The turn ended before the read reported its result. */
    interrupted?: boolean;
    showFileIcon?: boolean;
}) {
    return (
        <DocReadBlockUI
            filename={filename}
            fileIcon={
                showFileIcon ? (
                    <FileTypeIcon fileType={filename} className="h-3.5 w-3.5" />
                ) : undefined
            }
            onClick={onClick}
            showConnector={showConnector}
            isStreaming={isStreaming}
            interrupted={interrupted}
        />
    );
}

export function DocFindBlock({
    filename,
    query,
    totalMatches,
    isStreaming,
    interrupted,
    showConnector,
    onClick,
}: {
    filename: string;
    query: string;
    totalMatches: number;
    isStreaming?: boolean;
    /** The turn ended before the find reported its matches. */
    interrupted?: boolean;
    showConnector?: boolean;
    onClick?: () => void;
}) {
    return (
        <DocFindBlockUI
            filename={filename}
            query={query}
            totalMatches={totalMatches}
            isStreaming={isStreaming}
            interrupted={interrupted}
            showConnector={showConnector}
            onClick={onClick}
        />
    );
}

export function DocCreatedBlock({
    filename,
    showConnector,
    isStreaming,
    interrupted,
    onClick,
}: {
    filename: string;
    showConnector?: boolean;
    isStreaming?: boolean;
    /** The turn ended before the document was reported as created. */
    interrupted?: boolean;
    onClick?: () => void;
}) {
    return (
        <EventBlock
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor={interrupted ? "gray" : "green"}
        >
            <div className="flex min-w-0 items-center gap-1.5">
                <EventLabel className="shrink-0">
                    {isStreaming
                        ? "Creating"
                        : interrupted
                          ? "Creation stopped"
                          : "Created"}
                </EventLabel>
                {isStreaming || !onClick ? (
                    <span className="flex min-w-0 items-center gap-1.5">
                        <FileTypeIcon
                            fileType={filename}
                            className="h-3.5 w-3.5"
                        />
                        <span className="truncate">
                            {isStreaming ? `${filename}...` : filename}
                        </span>
                    </span>
                ) : (
                    <button
                        type="button"
                        onClick={onClick}
                        className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left transition-colors hover:text-gray-700"
                    >
                        <FileTypeIcon
                            fileType={filename}
                            className="h-3.5 w-3.5"
                        />
                        <span className="truncate">{filename}</span>
                    </button>
                )}
            </div>
        </EventBlock>
    );
}

export function DocReplicatedBlock({
    filename,
    count,
    copies,
    showConnector,
    isStreaming,
    hasError,
    interrupted,
    onOpenCopy,
}: {
    filename: string;
    /**
     * How many consecutive replicates of this same source got collapsed
     * into this block. ≥ 1; only rendered when > 1.
     */
    count: number;
    copies?: {
        new_filename: string;
        document_id: string;
        version_id: string;
    }[];
    showConnector?: boolean;
    isStreaming?: boolean;
    hasError?: boolean;
    /** The turn ended before the replication reported its result. */
    interrupted?: boolean;
    onOpenCopy?: (copy: {
        new_filename: string;
        document_id: string;
        version_id: string;
    }) => void;
}) {
    const label = isStreaming
        ? "Replicating"
        : hasError
          ? "Replication failed"
          : interrupted
            ? "Replication stopped"
            : "Replicated";
    const suffix =
        !isStreaming && !hasError && !interrupted && count > 1
            ? ` ${count} times`
            : isStreaming
              ? "..."
              : "";
    return (
        <EventBlock
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor={hasError ? "red" : interrupted ? "gray" : "green"}
        >
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <EventLabel className="shrink-0">{label}</EventLabel>
                {!isStreaming && copies?.length ? (
                    copies.map((copy, index) => (
                        <span
                            key={copy.document_id}
                            className="flex min-w-0 items-center gap-1.5"
                        >
                            {index > 0 && <span aria-hidden="true">,</span>}
                            <FileTypeIcon
                                fileType={copy.new_filename}
                                className="h-3.5 w-3.5 shrink-0"
                            />
                            {onOpenCopy ? (
                                <button
                                    type="button"
                                    onClick={() => onOpenCopy(copy)}
                                    className="min-w-0 cursor-pointer truncate text-left transition-colors hover:text-gray-700"
                                >
                                    {copy.new_filename}
                                </button>
                            ) : (
                                <span className="truncate">
                                    {copy.new_filename}
                                </span>
                            )}
                        </span>
                    ))
                ) : (
                    <span className="flex min-w-0 items-center gap-1.5">
                        <FileTypeIcon
                            fileType={filename}
                            className="h-3.5 w-3.5 shrink-0"
                        />
                        <span className="truncate">{filename}</span>
                        {suffix ? <span className="shrink-0">{suffix}</span> : null}
                    </span>
                )}
            </div>
        </EventBlock>
    );
}

export function DocDownloadBlock({
    filename,
    download_url,
    onOpen,
    isReloading = false,
    versionNumber,
}: {
    filename: string;
    download_url: string;
    onOpen?: () => void;
    isReloading?: boolean;
    versionNumber?: number | null;
}) {
    const extMatch = filename.match(/\.(\w+)$/);
    const rawBasename = extMatch
        ? filename.slice(0, -extMatch[0].length)
        : filename;
    // Strip any legacy "[Edited V3]" suffix that may still be baked into
    // older saved download filenames — the version is surfaced as a
    // separate tag now.
    const basename = rawBasename.replace(/\s*\[Edited V\d+\]\s*$/, "").trim();
    // Only backend-relative URLs are accepted. Downloads stay on the
    // same-origin gateway so HttpOnly auth cookies are never sent elsewhere.
    const isSafeHref = download_url.startsWith("/");
    const href = isSafeHref ? `${API_BASE}${download_url}` : null;
    const [busy, setBusy] = useState(false);

    const handleDownload = async (e?: {
        stopPropagation?: () => void;
        preventDefault?: () => void;
    }) => {
        e?.stopPropagation?.();
        e?.preventDefault?.();
        if (busy || isReloading || !href) return;
        setBusy(true);
        try {
            const resp = await authenticatedFetch(href);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            const blobUrl = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
        } finally {
            setBusy(false);
        }
    };

    const spinning = busy || isReloading;

    // Scale with the chat column rather than the viewport: a docked panel
    // can be narrow on a wide screen. The name truncates beside the download
    // button; the full name stays available as a tooltip.
    const body = (
        <div className="flex items-center gap-2 px-3 py-2.5 min-w-0 flex-1 @md:gap-3 @md:px-4 @md:py-3">
            <FileTypeIcon fileType={filename} className="h-3.5 w-3.5 @md:h-4 @md:w-4" />
            <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 min-w-0">
                    <p
                        title={basename}
                        className="min-w-0 truncate text-sm font-serif text-gray-900 @md:text-lg"
                    >
                        {basename}
                    </p>
                    <VersionChip n={versionNumber} size="lg" />
                </div>
            </div>
        </div>
    );

    const downloadIcon = spinning ? (
        <div
            aria-disabled
            className="shrink-0 flex items-center bg-white/25 px-4 text-gray-400 cursor-not-allowed @md:px-6"
        >
            <Loader2 className="size-3 animate-spin @md:size-[13px]" />
        </div>
    ) : (
        <button
            type="button"
            onClick={handleDownload}
            aria-label={`Download ${filename}`}
            className="shrink-0 flex items-center bg-white/25 px-4 text-gray-500 transition-colors hover:bg-white/55 hover:text-gray-700 cursor-pointer @md:px-6"
        >
            <Download className="size-3 @md:size-[13px]" />
        </button>
    );

    if (onOpen) {
        return (
            <div
                className={`@container flex items-stretch overflow-hidden w-full font-serif ${RESPONSE_GLASS_SURFACE}`}
            >
                <button
                    type="button"
                    onClick={onOpen}
                    className="flex items-stretch flex-1 min-w-0 text-left transition-colors hover:bg-white/45 cursor-pointer"
                >
                    {body}
                </button>
                {downloadIcon}
            </div>
        );
    }

    if (spinning) {
        return (
            <div
                className={`@container flex items-stretch overflow-hidden w-full font-serif ${RESPONSE_GLASS_SURFACE}`}
            >
                {body}
                {downloadIcon}
            </div>
        );
    }

    return (
        <div
            className={`@container flex items-stretch overflow-hidden w-full font-serif ${RESPONSE_GLASS_SURFACE}`}
        >
            <button
                type="button"
                onClick={handleDownload}
                className="flex items-stretch flex-1 min-w-0 text-left transition-colors hover:bg-white/45 cursor-pointer"
            >
                {body}
            </button>
            {downloadIcon}
        </div>
    );
}

export function WorkflowAppliedBlock({
    title,
    showConnector,
    onClick,
}: {
    title: string;
    showConnector?: boolean;
    onClick?: () => void;
}) {
    return (
        <EventBlock showConnector={showConnector} dotColor="green">
            <div className="flex min-w-0 items-center gap-1.5">
                <EventLabel className="shrink-0">Read</EventLabel>
                {onClick ? (
                    <button
                        type="button"
                        onClick={onClick}
                        aria-label={`Open workflow ${title}`}
                        className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left transition-colors hover:text-gray-700"
                    >
                        <WorkflowSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{title}</span>
                    </button>
                ) : (
                    <span className="flex min-w-0 items-center gap-1.5">
                        <WorkflowSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{title}</span>
                    </span>
                )}
            </div>
        </EventBlock>
    );
}

const plural = (count: number, one: string, many: string) =>
    `${count} ${count === 1 ? one : many}`;

type WorkspaceAction = Extract<AssistantEvent, { type: "workspace_action" }>;

const WORKSPACE_ACTION_DONE: Record<WorkspaceAction["action"], string> = {
    list: "Listed",
    read: "Read",
    create: "Created",
    update: "Updated",
    delete: "Deleted",
};
const WORKSPACE_ACTION_FAILED: Record<WorkspaceAction["action"], string> = {
    list: "Could not list projects",
    read: "Could not read project",
    create: "Could not create project",
    update: "Could not update project",
    delete: "Could not delete project",
};

/**
 * Something the assistant did to the workspace itself: a project it listed,
 * read, created, changed or deleted. A project that still exists links to
 * its page; the reason for a refusal is the server's own sentence.
 */
export function WorkspaceActionBlock({
    event,
    showConnector,
}: {
    event: WorkspaceAction;
    showConnector?: boolean;
}) {
    const failed = event.status === "error";
    const name = event.name?.trim();
    const linked =
        !failed && event.action !== "delete" && !!event.resource_id && !!name;
    const subject = name ? (
        <>
            <FolderSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
        </>
    ) : null;
    return (
        <EventBlock
            showConnector={showConnector}
            dotColor={failed ? "red" : "green"}
        >
            <div className="flex min-w-0 items-center gap-1.5">
                <EventLabel className="shrink-0">
                    {failed
                        ? WORKSPACE_ACTION_FAILED[event.action]
                        : WORKSPACE_ACTION_DONE[event.action]}
                </EventLabel>
                {event.action === "list" && !failed ? (
                    <span>{plural(event.count ?? 0, "project", "projects")}</span>
                ) : linked ? (
                    <Link
                        href={`/projects/${event.resource_id}`}
                        aria-label={`Open project ${name}`}
                        className="flex min-w-0 items-center gap-1.5 rounded transition-colors hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                    >
                        {subject}
                    </Link>
                ) : (
                    subject && (
                        <span className="flex min-w-0 items-center gap-1.5">
                            {subject}
                        </span>
                    )
                )}
            </div>
            {failed && event.error && (
                <p className="mt-0.5 text-xs text-red-600">{event.error}</p>
            )}
        </EventBlock>
    );
}

type CitedSource = Extract<
    AssistantEvent,
    { type: "citations_recorded" }
>["sources"][number];

/** A cite_sources call: what the answer recorded as its citations. */
export function CitationsRecordedBlock({
    refs,
    removedRefs = [],
    sources,
    quotesNotFound,
    rejected,
    isStreaming,
    interrupted,
    showConnector,
    openSource,
}: {
    refs: number[];
    removedRefs?: number[];
    sources: CitedSource[];
    quotesNotFound: number;
    rejected: number;
    isStreaming?: boolean;
    /** The turn ended before the call reported its result. */
    interrupted?: boolean;
    showConnector?: boolean;
    /** Opens a source, when its citation can be opened. */
    openSource?: (source: CitedSource) => (() => void) | undefined;
}) {
    const recorded = refs.length > 0;
    const changes = [
        removedRefs.length > 0 && `Removed ${plural(removedRefs.length, "citation", "citations")}`,
        recorded && `${removedRefs.length ? "recorded" : "Recorded"} ${plural(refs.length, "citation", "citations")}`,
    ].filter(Boolean).join(" and ");
    const failed = !isStreaming && !interrupted && !changes;
    const showsSources = recorded && !isStreaming && sources.length > 0;
    const label = isStreaming
        ? "Recording citations"
        : interrupted
          ? "Citation recording stopped"
          : changes || "Could not record citations";
    const problems =
        isStreaming || interrupted
            ? []
            : [
                  quotesNotFound > 0 &&
                      `${plural(quotesNotFound, "quote", "quotes")} not found in the source`,
                  rejected > 0 &&
                      `${plural(rejected, "citation", "citations")} refused`,
              ].filter((problem): problem is string => !!problem);
    return (
        <EventBlock
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor={failed ? "red" : interrupted ? "gray" : "green"}
        >
            {/* One flex row like the read step's, so each source's icon and
                name sit on the label's line; several sources wrap. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <EventLabel className="shrink-0">
                    {label}
                    {isStreaming ? "..." : null}
                    {showsSources ? " from" : null}
                </EventLabel>
                {showsSources ? (
                    <>
                        {sources.map((source, index) => (
                            <span
                                key={source.ref}
                                className="flex min-w-0 max-w-full items-center"
                            >
                                <EventSourceUI
                                    name={source.name}
                                    icon={
                                        <SourceTypeIcon
                                            type={source.type}
                                            filename={source.name}
                                        />
                                    }
                                    onClick={openSource?.(source)}
                                />
                                {index < sources.length - 1 ? (
                                    <span aria-hidden="true">,</span>
                                ) : null}
                            </span>
                        ))}
                    </>
                ) : null}
            </div>
            {problems.length > 0 ? (
                <span className="block">{problems.join("; ")}</span>
            ) : null}
        </EventBlock>
    );
}

export function AskInputsBlock({
    event,
    response,
    showConnector,
}: {
    event: Extract<AssistantEvent, { type: "ask_inputs" }>;
    response?: Extract<AssistantEvent, { type: "ask_inputs_response" }>;
    showConnector?: boolean;
}) {
    const [isOpen, setIsOpen] = useState(!response);
    const responseById = new Map(
        response?.responses.map((item) => [item.id, item]) ?? [],
    );
    const onlyApprovals = event.items.every((item) => item.kind === "approval");
    const label = onlyApprovals
        ? response
            ? "Asked for approval"
            : "Asking for approval"
        : response
          ? "Asked for input"
          : "Asking for input";
    return (
        <EventBlock
            showConnector={showConnector}
            dotColor={response ? "green" : "gray"}
        >
            <EventDisclosureButton
                open={isOpen}
                onToggle={() => setIsOpen((open) => !open)}
                label={label}
            />
            {isOpen && (
                <div className="mt-2 space-y-2 text-gray-800">
                    {event.items.map((item, index) => {
                        const itemResponse = responseById.get(item.id);
                        const responseText = (() => {
                            if (!itemResponse) return null;
                            if (itemResponse.kind === "approval")
                                return itemResponse.decision === "approve"
                                    ? "Approved"
                                    : "Rejected";
                            if (itemResponse.skipped) return "Skipped";
                            if (itemResponse.kind === "multi_choice") {
                                return itemResponse.answers?.join(", ") ?? "";
                            }
                            if (itemResponse.kind !== "documents") {
                                return itemResponse.answer ?? "";
                            }
                            const filenames = itemResponse.filenames;
                            return filenames.length
                                ? filenames.join(", ")
                                : "No documents attached";
                        })();
                        return (
                            <div key={item.id}>
                                <p className="text-xs text-gray-500">
                                    {index + 1}.{" "}
                                    {item.kind === "documents"
                                        ? "Documents"
                                        : item.kind === "approval"
                                          ? "Approval"
                                          : "Question"}
                                </p>
                                <p className="mt-0.5 [overflow-wrap:anywhere]">
                                    {item.kind === "documents"
                                        ? item.document_types.join(", ") ||
                                          "Documents requested"
                                        : item.kind === "approval"
                                          ? `${item.connector_name}: ${item.title}`
                                          : item.question}
                                </p>
                                {responseText !== null && (
                                    <p className="mt-0.5 text-gray-600">
                                        {responseText}
                                    </p>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </EventBlock>
    );
}

export type CourtListenerBlockItem = {
    caseName: string | null;
    citation: string | null;
    dateFiled?: string | null;
    url?: string | null;
    query?: string;
    totalMatches?: number;
    hasError?: boolean;
};

export function CourtListenerBlock({
    label,
    detail,
    isStreaming,
    hasError,
    interrupted,
    showConnector,
    items,
}: {
    label: string;
    detail?: string;
    isStreaming?: boolean;
    hasError?: boolean;
    /** The turn ended before the call reported its result. */
    interrupted?: boolean;
    showConnector?: boolean;
    items?: CourtListenerBlockItem[];
}) {
    const [isOpen, setIsOpen] = useState(false);
    const hasItems = !!items && items.length > 0;
    return (
        <EventBlock
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor={hasError ? "red" : interrupted ? "gray" : "green"}
        >
            {hasItems ? (
                <EventDisclosureButton
                    open={isOpen}
                    onToggle={() => setIsOpen((v) => !v)}
                    label={label}
                    detail={detail}
                    isStreaming={isStreaming}
                />
            ) : (
                <>
                    <EventLabel>{label}</EventLabel>
                    {detail ? <span>&nbsp;{detail}</span> : null}
                    {isStreaming ? <span>...</span> : null}
                </>
            )}
            {isOpen && hasItems && (
                <ul className="mt-2 flex flex-col gap-1 text-sm font-serif text-gray-500">
                    {items!.map((item, idx) => {
                        const label = [item.caseName, item.citation]
                            .filter(Boolean)
                            .join(", ");
                        const primary = label || item.url || "Unknown case";
                        // A stopped call never reported these searches, so
                        // they are named, not claimed as done.
                        const searchText = item.query
                            ? `${interrupted ? "Search for" : "Searched for"} "${item.query}" in ${primary}${
                                  typeof item.totalMatches === "number"
                                      ? ` (${item.totalMatches} ${
                                            item.totalMatches === 1
                                                ? "match"
                                                : "matches"
                                        })`
                                      : ""
                              }`
                            : null;
                        return (
                            <li key={idx}>
                                <div
                                    className={
                                        item.hasError ? "text-red-500" : ""
                                    }
                                >
                                    {item.url ? (
                                        <a
                                            href={item.url}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="hover:text-gray-700 hover:underline underline-offset-2"
                                        >
                                            {searchText ?? primary}
                                        </a>
                                    ) : searchText ? (
                                        <span>{searchText}</span>
                                    ) : (
                                        <span>{primary}</span>
                                    )}
                                </div>
                            </li>
                        );
                    })}
                </ul>
            )}
        </EventBlock>
    );
}

export function DocEditBlock({
    filename,
    showConnector,
    isStreaming,
    hasError,
    interrupted,
    onClick,
}: {
    filename: string;
    showConnector?: boolean;
    isStreaming?: boolean;
    hasError?: boolean;
    /** The turn ended before the edit reported its result. */
    interrupted?: boolean;
    onClick?: () => void;
}) {
    const label = isStreaming
        ? "Editing"
        : hasError
          ? "Edit failed"
          : interrupted
            ? "Edit stopped"
            : "Edited";

    return (
        <DocEditBlockUI
            label={label}
            filename={filename}
            fileIcon={
                <FileTypeIcon fileType={filename} className="h-3.5 w-3.5" />
            }
            onClick={onClick}
            showConnector={showConnector}
            isStreaming={isStreaming}
            dotColor={hasError ? "red" : interrupted ? "gray" : "green"}
        />
    );
}
