"use client";

import { useLatestRef } from "@/app/hooks/useLatestRef";
import { useMarkdownCheckpoint } from "./message/markdownCheckpoint";
import { createCitationPreprocessor } from "./message/citationPreprocessor";
import { TextCardUI } from "@mike/ui";
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import type {
    AssistantEvent,
    Citation,
    EditAnnotation,
    EditTarget,
    PanelDocument,
} from "../shared/types";
import { ConnectorSkeuoIcon } from "@/app/components/shared/AppSidebarSkeuoIcons";
import { notifyError } from "@/app/lib/userFacingError";
import { useWorkspacePreferences } from "@/app/hooks/useWorkspacePreferences";
import { EditCard } from "./EditCard";
import { PreResponseWrapper } from "./PreResponseWrapper";
import { ResponseStatus, type StatusState } from "./message/ResponseStatus";
import { DocSearchBlock } from "./message/DocSearchBlock";
import { WebReadBlock, WebSearchBlock } from "./message/WebActivityBlock";
import {
    SubagentGroup,
    subagentTints,
    timelineStepCount,
    type DelegationEvent,
} from "./message/SubagentGroup";
import { responseDetailsText, subagentUsage } from "./message/responseDetails";
import {
    connectorToolLabel,
    eventErrorMessage,
    isRenderableEvent,
    toolCallLabel,
    withDelegationEvents,
} from "./message/eventUtils";
import { preprocessCitations, internalCaseHref } from "./message/citationUtils";
import { useSmoothedReveal } from "./message/useSmoothedReveal";
import { MarkdownContent } from "./message/MarkdownContent";
import { currentCitationSteps } from "@/app/lib/citationsRecorded";
import { CitationsBlock, buildCitationAppendix } from "./message/CitationSources";
import {
    EditCardsSection,
    EditsSavedAsCopyListener,
} from "./message/EditCardsSection";
import {
    AskInputsBlock,
    CourtListenerBlock,
    CitationsRecordedBlock,
    DocCreatedBlock,
    DocDownloadBlock,
    DocEditBlock,
    DocFindBlock,
    DocReadBlock,
    DocReplicatedBlock,
    EventBlock,
    ReasoningBlock,
    SkillAppliedBlock,
    type CourtListenerBlockItem,
} from "./message/EventBlocks";

const EMPTY_CITATIONS: Citation[] = [];

interface Props {
    events?: AssistantEvent[];
    isStreaming?: boolean;
    /**
     * The response has paused to ask the user for input or approval and is
     * still waiting. Nothing has been delivered yet, so the status icon holds
     * a neutral state and the copy button stays hidden.
     */
    awaitingInput?: boolean;
    isError?: boolean;
    /** Human-readable error text rendered alongside the red Mike icon. */
    errorMessage?: string;
    citations?: Citation[];
    activeCitation?: Citation | null;
    /** `siblings` are all the citations of the answer, this one included. */
    onCitationClick?: (citation: Citation, siblings: Citation[]) => void;
    onOpenCitationSource?: (citation: Citation) => void;
    onCaseClick?: (
        citation: Extract<AssistantEvent, { type: "case_citation" }>,
    ) => void;
    minHeight?: string;
    onSkillClick?: (skillId: string) => void;
    onEditViewClick?: (
        ann: EditAnnotation,
        filename: string,
        /** All the tracked changes of the answer, in the order of their cards. */
        siblings: EditTarget[],
    ) => void;
    /**
     * Opens the editor panel for a document without auto-highlighting any
     * specific edit. Used by the download card click — opening a doc to
     * read/download shouldn't jump the viewer to the first edit.
     */
    onOpenDocument?: (args: {
        documentId: string;
        filename: string;
        versionId: string | null;
        versionNumber: number | null;
    }) => void;
    /**
     * Fires immediately when the user clicks Accept / Reject (single card
     * or the bulk "Accept all" / "Reject all"), before the backend call.
     * Parents use this to flip download cards / editor viewers into a
     * "saving" state for the duration of the round-trip.
     */
    onEditResolveStart?: (args: {
        editId: string;
        documentId: string;
        verb: "accept" | "reject";
    }) => void;
    onEditResolved?: (args: {
        editId: string;
        documentId: string;
        status: "accepted" | "rejected";
        versionId: string | null;
        downloadUrl: string | null;
    }) => void;
    onEditError?: (args: {
        editId: string;
        documentId: string;
        versionId: string | null;
        message: string;
    }) => void;
    isDocReloading?: (documentId: string) => boolean;
    /**
     * True while an accept/reject request for this specific edit is in
     * flight. Used to disable just that edit's Accept/Reject controls
     * (sibling edits on the same doc stay clickable).
     */
    isEditReloading?: (editId: string) => boolean;
    /**
     * External override for individual edit statuses. When present, an
     * EditCard looks up its edit_id here and treats the mapped value
     * ("accepted" / "rejected") as authoritative — used so bulk-resolved
     * edits flip their per-card UI without per-card clicks.
     */
    resolvedEditStatuses?: Record<string, "accepted" | "rejected">;
}

function AssistantMessageImpl({
    events,
    isStreaming = false,
    awaitingInput = false,
    isError = false,
    errorMessage,
    citations = EMPTY_CITATIONS,
    activeCitation,
    onCitationClick,
    onOpenCitationSource,
    onCaseClick,
    minHeight = "0px",
    onSkillClick,
    onEditViewClick,
    onOpenDocument,
    onEditResolveStart,
    onEditResolved,
    onEditError,
    isDocReloading,
    isEditReloading,
    resolvedEditStatuses,
}: Props) {
    const contentDivRef = useRef<HTMLDivElement | null>(null);
    const [isCopied, setIsCopied] = useState(false);
    // Per-document override of the download URL, set as Accept/Reject resolves
    // each tracked change and produces a new version. The version goes with
    // it: the one the answer named may be gone once its changes are decided.
    const [resolvedOverrides, setResolvedOverrides] = useState<
        Record<string, { url: string; versionId: string | null }>
    >({});

    const handleEditResolved = (args: {
        editId: string;
        documentId: string;
        status: "accepted" | "rejected";
        versionId: string | null;
        downloadUrl: string | null;
    }) => {
        const { downloadUrl, versionId } = args;
        if (downloadUrl) {
            setResolvedOverrides((prev) => ({
                ...prev,
                [args.documentId]: { url: downloadUrl, versionId },
            }));
        }
        onEditResolved?.(args);
    };

    // Only a failed response turns the mark red: an explicit error event, or
    // the caller telling us the turn produced nothing / was interrupted. A
    // tool call that failed mid-turn still reports itself — its own block
    // keeps a red dot and its message — but the model usually recovers and
    // answers, so it must not brand the whole response an error.
    const errorEvent = (events ?? []).find(
        (event) => event.type === "error",
    ) as Extract<AssistantEvent, { type: "error" }> | undefined;
    const effectiveErrorMessage =
        errorMessage ??
        (errorEvent ? eventErrorMessage(errorEvent) : null) ??
        null;
    const hasError = isError || !!effectiveErrorMessage;
    const status: StatusState = hasError
        ? "error"
        : isStreaming
          ? "active"
          : awaitingInput
            ? "waiting"
            : null;

    // Find the last content event so its raw text can be smoothed before
    // citation preprocessing — slicing already-preprocessed text would risk
    // chopping a `§N§` citation token in half.
    const lastContentIdx = events
        ? events.reduce(
              (last, e, idx) => (e.type === "content" ? idx : last),
              -1,
          )
        : -1;
    const lastContentEvent =
        events && lastContentIdx >= 0
            ? (events[lastContentIdx] as Extract<
                  AssistantEvent,
                  { type: "content" }
              >)
            : null;
    // Only smooth while the content event is still the visible tail. The
    // moment the model emits a follow-up (tool call, reasoning, another
    // content block), that content's text is frozen on the server — keeping
    // it half-revealed below would make a tool-call wrapper appear under
    // prose that still looks like it's typing.
    const lastRenderableIdx = events
        ? events.reduce(
              (last, e, idx) => (isRenderableEvent(e) ? idx : last),
              -1,
          )
        : -1;
    const contentIsTail =
        lastContentEvent !== null && lastContentIdx === lastRenderableIdx;
    const smoothedLastText = useSmoothedReveal(
        lastContentEvent?.text ?? "",
        isStreaming && contentIsTail,
    );

    const {richText, plainTail} = useMarkdownCheckpoint(smoothedLastText, isStreaming && contentIsTail);
    const processCitations = useMemo(() => createCitationPreprocessor(preprocessCitations), []);

    // Pre-process citations for all content events. Each [N] marker resolves
    // to exactly one citation (models are instructed to use shared refs
    // only for cross-page continuations via the [[PAGE_BREAK]] sentinel).
    const inlineCitationTargets: Citation[] = [];
    const caseCitations = new Map<
        string,
        Extract<AssistantEvent, { type: "case_citation" }>
    >();
    const caseDocuments = new Map<number, PanelDocument>();
    const processedTexts: string[] = [];
    if (events) {
        for (let i = 0; i < events.length; i++) {
            const event = events[i];
            if (event.type === "case_citation") {
                const hrefKey = internalCaseHref(event.cluster_id);
                if (hrefKey) caseCitations.set(hrefKey, event);
            } else if (event.type === "case_opinions") {
                if (event.document) {
                    caseDocuments.set(event.cluster_id, event.document);
                }
            }
            processedTexts.push(
                event.type === "content"
                    ? processCitations(i, i === lastContentIdx ? richText : event.text, citations, inlineCitationTargets)
                    : "",
            );
        }
    }
    const handleOpenCitationSource = (citation: Citation) => {
        if (onOpenCitationSource) {
            onOpenCitationSource(citation);
            return;
        }
        if (citation.kind === "case" || !onOpenDocument) return;
        onOpenDocument({
            documentId: citation.document_id,
            filename: citation.filename,
            versionId: citation.version_id ?? null,
            versionNumber: citation.version_number ?? null,
        });
    };
    const canOpenCitationSource = (citation: Citation) =>
        !!onOpenCitationSource ||
        (citation.kind !== "case" && !!onOpenDocument);
    // A cited source opens through the first citation that cites it.
    const citationSteps = currentCitationSteps(events ?? []);
    const openCitedSource = ({ ref }: { ref: number }) => {
        const citation = citations.find((c) => c.ref === ref);
        return citation && canOpenCitationSource(citation)
            ? () => handleOpenCitationSource(citation)
            : undefined;
    };
    const eventsWithDelegated = withDelegationEvents(events ?? []);
    const openCitation =
        onCitationClick &&
        ((citation: Citation) => onCitationClick(citation, citations));
    const editTargets: EditTarget[] = eventsWithDelegated.flatMap((event) =>
        event.type === "doc_edited"
            ? event.annotations.map((edit) => ({
                  edit,
                  filename: event.filename,
              }))
            : [],
    );
    // The list waits until the answer is finished: citations recorded
    // before the answer arrive first, and the list must not sit under prose
    // that is still being written.
    const showCitationBlock = !isStreaming && citations.length > 0;
    const handleCopy = async () => {
        try {
            let html = "";
            let plainText = "";
            if (contentDivRef.current) {
                const clone = contentDivRef.current.cloneNode(
                    true,
                ) as HTMLElement;
                clone.querySelectorAll("[data-citation-ref]").forEach((el) => {
                    const ref = el.getAttribute("data-citation-ref");
                    if (!ref) return;
                    const sup = document.createElement("sup");
                    sup.textContent = ref;
                    el.replaceWith(sup);
                });
                html = clone.innerHTML;
                plainText = clone.textContent || "";
            }
            const appendix = buildCitationAppendix(citations);
            html += appendix.html;
            plainText += appendix.text;
            const item = new ClipboardItem({
                "text/html": new Blob([html], { type: "text/html" }),
                "text/plain": new Blob([plainText], { type: "text/plain" }),
            });
            await navigator.clipboard.write([item]);
            setIsCopied(true);
            setTimeout(() => setIsCopied(false), 2000);
        } catch (err) {
            // A clipboard refusal is a browser permission the user controls,
            // so support cannot help and a retry needs a fresh click.
            notifyError(err, {
                action: "copy this answer",
                fallback:
                    "Mike couldn't write to the clipboard. Check your browser's clipboard permission, then try again.",
                support: false,
            });
        }
    };

    // Walk events in chronological order and group consecutive non-content
    // events into their own PreResponseWrapper. Content events render
    // between wrappers, so reasoning/tool chatter that arrives after the
    // model has already streamed some prose gets its own wrapper.
    type EventGroup =
        | { kind: "pre"; events: AssistantEvent[]; indices: number[] }
        | {
              kind: "text_card";
              event: Extract<AssistantEvent, { type: "text_card" }>;
              index: number;
          }
        | {
              kind: "content";
              event: Extract<AssistantEvent, { type: "content" }>;
              index: number;
          };

    const groups: EventGroup[] = [];
    if (events) {
        let current: Extract<EventGroup, { kind: "pre" }> | null = null;
        events.forEach((e, i) => {
            if (!isRenderableEvent(e)) return;
            if (e.type === "content" || e.type === "text_card") {
                if (current) {
                    groups.push(current);
                    current = null;
                }
                if (e.type === "text_card") {
                    groups.push({ kind: "text_card", event: e, index: i });
                } else {
                    groups.push({ kind: "content", event: e, index: i });
                }
            } else {
                if (!current)
                    current = { kind: "pre", events: [], indices: [] };
                const previous = current.events.at(-1);
                if (e.type === "reasoning" && previous?.type === "reasoning") {
                    // The model emits a fresh reasoning event per pass, but a
                    // run of them is one continuous thought: separate blocks
                    // read as separate thoughts and stack up the timeline.
                    current.events[current.events.length - 1] = {
                        ...previous,
                        text: `${previous.text}\n\n${e.text}`.trim(),
                        isStreaming: e.isStreaming,
                    };
                    return;
                }
                current.events.push(e);
                current.indices.push(i);
            }
        });
        if (current) groups.push(current);
    }

    const hasContentAfter = (groupIdx: number): boolean => {
        for (let i = groupIdx + 1; i < groups.length; i++) {
            const g = groups[i];
            if (
                (g.kind === "content" || g.kind === "text_card") &&
                g.event.text.length > 0
            ) return true;
        }
        return false;
    };

    const askInputsResponseFor = (askInputsIdx: number) => {
        if (!events) return undefined;
        for (let i = askInputsIdx + 1; i < events.length; i++) {
            const candidate = events[i];
            if (candidate.type === "ask_inputs") return undefined;
            if (candidate.type === "ask_inputs_response") return candidate;
        }
        return undefined;
    };

    const hasPendingAskInput = (group: Extract<EventGroup, { kind: "pre" }>) =>
        group.events.some(
            (event, index) =>
                event.type === "ask_inputs" &&
                !askInputsResponseFor(group.indices[index]),
        );

    const renderEvent = (
        event: AssistantEvent,
        i: number,
        allEvents: AssistantEvent[],
        globalIdx: number,
        timeline: AssistantEvent[] = events ?? [],
        connectsToNextRow = false,
    ) => {
        const nextEvent = allEvents[i + 1];
        const showConnector =
            nextEvent !== undefined
                ? nextEvent.type !== "content"
                : connectsToNextRow;

        if (event.type === "reasoning") {
            return (
                <ReasoningBlock
                    key={globalIdx}
                    text={event.text}
                    isStreaming={!!event.isStreaming}
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "tool_call_start") {
            return (
                <EventBlock
                    key={globalIdx}
                    showConnector={showConnector}
                    isStreaming
                >
                    <span className="font-medium">
                        {toolCallLabel(event.name)}
                    </span>
                </EventBlock>
            );
        }
        if (event.type === "thinking") {
            return (
                <EventBlock
                    key={globalIdx}
                    showConnector={showConnector}
                    isStreaming
                >
                    <span>Thinking...</span>
                </EventBlock>
            );
        }
        if (event.type === "mcp_tool_call") {
            const isError = event.status === "error";
            const label = event.interrupted
                ? "Connector call stopped"
                : event.connector_name
                  ? `${event.connector_name}: ${connectorToolLabel(event.tool_name, event.tool_title)}`
                  : toolCallLabel(event.openai_tool_name);
            return (
                <EventBlock
                    key={globalIdx}
                    showConnector={showConnector}
                    isStreaming={event.isStreaming}
                    dotColor={isError ? "red" : event.interrupted ? "gray" : "green"}
                >
                    <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <ConnectorSkeuoIcon
                            data-testid="connector-event-icon"
                            className="h-3.5 w-3.5 shrink-0"
                        />
                        <span className="min-w-0 break-words">
                            {event.isStreaming ? "Using connector..." : label}
                        </span>
                    </span>
                    {isError && event.error && (
                        <p className="mt-0.5 text-xs text-red-600">
                            {event.error}
                        </p>
                    )}
                </EventBlock>
            );
        }
        if (event.type === "doc_read") {
            const ann = citations.find(
                (a) => a.kind !== "case" && a.filename === event.filename,
            );
            return (
                <DocReadBlock
                    key={globalIdx}
                    filename={event.filename}
                    isStreaming={event.isStreaming}
                    interrupted={!!event.interrupted}
                    onClick={
                        !event.isStreaming &&
                        event.document_id &&
                        onOpenDocument
                            ? () =>
                                  onOpenDocument({
                                      documentId: event.document_id!,
                                      filename: event.filename,
                                      versionId: event.version_id ?? null,
                                      versionNumber:
                                          event.version_number ?? null,
                                  })
                            : !event.isStreaming && ann && openCitation
                              ? () => openCitation(ann)
                              : undefined
                    }
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "doc_search") {
            return <DocSearchBlock key={globalIdx} event={event}
                isStreaming={event.isStreaming} interrupted={!!event.interrupted}
                showConnector={showConnector} />;
        }
        if (event.type === "web_search") {
            return <WebSearchBlock key={globalIdx} event={event}
                isStreaming={event.isStreaming} interrupted={!!event.interrupted}
                showConnector={showConnector} />;
        }
        if (event.type === "web_read") {
            return <WebReadBlock key={globalIdx} event={event}
                isStreaming={event.isStreaming} interrupted={!!event.interrupted}
                showConnector={showConnector} />;
        }
        if (event.type === "doc_find") {
            return (
                <DocFindBlock
                    key={globalIdx}
                    filename={event.filename}
                    query={event.query}
                    totalMatches={event.total_matches}
                    isStreaming={!!event.isStreaming}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    onClick={
                        !event.isStreaming &&
                        event.document_id &&
                        onOpenDocument
                            ? () =>
                                  onOpenDocument({
                                      documentId: event.document_id!,
                                      filename: event.filename,
                                      versionId: event.version_id ?? null,
                                      versionNumber:
                                          event.version_number ?? null,
                                  })
                            : undefined
                    }
                />
            );
        }
        if (event.type === "doc_created") {
            return (
                <DocCreatedBlock
                    key={globalIdx}
                    filename={event.filename}
                    isStreaming={event.isStreaming}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    onClick={
                        !event.isStreaming &&
                        event.document_id &&
                        onOpenDocument
                            ? () =>
                                  onOpenDocument({
                                      documentId: event.document_id!,
                                      filename: event.filename,
                                      versionId: event.version_id ?? null,
                                      versionNumber:
                                          event.version_number ?? null,
                                  })
                            : undefined
                    }
                />
            );
        }
        if (event.type === "doc_replicated") {
            // The backend now does N copies in one tool call and reports
            // count + copies on a single event, so no consecutive-event
            // aggregation needed.
            return (
                <DocReplicatedBlock
                    key={globalIdx}
                    filename={event.filename}
                    count={event.count}
                    copies={event.copies}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    onOpenCopy={
                        !event.isStreaming && onOpenDocument
                            ? (copy) =>
                                  onOpenDocument({
                                      documentId: copy.document_id,
                                      filename: copy.new_filename,
                                      versionId: copy.version_id,
                                      versionNumber: 1,
                                  })
                            : undefined
                    }
                />
            );
        }
        if (event.type === "doc_edited") {
            return (
                <DocEditBlock
                    key={globalIdx}
                    filename={event.filename}
                    isStreaming={event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    onClick={
                        !event.isStreaming &&
                        event.document_id &&
                        onOpenDocument
                            ? () =>
                                  onOpenDocument({
                                      documentId: event.document_id,
                                      filename: event.filename,
                                      versionId: event.version_id || null,
                                      versionNumber:
                                          event.version_number ?? null,
                                  })
                            : undefined
                    }
                />
            );
        }
        if (event.type === "citations_recorded") {
            return (
                <CitationsRecordedBlock
                    key={globalIdx}
                    refs={event.refs}
                    removedRefs={event.removed_refs}
                    sources={event.sources}
                    quotesNotFound={event.quotes_not_found}
                    rejected={event.rejected}
                    isStreaming={!!event.isStreaming}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    openSource={source => citationSteps.get(source.ref) === event ? openCitedSource(source) : undefined}
                />
            );
        }
        if (event.type === "skill_applied") {
            return (
                <SkillAppliedBlock
                    key={globalIdx}
                    title={event.title}
                    showConnector={showConnector}
                    onClick={
                        onSkillClick
                            ? () => onSkillClick(event.skill_id)
                            : undefined
                    }
                />
            );
        }
        if (event.type === "ask_inputs") {
            const response = askInputsResponseFor(globalIdx);
            return (
                <AskInputsBlock
                    key={`${globalIdx}-${response ? "complete" : "pending"}`}
                    event={event}
                    response={response}
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "courtlistener_search_case_law") {
            const count = event.result_count ?? 0;
            // A stopped search reported no results: show its query, not "0 results".
            const detail = event.isStreaming || event.interrupted
                ? event.query
                    ? `for "${event.query}"`
                    : undefined
                : event.error
                  ? event.error
                  : `${count} ${count === 1 ? "result" : "results"}${event.query ? ` for "${event.query}"` : ""}`;
            return (
                <CourtListenerBlock
                    key={globalIdx}
                    label={
                        event.isStreaming
                            ? "Searching case law"
                            : event.error
                              ? "Case law search failed"
                              : event.interrupted
                                ? "Case law search stopped"
                                : "Searched case law"
                    }
                    detail={detail}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "courtlistener_get_cases") {
            const caseCount = event.case_count ?? event.cluster_ids.length;
            const displayLabel = `${caseCount} ${
                caseCount === 1 ? "case" : "cases"
            }`;
            const detail = event.error ? event.error : undefined;
            const items: CourtListenerBlockItem[] =
                event.cases?.map((caseItem) => ({
                    caseName: caseItem.case_name,
                    citation: caseItem.citation,
                    url: caseItem.url ?? null,
                })) ??
                event.cluster_ids.map((clusterId) => {
                    const citation = caseCitations.get(`us-case-${clusterId}`);
                    return {
                        caseName: citation?.case_name ?? null,
                        citation: citation?.citation ?? `Cluster ${clusterId}`,
                        url: citation?.url ?? null,
                    };
                });
            return (
                <CourtListenerBlock
                    key={globalIdx}
                    label={
                        event.isStreaming
                            ? `Fetching ${displayLabel}`
                            : event.error
                              ? "Case fetch failed"
                              : event.interrupted
                                ? `Fetch of ${displayLabel} stopped`
                                : `Fetched ${displayLabel}`
                    }
                    detail={detail}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    items={items.length > 0 ? items : undefined}
                />
            );
        }
        if (event.type === "courtlistener_find_in_case") {
            const searches = event.searches ?? [];
            if (searches.length > 0) {
                const matches =
                    event.total_matches ??
                    searches.reduce(
                        (sum, search) => sum + (search.total_matches ?? 0),
                        0,
                    );
                const caseIds = new Set(
                    searches.map(
                        (search) =>
                            search.cluster_id ??
                            `${search.case_name ?? ""}|${search.citation ?? ""}`,
                    ),
                );
                const caseCount = caseIds.size || searches.length;
                const searchLabel = `${searches.length} ${
                    searches.length === 1 ? "search" : "searches"
                } in ${caseCount} ${caseCount === 1 ? "case" : "cases"}`;
                const detail = event.isStreaming || event.interrupted
                    ? undefined
                    : event.error
                      ? event.error
                      : `(${matches} ${matches === 1 ? "match" : "matches"})`;
                const items: CourtListenerBlockItem[] = searches.map(
                    (search) => ({
                        caseName: search.case_name ?? null,
                        citation:
                            search.citation ??
                            (search.cluster_id
                                ? `Cluster ${search.cluster_id}`
                                : null),
                        url: null,
                        query: search.query,
                        // A stopped search has no match count to show.
                        totalMatches: event.interrupted
                            ? undefined
                            : (search.total_matches ?? 0),
                        hasError: !!search.error,
                    }),
                );
                return (
                    <CourtListenerBlock
                        key={globalIdx}
                        label={
                            event.isStreaming
                                ? `Running ${searchLabel}`
                                : event.error
                                  ? "Case searches failed"
                                  : event.interrupted
                                    ? `Stopped ${searchLabel}`
                                    : `Ran ${searchLabel}`
                        }
                        detail={detail}
                        isStreaming={!!event.isStreaming}
                        hasError={!!event.error}
                        interrupted={!!event.interrupted}
                        showConnector={showConnector}
                        items={items.length > 0 ? items : undefined}
                    />
                );
            }
            const matches = event.total_matches ?? 0;
            const caseLabel =
                [event.case_name, event.citation].filter(Boolean).join(", ") ||
                (event.cluster_id ? `cluster ${event.cluster_id}` : "case");
            const detail = event.isStreaming || event.interrupted
                ? event.query
                    ? `for "${event.query}" in ${caseLabel}`
                    : caseLabel
                : event.error
                  ? event.error
                  : `${matches} ${matches === 1 ? "match" : "matches"}${event.query ? ` for "${event.query}"` : ""} in ${caseLabel}`;
            return (
                <CourtListenerBlock
                    key={globalIdx}
                    label={
                        event.isStreaming
                            ? "Searching case"
                            : event.error
                              ? "Case search failed"
                              : event.interrupted
                                ? "Case search stopped"
                                : "Searched case"
                    }
                    detail={detail}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "courtlistener_read_case") {
            const count = event.opinion_count ?? 0;
            const caseLabel =
                [event.case_name, event.citation].filter(Boolean).join(", ") ||
                "case";
            const detail = event.isStreaming || event.interrupted
                ? undefined
                : event.error
                  ? event.error
                  : count > 0
                    ? `(${count} ${count === 1 ? "opinion" : "opinions"})`
                    : undefined;
            return (
                <CourtListenerBlock
                    key={globalIdx}
                    label={
                        event.isStreaming
                            ? `Reading case ${caseLabel}`
                            : event.error
                              ? `Case read failed ${caseLabel}`
                              : event.interrupted
                                ? `Case read stopped ${caseLabel}`
                                : `Read case ${caseLabel}`
                    }
                    detail={detail}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                />
            );
        }
        if (event.type === "courtlistener_verify_citations") {
            const citations = event.citation_count ?? 0;
            const matches = event.match_count ?? 0;
            const citationLabel = `${citations} ${citations === 1 ? "citation" : "citations"}`;
            const detail = event.isStreaming || event.interrupted
                ? undefined
                : event.error
                  ? event.error
                  : `(${matches} ${matches === 1 ? "match" : "matches"})`;
            // Adjacent `case_citation` events are emitted between the start
            // and final verify_citations events (one per matched citation) —
            // collect them so the user can expand to see resolved cases.
            const items: CourtListenerBlockItem[] = [];
            for (let j = globalIdx + 1; j < timeline.length; j++) {
                const e = timeline[j];
                if (e.type !== "case_citation") break;
                items.push({
                    caseName: e.case_name,
                    citation: e.citation,
                    url: e.url || null,
                });
            }
            return (
                <CourtListenerBlock
                    key={globalIdx}
                    label={
                        event.isStreaming
                            ? `Verifying ${citationLabel}`
                            : event.error
                              ? "Citation verification failed"
                              : event.interrupted
                                ? `Verification of ${citationLabel} stopped`
                                : `Verified ${citationLabel}`
                    }
                    detail={detail}
                    isStreaming={!!event.isStreaming}
                    hasError={!!event.error}
                    interrupted={!!event.interrupted}
                    showConnector={showConnector}
                    items={items.length > 0 ? items : undefined}
                />
            );
        }
        return null;
    };

    // Mike's steps in a pre-answer group. Consecutive delegations are
    // subagents Mike ran in parallel; they render as one group.
    const tints = subagentTints(events ?? []);
    // Settings > Features > Response details: the model, effort and tokens
    // under the answer and in each subagent's details, as the workspace sets
    // it. Off until that is known, and without a profile.
    const showDetails =
        useWorkspacePreferences().responseDetailsVisible === true;
    const answerDetails = showDetails
        ? (events ?? []).findLast((e) => e.type === "response_details")
        : undefined;
    const renderPreEvents = (g: Extract<EventGroup, { kind: "pre" }>) => {
        const rows: ReactNode[] = [];
        for (let i = 0; i < g.events.length; i++) {
            if (g.events[i].type !== "delegation") {
                rows.push(renderEvent(g.events[i], i, g.events, g.indices[i]));
                continue;
            }
            let end = i;
            while (g.events[end + 1]?.type === "delegation") end++;
            rows.push(
                <SubagentGroup
                    key={`s-${g.indices[i]}`}
                    delegations={g.events.slice(i, end + 1) as DelegationEvent[]}
                    tints={tints}
                    showDetails={showDetails}
                    showConnectorAfter={end + 1 < g.events.length}
                    renderSteps={renderTimeline}
                />,
            );
            i = end;
        }
        return rows;
    };

    // A subagent's steps; the last one connects to the row its details put
    // after them (its brief) when there is one.
    const renderTimeline = (steps: AssistantEvent[], connectsToNextRow: boolean) => {
        const indices = steps.flatMap((step, i) => (isRenderableEvent(step) ? [i] : []));
        const renderable = indices.map((i) => steps[i]);
        return renderable.map((step, i) =>
            renderEvent(step, i, renderable, indices[i], steps, connectsToNextRow),
        );
    };

    return (
        <div style={{ minHeight }}>
            <ResponseStatus status={status} />
            <div className="w-full font-inter relative mt-2">
                {events && events.length > 0 ? (
                    <div className="flex flex-col gap-4">
                        {groups.map((g, gIdx) => {
                            if (g.kind === "text_card") {
                                return (
                                    <TextCardUI
                                        key={`card-${g.event.card_id}`}
                                        title={g.event.title}
                                        text={g.event.text}
                                    />
                                );
                            }
                            if (g.kind === "content") {
                                const isLastContent =
                                    g.index === lastContentIdx;
                                return (
                                    <div key={`c-${g.index}`}>
                                        <MarkdownContent
                                            excerptSource
                                            text={processedTexts[g.index]}
                                            inlineCitationTargets={
                                                inlineCitationTargets
                                            }
                                            caseCitations={caseCitations}
                                            caseDocuments={caseDocuments}
                                            activeCitation={activeCitation}
                                            onCitationClick={openCitation}
                                            onCaseClick={onCaseClick}
                                            divRef={
                                                isLastContent
                                                    ? contentDivRef
                                                    : undefined
                                            }
                                        />
                                        {isLastContent && plainTail && <span className="whitespace-pre-wrap font-serif">{plainTail}</span>}
                                    </div>
                                );
                            }
                            const subsequentContent = hasContentAfter(gIdx);
                            const pendingAskInput = hasPendingAskInput(g);
                            const wrapperIsStreaming =
                                g.events.some(
                                    (event) =>
                                        "isStreaming" in event &&
                                        !!event.isStreaming,
                                ) || pendingAskInput;
                            return (
                                <PreResponseWrapper
                                    key={`p-${g.indices[0]}`}
                                    stepCount={timelineStepCount(g.events)}
                                    subagentCount={
                                        g.events.filter(
                                            (event) => event.type === "delegation",
                                        ).length
                                    }
                                    shouldMinimize={
                                        pendingAskInput
                                            ? false
                                            : subsequentContent
                                    }
                                    isStreaming={wrapperIsStreaming}
                                    forceOpen={pendingAskInput}
                                >
                                    {renderPreEvents(g)}
                                </PreResponseWrapper>
                            );
                        })}
                        {/* Bulk accept/reject + per-edit cards — below the
                            response content, only after streaming stops,
                            rendered above the download card. */}
                        {!isStreaming &&
                            (() => {
                                const editedEvents = eventsWithDelegated.filter(
                                    (e) =>
                                        e.type === "doc_edited" &&
                                        !e.isStreaming,
                                ) as Extract<
                                    AssistantEvent,
                                    { type: "doc_edited" }
                                >[];
                                const pending: {
                                    annotation: EditAnnotation;
                                    filename: string;
                                }[] = [];
                                const filenameByDocId = new Map<
                                    string,
                                    string
                                >();
                                // Effective status = external override if any, else the annotation's DB status.
                                const statusOf = (ann: EditAnnotation) =>
                                    resolvedEditStatuses?.[ann.edit_id] ??
                                    ann.status;
                                for (const e of editedEvents) {
                                    filenameByDocId.set(
                                        e.document_id,
                                        e.filename,
                                    );
                                    for (const ann of e.annotations) {
                                        if (statusOf(ann) === "pending") {
                                            pending.push({
                                                annotation: ann,
                                                filename: e.filename,
                                            });
                                        }
                                    }
                                }
                                let cardIndex = 0;
                                const cards = editedEvents.flatMap((e) =>
                                    e.annotations.map((ann) => {
                                        const changeNumber = ++cardIndex;
                                        return (
                                            <EditCard
                                                key={`editcard-${ann.edit_id}`}
                                                annotation={ann}
                                                changeNumber={changeNumber}
                                                resolvedStatus={
                                                    resolvedEditStatuses?.[
                                                        ann.edit_id
                                                    ]
                                                }
                                                isReloading={
                                                    isEditReloading?.(
                                                        ann.edit_id,
                                                    ) ?? false
                                                }
                                                onViewClick={(a) =>
                                                    onEditViewClick?.(
                                                        a,
                                                        e.filename,
                                                        editTargets,
                                                    )
                                                }
                                                onResolveStart={
                                                    onEditResolveStart
                                                }
                                                onResolved={handleEditResolved}
                                                onError={onEditError}
                                            />
                                        );
                                    }),
                                );
                                const resolvedCount = editedEvents.reduce(
                                    (acc, e) =>
                                        acc +
                                        e.annotations.filter(
                                            (a) => statusOf(a) !== "pending",
                                        ).length,
                                    0,
                                );
                                // If there's only one edit total, skip the
                                // minimisable wrapper / bulk-actions UI and
                                // render the bare EditCard — no value in
                                // bulk controls for a single item.
                                if (cards.length <= 1) {
                                    return (
                                        <>
                                            <EditsSavedAsCopyListener
                                                pending={pending}
                                                onResolved={handleEditResolved}
                                            />
                                            {cards}
                                        </>
                                    );
                                }
                                return (
                                    <EditCardsSection
                                        pending={pending}
                                        filenameByDocId={filenameByDocId}
                                        cards={cards}
                                        resolvedCount={resolvedCount}
                                        onViewClick={(annotation, filename) =>
                                            onEditViewClick?.(
                                                annotation,
                                                filename,
                                                editTargets,
                                            )
                                        }
                                        onResolveStart={onEditResolveStart}
                                        onResolved={handleEditResolved}
                                        onError={onEditError}
                                    />
                                );
                            })()}
                    </div>
                ) : null}

                {effectiveErrorMessage && (
                    <p className="mt-2 text-base font-serif leading-7 text-red-700">
                        {effectiveErrorMessage}
                    </p>
                )}

                {/* Download card for each edited doc — only after streaming
                    stops, and deduped per document (keep the latest edit). */}
                {events &&
                    !isStreaming &&
                    (() => {
                        const edited = eventsWithDelegated.filter(
                            (
                                e,
                            ): e is Extract<
                                AssistantEvent,
                                { type: "doc_edited" }
                            > =>
                                e.type === "doc_edited" &&
                                !e.isStreaming &&
                                !!e.download_url,
                        );
                        const latestByDoc = new Map<
                            string,
                            (typeof edited)[number]
                        >();
                        for (const e of edited)
                            latestByDoc.set(e.document_id, e);
                        return Array.from(latestByDoc.values()).map((e) => {
                            const resolved = resolvedOverrides[e.document_id];
                            return (
                            <div
                                key={`edited-download-${e.document_id}`}
                                className="flex flex-col gap-2 mt-2 mb-3"
                            >
                                <DocDownloadBlock
                                    filename={e.filename}
                                    download_url={
                                        resolved?.url ?? e.download_url
                                    }
                                    versionNumber={e.version_number ?? null}
                                    documentId={e.document_id}
                                    // The version that deciding the
                                    // changes left, where it said: the one
                                    // the answer named may be gone by then.
                                    versionId={
                                        resolved?.versionId ??
                                        e.version_id ??
                                        null
                                    }
                                    onOpen={
                                        onOpenDocument
                                            ? () =>
                                                  onOpenDocument({
                                                      documentId: e.document_id,
                                                      filename: e.filename,
                                                      versionId:
                                                          e.version_id ?? null,
                                                      versionNumber:
                                                          e.version_number ??
                                                          null,
                                                  })
                                            : onEditViewClick &&
                                                e.annotations[0]
                                              ? () =>
                                                    onEditViewClick(
                                                        e.annotations[0],
                                                        e.filename,
                                                        editTargets,
                                                    )
                                              : undefined
                                    }
                                    isReloading={
                                        isDocReloading?.(e.document_id) ?? false
                                    }
                                />
                            </div>
                            );
                        });
                    })()}

                {/* Download cards for created docs — generated docs now
                    persist as first-class documents, so clicking opens
                    them in the DocumentContent (like edited docs). */}
                {events &&
                    !isStreaming &&
                    eventsWithDelegated.some(
                        (e) => e.type === "doc_created" && e.download_url,
                    ) && (
                        <div className="flex flex-col gap-2 mt-2 mb-3">
                            {(
                                eventsWithDelegated.filter(
                                    (e) =>
                                        e.type === "doc_created" &&
                                        e.download_url,
                                ) as Extract<
                                    AssistantEvent,
                                    { type: "doc_created" }
                                >[]
                            ).map((e, i) => {
                                const documentId = e.document_id;
                                const versionId = e.version_id ?? null;
                                const versionNumber = e.version_number ?? null;
                                const canOpen =
                                    !!onOpenDocument && !!documentId;
                                return (
                                    <DocDownloadBlock
                                        key={i}
                                        filename={e.filename}
                                        download_url={e.download_url}
                                        versionNumber={versionNumber}
                                        documentId={documentId}
                                        versionId={versionId}
                                        onOpen={
                                            canOpen
                                                ? () =>
                                                      onOpenDocument!({
                                                          documentId:
                                                              documentId!,
                                                          filename: e.filename,
                                                          versionId,
                                                          versionNumber,
                                                      })
                                                : undefined
                                        }
                                    />
                                );
                            })}
                        </div>
                    )}

                {showCitationBlock && (
                    <CitationsBlock
                        citations={citations}
                        activeCitation={activeCitation}
                        onCitationClick={openCitation}
                        onOpenSource={handleOpenCitationSource}
                        canOpenSource={canOpenCitationSource}
                    />
                )}

                {/* Copy button on the left; what the answer ran on, when the
                    user asked to see it, at the right end of the same row. */}
                <div className="flex flex-wrap items-center gap-x-2 font-sans justify-start">
                    {!isStreaming && !awaitingInput && (
                        <button
                            type="button"
                            aria-label={
                                isCopied ? "Response copied" : "Copy response"
                            }
                            className="-ml-1.5 p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100"
                            onClick={handleCopy}
                        >
                            {isCopied ? (
                                <Check className="h-3 w-3 text-green-600" />
                            ) : (
                                <Copy className="h-3 w-3" />
                            )}
                        </button>
                    )}
                    {!isStreaming && answerDetails?.type === "response_details" && (
                        <span className="ml-auto min-w-0 text-right font-serif text-sm text-gray-400 [overflow-wrap:anywhere]">
                            {responseDetailsText(answerDetails, subagentUsage(events ?? []))}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
}

const MemoAssistantMessage = memo(AssistantMessageImpl);
/** Stable event dispatchers keep completed messages memoized without stale closures. */
export function AssistantMessage(props: Props) {
    const latest = useLatestRef(props);
    const handlers = useMemo(() => ({
        onCitationClick: ((...args) => latest.current.onCitationClick?.(...args)) as NonNullable<Props["onCitationClick"]>,
        onOpenCitationSource: ((...args) => latest.current.onOpenCitationSource?.(...args)) as NonNullable<Props["onOpenCitationSource"]>,
        onCaseClick: ((...args) => latest.current.onCaseClick?.(...args)) as NonNullable<Props["onCaseClick"]>,
        onSkillClick: ((...args) => latest.current.onSkillClick?.(...args)) as NonNullable<Props["onSkillClick"]>,
        onEditViewClick: ((...args) => latest.current.onEditViewClick?.(...args)) as NonNullable<Props["onEditViewClick"]>,
        onOpenDocument: ((...args) => latest.current.onOpenDocument?.(...args)) as NonNullable<Props["onOpenDocument"]>,
        onEditResolveStart: ((...args) => latest.current.onEditResolveStart?.(...args)) as NonNullable<Props["onEditResolveStart"]>,
        onEditResolved: ((...args) => latest.current.onEditResolved?.(...args)) as NonNullable<Props["onEditResolved"]>,
        onEditError: ((...args) => latest.current.onEditError?.(...args)) as NonNullable<Props["onEditError"]>,
    }), [latest]);
    return <MemoAssistantMessage {...props}
        onCitationClick={props.onCitationClick ? handlers.onCitationClick : undefined}
        onOpenCitationSource={props.onOpenCitationSource ? handlers.onOpenCitationSource : undefined}
        onCaseClick={props.onCaseClick ? handlers.onCaseClick : undefined}
        onSkillClick={props.onSkillClick ? handlers.onSkillClick : undefined}
        onEditViewClick={props.onEditViewClick ? handlers.onEditViewClick : undefined}
        onOpenDocument={props.onOpenDocument ? handlers.onOpenDocument : undefined}
        onEditResolveStart={props.onEditResolveStart ? handlers.onEditResolveStart : undefined}
        onEditResolved={props.onEditResolved ? handlers.onEditResolved : undefined}
        onEditError={props.onEditError ? handlers.onEditError : undefined}
    />;
}
