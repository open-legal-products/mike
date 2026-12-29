import { BACKEND_REPORTING_OWNER } from "@mike/client";
import type { Operation } from "@mike/client";
import { settleWithConcurrency } from "@mike/client";
import type {
    TabularReviewHistoryStatus,
    AuditActor,
    AuditActorPage,
    OrgMemberHandover,
    OrgDepartureList,
    OrgDepartureResolution,
} from "@mike/contracts";
export type {
    AuditActor,
    AuditActorPage,
    OrgMemberHandover,
    OrgDeparture,
    OrgDepartureItem,
    OrgDepartureList,
    OrgDepartureResolution,
} from "@mike/contracts";

/**
 * Mike API client — all browser requests use the same-origin `/api` gateway.
 * Authentication is carried only by the backend-managed HttpOnly cookie.
 */

import type { ApiKeyUsage as ApiKeyUsageWire } from "@mike/contracts";
import { toApiKeyUsage, type ApiKeyUsage } from "@/app/lib/apiKeyUsage";
import { isPanelDocument, type MessageOrigin } from "@/app/components/shared/types";
import { authenticatedFetch } from "@/app/lib/authEvents";
import { notifyTabularReviewsChanged } from "@/app/lib/tabularReviewChanges";
import { notifyProjectsChanged } from "@/app/lib/projectChanges";
import type { RouterProfileLists } from "@mike/client";
import { reportedUpstreamMessage, workspaceOrgId } from "@mike/client";
import {
    reportApiFailure,
    reportGatewayLimit,
    reportError,
    reportNetworkFailure,
    trackPendingRequest,
} from "@/app/lib/errorReporting";
import {
    UploadBatchError,
    createControlRequestRetryPolicy,
    failedUploadMessage,
    uploadOutcomeNeedsRetry,
    firstUploadResult,
    uploadFilesWithSessionCore,
    type UploadOutcome,
    type UploadProgress,
    type UploadProgressStatus,
    type UploadSessionInput,
    type UploadSessionPurpose,
} from "@mike/client";
// The role vocabulary is defined once, next to the capability matrix that
// gives it meaning, and re-exported here so API consumers do not need two
// imports to describe one row.
import type {
    InvitableOrgRole,
    OrgRole,
    OrganizationAccessOverride,
    ProjectRole,
} from "@/app/lib/permissions";

export type { OrgRole, ProjectRole };
export type AccessAssignmentRole = OrganizationAccessOverride;
import type {
    AskInputResponseItem,
    AssistantEvent,
    Chat,
    ChatDetailOut,
    OpenRunStatus,
    ActiveAssistantTurn,
    Citation,
    ContentVisibility,
    Document,
    EditAnnotation,
    Folder,
    LibraryFolder,
    Message,
    MessageFile,
    PanelDocument,
    OpenSourceSkillContributorMode,
    OpenSourceSkillResponse,
    Project,
    QuickAction,
    Skill,
    SkillAddon,
    SkillContributor,
    TabularReview,
    TabularReviewDetailOut,
} from "@/app/components/shared/types";

export { UploadBatchError };
export { failedUploadMessage, uploadOutcomeNeedsRetry };
export type {
    UploadOutcome,
    UploadProgress,
    UploadProgressStatus,
    UploadSessionInput,
};

type AskInputsResponsePayload = {
    assistant_message_id: string;
    ask_event_id: string;
    responses: AskInputResponseItem[];
};

// Server-side shape before mapping
interface ServerMessage {
    id: string;
    chat_id: string;
    role: "user" | "assistant";
    content: string | AssistantEvent[] | null;
    files?: MessageFile[] | null;
    skill?: { id: string; title: string } | null;
    playbook?: { id: string; title: string } | null;
    citations?: Citation[] | null;
    created_at: string;
    /** Set on a user-role message nobody typed. */
    origin?: MessageOrigin | null;
}
interface ServerChatDetailOut {
    chat: Chat;
    /** The caller's standing on this chat, served alongside the row. */
    is_owner?: boolean;
    access_role?: "owner" | "editor" | "viewer";
    messages: ServerMessage[];
    active_turn?: ActiveAssistantTurn | null;
    open_run_status?: OpenRunStatus | null;
    remote_answers_held?: boolean;
}

export const API_BASE = "/api";
/**
 * Every API call goes through here so a transport failure (the request
 * never got an HTTP response) is reported once, tagged with the endpoint,
 * before it propagates as the bare TypeError the browser throws.
 */
const apiFetch = async (input: RequestInfo | URL, init?: RequestInit, operation?: Operation): Promise<Response> => {
    const release = trackPendingRequest();
    try {
        return await authenticatedFetch(input, init);
    } catch (error) {
        // Stopping a stream or leaving a screen is expected. Abort reasons
        // may be arbitrary values, so the signal also covers custom reasons.
        if (init?.signal?.aborted) {
            throw error;
        }
        reportNetworkFailure(error, {
            method: init?.method ?? "GET",
            url: String(input),
            operation,
        });
        throw error;
    } finally {
        release();
    }
};
const isDev = process.env.NODE_ENV !== "production";
const devLog = (...args: Parameters<typeof console.log>) => {
    if (isDev) console.log(...args);
};

export class MikeApiError extends Error {
    status: number;
    code: string | null;
    requestId: string | null;
    reportingOwner?: typeof BACKEND_REPORTING_OWNER;

    constructor(args: {
        message: string;
        status: number;
        code?: string | null;
        requestId?: string | null;
        reportingOwner?: typeof BACKEND_REPORTING_OWNER;
    }) {
        super(args.message);
        this.name = "MikeApiError";
        this.status = args.status;
        this.code = args.code ?? null;
        this.requestId = args.requestId ?? null;
        this.reportingOwner = args.reportingOwner;
    }
}

export const INTERNAL_ERROR_MESSAGE = "Something went wrong. Please try again.";
const MALFORMED_ERROR_RESPONSE_MESSAGE =
    "The request could not be completed. Please try again.";
// The fixed messages for the 5xx codes the server side already reported are
// shared with the Word add-in (packages/client); they are re-exported here
// because API consumers know them as mikeApi's answers.
export {
    SCHEMA_OUT_OF_DATE_MESSAGE,
    UPSTREAM_UNAVAILABLE_MESSAGE,
    reportedUpstreamMessage,
} from "@mike/client";

export function isMfaRequiredError(error: unknown) {
    return (
        error instanceof MikeApiError &&
        error.status === 403 &&
        error.code === "mfa_verification_required"
    );
}

async function apiRequest<T>(operation: Operation, path: string, init?: RequestInit): Promise<T> {
    const { headers: initHeaders, ...restInit } = init ?? {};
    const response = await apiFetch(`${API_BASE}${path}`, {
        cache: "no-store",
        ...restInit,
        headers: {
            Accept: "application/json",
            ...(initHeaders as Record<string, string> | undefined),
        },
    }, operation);

    if (!response.ok) {
        throw await toApiError(response, path, restInit.method ?? "GET", operation);
    }

    if (
        response.status === 204 ||
        response.headers.get("content-length") === "0"
    ) {
        return undefined as T;
    }

    return (await response.json()) as T;
}

/**
 * Every upload entry point takes the same options bag so a caller can watch
 * progress and cancel the batch (an unmounting screen, a "stop" control)
 * without reaching past the API layer.
 */
export type UploadRequestOptions<T> = {
    onProgress?: (progress: UploadProgress<T>) => void;
    signal?: AbortSignal;
};

export async function uploadFilesWithSession<T>(args: {
    purpose: UploadSessionPurpose;
    destination: Record<string, unknown>;
    files: UploadSessionInput[];
    signal?: AbortSignal;
    onProgress?: (progress: UploadProgress<T>) => void;
}): Promise<UploadOutcome<T>[]> {
    return uploadFilesWithSessionCore<T>({
        ...args,
        transport: {
            apiRequest: <R>(path: string, init?: RequestInit) => apiRequest<R>("upload_session.control", path, init),
            fetchStorage: (...fetchArgs) => fetch(...fetchArgs),
            reportStorageFailure: reportError,
            shouldRetryControlRequest: createControlRequestRetryPolicy(
                (error) =>
                    error instanceof MikeApiError
                        ? { status: error.status, code: error.code }
                        : null,
            ),
        },
    });
}

async function apiBlobRequest(operation: Operation, path: string): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    const response = await apiFetch(`${API_BASE}${path}`, {
        cache: "no-store",
        headers: {
            Accept: "application/json",
        },
    }, operation);

    if (!response.ok) {
        throw await toApiError(response, path, "GET", operation);
    }

    const disposition = response.headers.get("content-disposition") ?? "";
    const filenameMatch = disposition.match(/filename="?([^";]+)"?/i);
    return {
        blob: await response.blob(),
        filename: filenameMatch?.[1] ?? null,
    };
}

async function toApiError(
    response: Response,
    path: string,
    method = "GET",
    operation?: Operation,
) {
    const text = await response.text();
    try {
        const parsed = JSON.parse(text) as {
            reporting_owner?: unknown;
            detail?: unknown;
            code?: unknown;
            request_id?: unknown;
        };
        const requestId =
            typeof parsed.request_id === "string"
                ? parsed.request_id
                : response.headers.get("x-request-id");
        devLog("[mike-api] non-ok response", {
            path,
            status: response.status,
            code: parsed.code,
            requestId,
        });
        const code = typeof parsed.code === "string" ? parsed.code : null;
        // A code the backend or gateway already reported carries our fixed
        // sentence for it (never the body's `detail`); reportApiFailure
        // below only marks it, so no screen files it a second time.
        const upstreamMessage = code ? reportedUpstreamMessage(code) : null;
        const apiError = new MikeApiError({
            status: response.status,
            code,
            requestId,
            ...(parsed.reporting_owner === BACKEND_REPORTING_OWNER ? { reportingOwner: BACKEND_REPORTING_OWNER } : {}),
            // A 4xx whose body carries no usable `detail` is a malformed
            // error response, and it is treated as one. `API error: 409` used
            // to be produced here instead — and because a 4xx message is the
            // one userFacingApiError shows VERBATIM (on the assumption that a
            // 4xx says something the user can act on), it reached the screen:
            // "Account not deleted / API error: 409". The catch arm below
            // already has the right sentence for "the server did not tell us
            // what went wrong"; this arm now uses it too.
            message:
                upstreamMessage ??
                (response.status >= 500
                    ? INTERNAL_ERROR_MESSAGE
                    : typeof parsed.detail === "string" && parsed.detail
                      ? parsed.detail
                      : MALFORMED_ERROR_RESPONSE_MESSAGE),
        });
        // 4xx are intentional answers (validation, permissions) and are
        // shown to the user; 5xx are failures worth an alert, correlated to
        // the backend's own event by request id.
        if (response.status >= 500) {
            reportApiFailure({
                operation,
                path,
                method,
                status: response.status,
                code: apiError.code,
                requestId,
                error: apiError,
                reportingOwner: apiError.reportingOwner,
            });
        } else if (response.status === 413 && !code) {
            // The backend names its own size limits with a code. A 413
            // without one was refused in front of it (see reportGatewayLimit).
            reportGatewayLimit("payload-too-large", { path, method, status: 413, requestId });
        }
        return apiError;
    } catch {
        devLog("[mike-api] non-ok non-json response", {
            path,
            status: response.status,
            requestId: response.headers.get("x-request-id"),
        });
        const apiError = new MikeApiError({
            status: response.status,
            requestId: response.headers.get("x-request-id"),
            message:
                response.status >= 500
                    ? INTERNAL_ERROR_MESSAGE
                    : MALFORMED_ERROR_RESPONSE_MESSAGE,
        });
        if (response.status >= 500) {
            reportApiFailure({
                path,
                method,
                status: response.status,
                requestId: apiError.requestId,
                error: apiError,
                reportingOwner: apiError.reportingOwner,
            });
        } else if (response.status === 413) {
            // Not JSON, so not the backend's own 413: a proxy's or host's
            // request-size cap (see reportGatewayLimit).
            reportGatewayLimit("payload-too-large", { path, method, status: 413, requestId: apiError.requestId });
        }
        return apiError;
    }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function listProjects(options?: {
    includeDocuments?: boolean;
    participatingOnly?: boolean;
    workspace?: string;
}): Promise<Project[]> {
    const params = new URLSearchParams();
    if (options?.includeDocuments) params.set("include", "documents");
    if (options?.participatingOnly) params.set("participating", "true");
    if (options?.workspace) params.set("workspace", options.workspace);
    // Workspace filters select the paginated backend overload. Pickers still
    // need the full list, including projects beyond its default first page.
    if (options?.includeDocuments || (options?.workspace && !options.participatingOnly)) {
        const projects: Project[] = [];
        const pageSize = 100;
        params.set("limit", String(pageSize));
        for (;;) {
            params.set("offset", String(projects.length));
            const page = await apiRequest<Project[]>("projects.manage", `/projects?${params.toString()}`);
            projects.push(...page);
            if (page.length < pageSize) return projects;
        }
    }
    const query = params.size ? `?${params.toString()}` : "";
    return apiRequest<Project[]>("projects.manage", `/projects${query}`);
}

// Paginated overview sibling of listProjects(), used by ProjectsOverview.tsx.
// Deliberately a separate function, not an overload of listProjects — the
// backend route decides whether to paginate based on whether any of these
// query params are present. Participation pickers keep the full unpaginated
// list when only the workspace filter is supplied.
export async function listProjectsPage(pagination?: {
    limit?: number;
    offset?: number;
    search?: string;
    sortKey?: string;
    sortDirection?: "asc" | "desc";
    scope?:
        | "all"
        | "mine"
        | "shared"
        | "collaborative"
        | "private"
        | "public"
        | "nonpublic";
    practice?: string;
    ownerUserId?: string;
    workspace?: string;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams();
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);
    if (pagination?.practice) params.set("practice", pagination.practice);
    if (pagination?.ownerUserId)
        params.set("owner_user_id", pagination.ownerUserId);
    if (pagination?.workspace) params.set("workspace", pagination.workspace);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<Project[]>("projects.manage", `/projects${qs}`, {
        signal: pagination?.signal,
    });
}

export async function listProjectSummaries(pagination?: {
    limit?: number;
    offset?: number;
    workspace?: string;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams();
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    params.set("view", "summary");
    if (pagination?.workspace) params.set("workspace", pagination.workspace);
    return apiRequest<Project[]>("projects.manage", `/projects?${params.toString()}`, {
        signal: pagination?.signal,
    });
}

interface ProjectDirectoryLevel {
    documents: Document[];
    folders: Folder[];
    documentsHasMore: boolean;
}

export async function getProjectDirectoryLevel(
    projectId: string,
    options?: {
        parentFolderId?: string | null;
        limit?: number;
        offset?: number;
        signal?: AbortSignal;
    },
): Promise<ProjectDirectoryLevel> {
    const params = new URLSearchParams();
    if (options?.parentFolderId)
        params.set("parent_folder_id", options.parentFolderId);
    if (options?.limit != null) params.set("limit", String(options.limit));
    if (options?.offset != null) params.set("offset", String(options.offset));
    const query = params.toString();
    return apiRequest<ProjectDirectoryLevel>(
        "projects.manage", `/projects/${projectId}/directory${query ? `?${query}` : ""}`,
        {
            signal: options?.signal,
        },
    );
}

export async function searchProjectDirectory(options: {
    search: string;
    limit?: number;
    offset?: number;
    /** Narrow to one workspace: "personal" or an organization's id. */
    workspace?: string;
    signal?: AbortSignal;
}): Promise<Project[]> {
    const params = new URLSearchParams({
        view: "directory-search",
        search: options.search,
    });
    if (options.limit != null) params.set("limit", String(options.limit));
    if (options.offset != null) params.set("offset", String(options.offset));
    if (options.workspace) params.set("workspace", options.workspace);
    return apiRequest<Project[]>("projects.manage", `/projects?${params}`, {
        signal: options.signal,
    });
}

export async function listProjectIds(options?: {
    search?: string;
    scope?:
        | "all"
        | "mine"
        | "shared"
        | "collaborative"
        | "private"
        | "public"
        | "nonpublic";
    practice?: string;
    ownerUserId?: string;
    workspace?: string;
    signal?: AbortSignal;
}): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.practice) params.set("practice", options.practice);
    if (options?.ownerUserId) params.set("owner_user_id", options.ownerUserId);
    if (options?.workspace) params.set("workspace", options.workspace);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>("projects.manage", `/projects/ids${qs}`, {
        signal: options?.signal,
    });
}

export interface ProjectFilterOptions {
    practices: string[];
    owners: {
        value: string;
        label: string;
        display_name?: string | null;
        email?: string | null;
        profile_photo?: string | null;
    }[];
}

export async function getProjectFilterOptions(
    signal?: AbortSignal,
    workspace?: string,
): Promise<ProjectFilterOptions> {
    const qs = workspace
        ? `?${new URLSearchParams({ workspace }).toString()}`
        : "";
    return apiRequest<ProjectFilterOptions>("projects.manage", `/projects/filter-options${qs}`, {
        signal,
    });
}

export async function createProject(
    name: string,
    cm_number?: string,
    practice?: string,
    org_id?: string,
    memory_enabled?: boolean,
    visibility?: ContentVisibility,
): Promise<Project> {
    const project = await apiRequest<Project>("projects.manage", "/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            cm_number,
            practice,
            org_id,
            memory_enabled,
            visibility,
        }),
    });
    notifyProjectsChanged();
    return project;
}

export async function deleteAccount(): Promise<void> {
    return apiRequest<void>("account.delete", "/user/account", { method: "DELETE" });
}

// Settings' "Delete all" actions clear one workspace: `workspace` is
// "personal" or an organization id; omitted, the server deletes in Personal.

/**
 * What a "Delete all" did. It deletes only what the person could delete one
 * at a time; `kept` counts the rest, such as their chats in a project where
 * they are now a Viewer.
 */
export interface BulkDeleteOutcome {
    deleted: number;
    kept: number;
}

export async function deleteAllChats(workspace?: string): Promise<BulkDeleteOutcome> {
    return apiRequest<BulkDeleteOutcome>("chat.turn", workspacePath("/user/chats", workspace), {
        method: "DELETE",
    });
}

export async function deleteAllProjects(workspace?: string): Promise<BulkDeleteOutcome> {
    const outcome = await apiRequest<BulkDeleteOutcome>("projects.manage", workspacePath("/user/projects", workspace), {
        method: "DELETE",
    });
    notifyProjectsChanged();
    return outcome;
}

export async function deleteAllTabularReviews(
    workspace?: string,
): Promise<BulkDeleteOutcome> {
    return apiRequest<BulkDeleteOutcome>("tabular.run", workspacePath("/user/tabular-reviews", workspace), {
        method: "DELETE",
    });
}

export async function deleteAllMemories(workspace?: string): Promise<void> {
    return apiRequest<void>("memory.update", workspacePath("/user/memories", workspace), {
        method: "DELETE",
    });
}

export async function deleteAllLibrary(workspace?: string): Promise<BulkDeleteOutcome> {
    return apiRequest<BulkDeleteOutcome>("documents.directory", workspacePath("/user/library", workspace), {
        method: "DELETE",
    });
}

export async function deleteAllPlaybooks(workspace?: string): Promise<BulkDeleteOutcome> {
    return apiRequest<BulkDeleteOutcome>("playbooks.save", workspacePath("/user/playbooks", workspace), {
        method: "DELETE",
    });
}

export async function deleteAllSkills(workspace?: string): Promise<BulkDeleteOutcome> {
    return apiRequest<BulkDeleteOutcome>("skills.run", workspacePath("/user/skills", workspace), {
        method: "DELETE",
    });
}

/** What "Delete all data" deleted and kept, kind by kind. */
export interface WorkspaceDataOutcome {
    projects: BulkDeleteOutcome;
    chats: BulkDeleteOutcome;
    tabular_reviews: BulkDeleteOutcome;
    library: BulkDeleteOutcome;
    playbooks: BulkDeleteOutcome;
    skills: BulkDeleteOutcome;
    /**
     * The person's export files of the workspace; one still being built is
     * canceled and its files removed. Absent from a backend that predates it.
     */
    exports?: BulkDeleteOutcome;
}

/**
 * Everything each "Delete all" above reaches, in one request. The account,
 * its settings and memberships stay.
 */
export async function deleteAllData(workspace?: string): Promise<WorkspaceDataOutcome> {
    const outcome = await apiRequest<WorkspaceDataOutcome>("account.clear", workspacePath("/user/data", workspace), {
        method: "DELETE",
    });
    notifyProjectsChanged();
    return outcome;
}

export type MemoryStatus = "idle" | "scheduled" | "processing" | "failed";

export interface MemoryCurrent {
    enabled: boolean;
    content: string;
    /** Monotonic change token for compare-and-swap; nothing is kept per value. */
    revision: number;
    hash: string | null;
    updated_at: string | null;
    /** Actor provenance only. The endpoint deliberately does not expose email. */
    updated_by: string | null;
    source: "manual" | "curator" | "wipe" | "settings" | null;
    status: MemoryStatus;
    /** Changes whenever scheduling, processing, or failure status changes. */
    status_updated_at?: string;
}

/**
 * `path` for one of the caller's workspaces: "personal" or an organization
 * id. Omitted, the endpoint takes Personal. The caller's own memory is one
 * per workspace — Personal, and one for each organization they belong to —
 * each private to them.
 */
function workspacePath(path: string, workspace?: string): string {
    return workspace
        ? `${path}?${new URLSearchParams({ workspace }).toString()}`
        : path;
}

export async function getUserMemory(
    signal?: AbortSignal,
    workspace?: string,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>("memory.read", workspacePath("/user/memory", workspace), {
        signal,
    });
}

export async function updateUserMemory(
    content: string,
    expectedRevision: number,
    workspace?: string,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>("memory.update", workspacePath("/user/memory", workspace), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            content,
            expected_revision: expectedRevision,
        }),
    });
}

export async function setUserMemoryEnabled(
    enabled: boolean,
    workspace?: string,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        "memory.update", workspacePath("/user/memory/settings", workspace),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

export async function getProjectMemory(
    projectId: string,
    signal?: AbortSignal,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        "memory.read", `/projects/${encodeURIComponent(projectId)}/memory`,
        { signal },
    );
}

export async function updateProjectMemory(
    projectId: string,
    content: string,
    expectedRevision: number,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        "memory.update", `/projects/${encodeURIComponent(projectId)}/memory`,
        {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                content,
                expected_revision: expectedRevision,
            }),
        },
    );
}

export async function setProjectMemoryEnabled(
    projectId: string,
    enabled: boolean,
): Promise<MemoryCurrent> {
    return apiRequest<MemoryCurrent>(
        "memory.update", `/projects/${encodeURIComponent(projectId)}/memory/settings`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

// --- Async (durable) exports -----------------------------------------------
// POST schedules a backend job that builds the export off the request thread;
// the status endpoint is polled until "done"; the download endpoint streams
// the artifact. Unlike a synchronous GET export, a large export can
// neither time out the request nor die with a closed tab, and a re-click
// while one is building dedupes onto the running job.

export type UserExportType =
    | "account"
    | "chats"
    | "tabular-reviews"
    | "projects"
    | "library"
    | "playbooks"
    | "skills"
    | "audit-csv"
    | "documents-zip"
    | "memory-zip"
    | "everything-zip";

/** One file of a finished export that the backend split into parts. */
export type UserExportPart = {
    part: number;
    filename: string;
    size_bytes: number | null;
};

export type UserExportStatus =
    | { status: "pending" }
    | { status: "failed" }
    | { status: "done"; filename: string | null; parts?: UserExportPart[] };

/**
 * `params` carries the inputs of the filtered exports — the History CSV's
 * filter values (including username and event_ids for selected audit entries)
 * and documents-zip's `document_ids`. The backend re-validates them and 400s
 * on anything it would have rejected on the synchronous route.
 */
export async function startUserExport(
    type: UserExportType,
    params?: Record<string, unknown>,
): Promise<{ export_id: string }> {
    return apiRequest<{ export_id: string }>("export.build", "/user/exports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params ? { type, params } : { type }),
    });
}

export async function getUserExportStatus(
    exportId: string,
): Promise<UserExportStatus> {
    return apiRequest<UserExportStatus>(
        "export.build", `/user/exports/${encodeURIComponent(exportId)}`,
    );
}

/** `part` picks one part of an export split into parts, from 1. */
export async function downloadUserExport(exportId: string, part?: number): Promise<{
    blob: Blob;
    filename: string | null;
}> {
    const path = `/user/exports/${encodeURIComponent(exportId)}/download`;
    return apiBlobRequest(
        "export.build", part === undefined ? path : `${path}?part=${part}`,
    );
}

export type PracticeSetting =
    "private_practice" | "in_house" | "not_practising";

export type ProfessionalTitle =
    | "Partner"
    | "Senior Associate"
    | "Associate"
    | "Law Clerk"
    | "Counsel"
    | "General Counsel"
    | "Legal Counsel"
    | "Other";

export interface PersonalisationDetails {
    jurisdiction?: string | null;
    practiceSetting?: PracticeSetting | null;
    professionalTitle?: ProfessionalTitle | null;
    practiceAreas?: string[];}

export interface UserProfile extends RouterProfileLists {
    profilePhoto?: string | null;
    displayName: string | null;
    organisation: string | null;
    jurisdiction: string | null;
    practiceSetting: PracticeSetting | null;
    professionalTitle: ProfessionalTitle | null;
    practiceAreas: string[];
    onboardingVersion: number | null;
    onboardingComplete: boolean;
    passwordSet: boolean;
    messageCreditsUsed: number;
    creditsResetDate: string;
    creditsRemaining: number;
    tier: string;
    titleModel: string | null;
    tabularModel: string | null;
    memoryCuratorModel: string | null;
    subagentModel: string | null;
    subagentReasoning: NonNullable<Message["reasoning"]> | null;
    lastSelectedChatModel: string | null;
    lastSelectedReasoningLevel: NonNullable<Message["reasoning"]>;
    mfaOnLogin: boolean;
    /**
     * The deployment answers CourtListener lookups from its bulk index, so
     * the connector is installed for everyone without a token.
     */
    courtlistenerBulkData?: boolean;
    quickActionsVisible: boolean;
    /** Whether responses and subagents show the model, effort and tokens they used. */
    responseDetailsVisible?: boolean;
    darkMode: boolean;
    projectMemoryDefault: boolean;
    /** Absent only when a forked server or a proxy/misroute answers; see `hasApiKeyStatus`. */
    apiKeyStatus?: ApiKeyStatus;
}

/** Uploads a cropped profile-photo data URL, or removes the current photo when passed null. */
export async function setUserProfilePhoto(photo: string | null): Promise<{ profilePhoto: string | null }> {
    return apiRequest("settings.profile", "/user/profile/photo", photo === null
        ? { method: "DELETE" }
        : {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ data_url: photo }),
        });
}

export interface UserLookupResult {
    exists: boolean;
    email: string;
    display_name: string | null;
}

// ---------------------------------------------------------------------------
// Audit history
// ---------------------------------------------------------------------------

export interface AuditEvent {
    org_id?: string | null;
    /**
     * Current name of `org_id`'s organization, on personal activity rows
     * only; `null` when it no longer exists. Absent for Personal rows.
     */
    org_name?: string | null;
    id: string;
    created_at: string;
    user_display_name: string | null;
    /** Current name of the affected member or invitation recipient. */
    affected_user_display_name?: string | null;
    /** Current photo of an actor in the authorized organization audit page. */
    user_profile_photo?: string | null;
    user_email: string | null;
    action: string;
    status: string;
    title: string | null;
    surface: string | null;
    project_id: string | null;
    chat_id: string | null;
    document_id: string | null;
    review_id: string | null;
    model: string | null;
    detail: Record<string, unknown> | null;
}

export async function getAuditHistory(
    params: {
        orgId?: string;
        /** Personal activity only: "personal" or an organization's id. */
        workspace?: string;
        username?: string;
        actorUserId?: string;
        q?: string;
        action?: string;
        status?: string;
        surface?: string;
        from?: string;
        to?: string;
        sortBy?: "created_at" | "user_email" | "title" | "model";
        sortDirection?: "asc" | "desc";
        page?: number;
    },
    signal?: AbortSignal,
): Promise<{
    events: AuditEvent[];
    total: number;
    page: number;
    pageSize: number;
}> {
    const qs = new URLSearchParams();
    if (params.orgId) qs.set("org_id", params.orgId);
    if (params.workspace) qs.set("workspace", params.workspace);
    if (params.username) qs.set("username", params.username);
    if (params.actorUserId) qs.set("actor_user_id", params.actorUserId);
    if (params.q) qs.set("q", params.q);
    if (params.action) qs.set("action", params.action);
    if (params.status) qs.set("status", params.status);
    if (params.surface) qs.set("surface", params.surface);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.sortBy) qs.set("sort_by", params.sortBy);
    if (params.sortDirection) qs.set("sort_dir", params.sortDirection);
    if (params.page) qs.set("page", String(params.page));
    return apiRequest("audit.read", `/audit?${qs.toString()}`, { signal });
}

/** Search the people represented in an organization's audit log, one page at a time. */
export async function getAuditActors(
    params: { orgId: string; search?: string; offset?: number },
    signal?: AbortSignal,
): Promise<AuditActorPage> {
    const qs = new URLSearchParams({ org_id: params.orgId });
    if (params.search) qs.set("q", params.search);
    if (params.offset) qs.set("offset", String(params.offset));
    return apiRequest("audit.read", `/audit/actors?${qs.toString()}`, { signal });
}

/**
 * Model usage on API keys over a range of days: an organization's (everyone's
 * for its owners and admins, the caller's own for a member), or the caller's
 * own in Personal. No range is the current calendar month.
 */
export async function getApiKeyUsage(
    params: { orgId?: string | null; from?: string; to?: string },
    signal?: AbortSignal,
): Promise<ApiKeyUsage> {
    const qs = new URLSearchParams();
    if (params.orgId) qs.set("org_id", params.orgId);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    const query = qs.toString();
    const wire = await apiRequest<ApiKeyUsageWire>(
        "usage.read",
        query ? `/usage?${query}` : "/usage",
        { signal },
    );
    return toApiKeyUsage(wire);
}

export async function getUserProfile(): Promise<UserProfile> {
    return apiRequest<UserProfile>("settings.profile", "/user/profile");
}

export async function lookupUserByEmail(
    email: string,
): Promise<UserLookupResult> {
    return apiRequest<UserLookupResult>(
        "settings.profile", `/user/lookup?email=${encodeURIComponent(email)}`,
    );
}

export async function updateUserProfile(payload: {
    displayName?: string | null;
    organisation?: string | null;
    jurisdiction?: string | null;
    practiceSetting?: PracticeSetting | null;
    professionalTitle?: ProfessionalTitle | null;
    practiceAreas?: string[];
    titleModel?: string | null;
    tabularModel?: string | null;
    memoryCuratorModel?: string | null;
    subagentModel?: string | null;
    subagentReasoning?: NonNullable<Message["reasoning"]> | null;
    lastSelectedChatModel?: string | null;
    lastSelectedReasoningLevel?: NonNullable<Message["reasoning"]>;
    quickActionsVisible?: boolean;
    responseDetailsVisible?: boolean;
    darkMode?: boolean;
    projectMemoryDefault?: boolean;
} & Partial<RouterProfileLists>): Promise<UserProfile> {
    return apiRequest<UserProfile>("settings.profile", "/user/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export interface CustomInstructions {
    content: string;
}

export async function getCustomInstructions(
    signal?: AbortSignal,
): Promise<CustomInstructions> {
    return apiRequest<CustomInstructions>("settings.profile", "/user/custom-instructions", {
        signal,
    });
}

export async function updateCustomInstructions(
    content: string,
): Promise<CustomInstructions> {
    return apiRequest<CustomInstructions>("settings.profile", "/user/custom-instructions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
    });
}

/**
 * Mirrors RESPONSE_STYLE_OPTIONS in the backend user module. The language
 * codes mirror backend/src/lib/responseLanguages.ts and are listed in the
 * order the selector shows them.
 */
export const RESPONSE_STYLE_OPTIONS = {
    verbosity: ["concise", "balanced", "detailed"],
    formatting: ["balanced", "less", "more"],
    tone: ["formal", "balanced", "plain"],
    language: [
        "auto",
        "en-US",
        "en-GB",
        "ar",
        "zh-Hans",
        "zh-Hant",
        "cs",
        "da",
        "nl",
        "fi",
        "fr",
        "de",
        "el",
        "he",
        "hi",
        "id",
        "it",
        "ja",
        "ko",
        "ms",
        "nb",
        "pl",
        "pt-BR",
        "pt-PT",
        "ru",
        "es",
        "sv",
        "th",
        "tr",
        "uk",
        "vi",
    ],
} as const;

export type ResponseStyleField = keyof typeof RESPONSE_STYLE_OPTIONS;

export type ResponseStyle = {
    [Field in ResponseStyleField]: (typeof RESPONSE_STYLE_OPTIONS)[Field][number];
};

export async function getResponseStyle(
    signal?: AbortSignal,
): Promise<ResponseStyle> {
    return apiRequest<ResponseStyle>("settings.profile", "/user/response-style", { signal });
}

/** Sends only the changed fields; the response is the full saved style. */
export async function updateResponseStyle(
    update: Partial<ResponseStyle>,
): Promise<ResponseStyle> {
    return apiRequest<ResponseStyle>("settings.profile", "/user/response-style", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update),
    });
}

/** Mirrors backend/src/lib/webSearch/settings.ts. */
export const WEB_SEARCH_BACKENDS = ["brave", "tavily", "deepseek"] as const;

export type WebSearchBackend = (typeof WEB_SEARCH_BACKENDS)[number];

/** A search service that needs no key; only the desktop app offers one. */
export type KeylessWebSearchBackend = "duckduckgo";

export type ProviderFamilyChoice =
    | "provider"
    | WebSearchBackend
    | KeylessWebSearchBackend
    | "off";

export type OtherFamilyChoice = WebSearchBackend | KeylessWebSearchBackend | "off";

export type WebSearchSettings = {
    enabled: boolean;
    claude: ProviderFamilyChoice;
    openai: ProviderFamilyChoice;
    /** OpenRouter models' own choice; only the desktop backend has one. */
    openrouter?: ProviderFamilyChoice;
    other: OtherFamilyChoice;
};

/** The choices a backend offers each family, when they differ from the web's. */
export type WebSearchChoices = {
    claude: ProviderFamilyChoice[];
    openai: ProviderFamilyChoice[];
    openrouter?: ProviderFamilyChoice[];
    other: OtherFamilyChoice[];
};

/** The desktop backend adds `choices`; a web deployment sends the settings alone. */
export type WebSearchSettingsResponse = WebSearchSettings & {
    choices?: WebSearchChoices;
};

export async function getWebSearchSettings(
    signal?: AbortSignal,
): Promise<WebSearchSettingsResponse> {
    return apiRequest<WebSearchSettingsResponse>("settings.profile", "/user/web-search", { signal });
}

export async function updateWebSearchSettings(
    update: Partial<WebSearchSettings>,
): Promise<WebSearchSettingsResponse> {
    return apiRequest<WebSearchSettingsResponse>("settings.profile", "/user/web-search", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update),
    });
}

export async function completeUserOnboarding(
    payload: PersonalisationDetails = {},
): Promise<UserProfile> {
    return apiRequest<UserProfile>("settings.profile", "/user/onboarding", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function syncUserPasswordSet(): Promise<UserProfile> {
    return apiRequest<UserProfile>("settings.profile", "/user/security/password-set", {
        method: "POST",
    });
}

export async function updateUserMfaOnLogin(
    enabled: boolean,
): Promise<UserProfile> {
    return apiRequest<UserProfile>("settings.profile", "/user/security/mfa-login", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
    });
}

export type ApiKeyProvider =
    | "claude"
    | "gemini"
    | "openai"
    | "mistral"
    | "openrouter"
    | "vercel"
    | "opencode-go"
    | "bedrock"
    | "azure"
    | "azure-foundry"
    | "vertex"
    | "xai"
    | "custom"
    | "courtlistener"
    | WebSearchBackend;
/**
 * Whose key a provider runs on: the person's own, their organization's, or
 * the deployment's. "org" only ever appears in an organization's status.
 */
type ApiKeySource = "user" | "org" | "env" | null;

/**
 * The non-secret setting saved with a user's own key: the AWS region of a
 * Bedrock key, the Azure resource of an Azure OpenAI or Azure AI Foundry key,
 * the Vertex AI location of a service-account key, the base URL of a custom
 * OpenAI-compatible endpoint.
 */
export type ApiKeySettings = {
    bedrock?: { region: string } | null;
    azure?: { endpoint: string } | null;
    "azure-foundry"?: { endpoint: string } | null;
    vertex?: { location: string } | null;
    custom?: { baseUrl: string } | null;
};
export type ApiKeyState = Record<
    ApiKeyProvider,
    {
        configured: boolean;
        source: ApiKeySource;
        enabled?: boolean;
    }
>;

export type ApiKeyStatus = Record<ApiKeyProvider, boolean> & {
    sources?: Partial<Record<ApiKeyProvider, ApiKeySource>>;
    enabled?: Partial<Record<ApiKeyProvider, boolean>>;
    settings?: ApiKeySettings;
    /**
     * The providers this backend offers, when they differ from the web's:
     * the desktop backend sends them; a web deployment does not, and offers
     * every one.
     */
    providers?: ApiKeyProvider[];
};

export interface OllamaModelOption {
    id: string;
    label: string;
    group: "Local";
}

export interface ConfiguredModelOption {
    id: string;
    label: string;
    group: "Configured";
    location: "cloud" | "local";
    source: "Configured";
}

export interface RouterCatalogModel {
    id: string;
    label: string;
    pricing?: {
        input?: string;
        output?: string;
        variesByProvider?: boolean;
        tiered?: boolean;
    };
}

export async function getOllamaModels(): Promise<OllamaModelOption[]> {
    const { models } = await apiRequest<{ models: OllamaModelOption[] }>(
        "settings.keys", "/models/ollama",
    );
    return models;
}

export async function getConfiguredModels(): Promise<ConfiguredModelOption[]> {
    const { models } = await apiRequest<{ models: ConfiguredModelOption[] }>(
        "settings.keys", "/models/configured",
    );
    return models;
}

/**
 * A provider's model catalog. With `workspace` set to an organization id it
 * is listed with the key that organization's work runs on — how its admins
 * choose the models its key may run — and otherwise with the caller's own.
 */
async function getProviderCatalog(
    provider: string,
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    const query = workspace
        ? `?workspace=${encodeURIComponent(workspace)}`
        : "";
    const { models } = await apiRequest<{ models: RouterCatalogModel[] }>(
        "settings.keys", `/models/${provider}${query}`,
    );
    return models;
}

export function getOpenRouterModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("openrouter", workspace);
}

export function getVercelModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("vercel", workspace);
}

export function getBedrockModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("bedrock", workspace);
}

export function getXaiModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("xai", workspace);
}

/** Models reported by the user's own OpenAI-compatible endpoint. */
export function getCustomEndpointModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("custom", workspace);
}

export function getOpenCodeGoModels(
    workspace?: string,
): Promise<RouterCatalogModel[]> {
    return getProviderCatalog("opencode-go", workspace);
}

/**
 * Save, replace or remove a key. Keys that are saved with a setting (a region,
 * endpoint, location or base URL) also send it; a setting with a null key changes the saved key's setting only.
 */
export async function saveApiKey(
    provider: ApiKeyProvider,
    apiKey: string | null,
    settings?: ApiKeySettings[keyof ApiKeySettings],
): Promise<ApiKeyStatus> {
    return apiRequest<ApiKeyStatus>("settings.keys", `/user/api-keys/${provider}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
            settings ? { api_key: apiKey, settings } : { api_key: apiKey },
        ),
    });
}

export async function setApiKeyEnabled(
    provider: ApiKeyProvider,
    enabled: boolean,
): Promise<ApiKeyStatus> {
    return apiRequest<ApiKeyStatus>("settings.keys", `/user/api-keys/${provider}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
    });
}

interface McpToolSummary {
    id: string;
    toolName: string;
    openaiToolName: string;
    title: string | null;
    description: string | null;
    enabled: boolean;
    readOnly: boolean;
    destructive: boolean;
    /** Changes data; held for approval when the connector asks for permission. */
    write: boolean;
    lastSeenAt: string;
}

/** What a call to a tool does in a conversation. */
export type ToolPermission = "allow" | "ask" | "never";

export interface McpConnectorSummary {
    id: string;
    name: string;
    transport: "streamable_http";
    serverUrl: string;
    authType: "none" | "bearer" | "oauth";
    enabled: boolean;
    requireWriteApproval: boolean;
    /** Disables write tools while preserving individual tool choices. */
    readOnly?: boolean;
    hasAuthConfig: boolean;
    customHeaderKeys: string[];
    oauthConnected: boolean;
    toolPolicy: Record<string, unknown>;
    tools: McpToolSummary[];
    toolCount: number;
    createdAt: string;
    updatedAt: string;
}

export interface McpConnectorCreateResult {
    connector: McpConnectorSummary;
    oauthRequired: boolean;
}

/**
 * A connector route in one workspace. A person keeps a separate set of
 * connections for Personal and for each organization they belong to;
 * `workspace` names which ("personal" or an organization id). Omitted, the
 * server reads it as Personal. A workspace the caller has left answers 404
 * `workspace_not_found`.
 */
function connectorPath(path: string, workspace?: string): string {
    return workspace
        ? `${path}?${new URLSearchParams({ workspace }).toString()}`
        : path;
}

export async function listMcpConnectors(
    workspace?: string,
): Promise<McpConnectorSummary[]> {
    return apiRequest<McpConnectorSummary[]>(
        "settings.connectors", connectorPath("/user/mcp-connectors", workspace),
    );
}

export async function getMcpConnector(
    connectorId: string,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        "settings.connectors", `/user/mcp-connectors/${connectorId}`,
    );
}

export async function createMcpConnector(
    payload: {
        name: string;
        serverUrl: string;
        bearerToken?: string | null;
        headers?: Record<string, string>;
    },
    workspace?: string,
): Promise<McpConnectorCreateResult> {
    return apiRequest<McpConnectorCreateResult>(
        "settings.connectors", connectorPath("/user/mcp-connectors", workspace),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
    );
}

export async function updateMcpConnector(
    connectorId: string,
    payload: {
        name?: string;
        serverUrl?: string;
        enabled?: boolean;
        requireWriteApproval?: boolean;
        readOnly?: boolean;
        bearerToken?: string | null;
        headers?: Record<string, string>;
    },
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        "settings.connectors", `/user/mcp-connectors/${connectorId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
    );
}

export async function deleteMcpConnector(connectorId: string): Promise<void> {
    return apiRequest<void>("settings.connectors", `/user/mcp-connectors/${connectorId}`, {
        method: "DELETE",
    });
}

export async function refreshMcpConnectorTools(
    connectorId: string,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        "settings.connectors", `/user/mcp-connectors/${connectorId}/refresh-tools`,
        { method: "POST" },
    );
}

export async function startMcpConnectorOAuth(connectorId: string): Promise<{
    authorizationUrl: string | null;
    alreadyAuthorized: boolean;
    callbackOrigin: string;
}> {
    return apiRequest<{
        authorizationUrl: string | null;
        alreadyAuthorized: boolean;
        callbackOrigin: string;
    }>("settings.connectors", `/user/mcp-connectors/${connectorId}/oauth/start`, { method: "POST" });
}

export async function setMcpToolEnabled(
    connectorId: string,
    toolId: string,
    enabled: boolean,
): Promise<McpConnectorSummary> {
    return apiRequest<McpConnectorSummary>(
        "settings.connectors", `/user/mcp-connectors/${connectorId}/tools/${toolId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

// ---------------------------------------------------------------------------
// Native Google Drive integration (first-party — not an MCP connector)
// ---------------------------------------------------------------------------

export type GoogleDriveStatus = import("@mike/contracts").GoogleDriveStatus;

/**
 * Error code the backend attaches when a connector cannot start because the
 * deployment is missing operator-side setup (an OAuth client for a provider
 * with no dynamic registration). Its `detail` is repo-authored setup text
 * safe to show verbatim — unlike every other connector failure, which the
 * backend sanitizes to a fixed string.
 */
export const CONNECTOR_SETUP_REQUIRED_CODE = "connector_setup_required";

export function isConnectorSetupError(error: unknown): error is MikeApiError {
    return (
        error instanceof MikeApiError &&
        error.code === CONNECTOR_SETUP_REQUIRED_CODE
    );
}

export async function getGoogleDriveStatus(
    workspace?: string,
): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>(
        "google.drive", connectorPath("/user/integrations/google-drive", workspace),
    );
}

export async function startGoogleDriveOAuth(workspace?: string): Promise<{
    authorizationUrl: string;
}> {
    return apiRequest<{ authorizationUrl: string }>(
        "google.drive", connectorPath("/user/integrations/google-drive/oauth/start", workspace),
        { method: "POST" },
    );
}

export async function cancelGoogleDriveOAuth(
    state: string,
    workspace?: string,
): Promise<void> {
    await apiRequest(
        "google.drive", connectorPath("/user/integrations/google-drive/oauth/cancel", workspace),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state }),
        },
    );
}

export async function disconnectGoogleDrive(workspace?: string): Promise<void> {
    return apiRequest<void>(
        "google.drive", connectorPath("/user/integrations/google-drive", workspace),
        { method: "DELETE" },
    );
}

export async function updateGoogleDriveSettings(
    settings: {
        enabled?: boolean;
        requireWriteApproval?: boolean;
        readOnly?: boolean;
    },
    workspace?: string,
): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>(
        "google.drive", connectorPath("/user/integrations/google-drive", workspace),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(settings),
        },
    );
}

export async function setGoogleDriveToolEnabled(
    toolName: string,
    enabled: boolean,
    workspace?: string,
): Promise<GoogleDriveStatus> {
    return apiRequest<GoogleDriveStatus>(
        "google.drive", connectorPath(
            `/user/integrations/google-drive/tools/${encodeURIComponent(toolName)}`,
            workspace,
        ),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

export type GoogleDrivePickerSession =
    import("@mike/contracts").GoogleDrivePickerSession;

/**
 * A short-lived Drive token plus the keys the Google Picker needs, for the
 * Drive connection of `workspace`.
 */
export async function createGoogleDrivePickerSession(
    workspace?: string,
): Promise<GoogleDrivePickerSession> {
    return apiRequest<GoogleDrivePickerSession>(
        "google.drive", connectorPath(
            "/user/integrations/google-drive/picker-session",
            workspace,
        ),
        { method: "POST" },
    );
}

// ---------------------------------------------------------------------------
// CourtListener connector: an on/off switch and an optional own token, both
// per workspace.
// ---------------------------------------------------------------------------

export type CourtListenerConnectorStatus =
    import("@mike/contracts").CourtListenerConnectorStatus;

export async function getCourtListenerConnector(
    workspace?: string,
): Promise<CourtListenerConnectorStatus> {
    return apiRequest<CourtListenerConnectorStatus>(
        "settings.connectors", connectorPath("/user/integrations/courtlistener", workspace),
    );
}

export async function setCourtListenerConnectorEnabled(
    enabled: boolean,
    workspace?: string,
): Promise<CourtListenerConnectorStatus> {
    return apiRequest<CourtListenerConnectorStatus>(
        "settings.connectors", connectorPath("/user/integrations/courtlistener", workspace),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

/** Saves the caller's own token; the server also turns the switch on. */
export async function saveCourtListenerConnectorToken(
    token: string,
    workspace?: string,
): Promise<CourtListenerConnectorStatus> {
    return apiRequest<CourtListenerConnectorStatus>(
        "settings.connectors", connectorPath("/user/integrations/courtlistener/token", workspace),
        {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
        },
    );
}

export async function deleteCourtListenerConnectorToken(
    workspace?: string,
): Promise<CourtListenerConnectorStatus> {
    return apiRequest<CourtListenerConnectorStatus>(
        "settings.connectors", connectorPath("/user/integrations/courtlistener/token", workspace),
        { method: "DELETE" },
    );
}

export async function getProject(projectId: string): Promise<Project> {
    return apiRequest<Project>("projects.manage", `/projects/${projectId}`);
}

export async function updateProject(
    projectId: string,
    payload: {
        name?: string;
        cm_number?: string;
        practice?: string | null;
        visibility?: ContentVisibility;
    },
): Promise<Project> {
    const project = await apiRequest<Project>("projects.manage", `/projects/${projectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    notifyProjectsChanged();
    return project;
}

export async function deleteProject(projectId: string): Promise<void> {
    await apiRequest("projects.manage", `/projects/${projectId}`, { method: "DELETE" });
    notifyProjectsChanged();
}

/**
 * Someone who can administer a resource, with an address to reach them.
 * `source` says how they got there: the creator, a direct Owner grant, or
 * being an Owner or Admin of the owning organization.
 */
export interface ProjectContact {
    user_id: string | null;
    email: string | null;
    display_name: string | null;
    source: "creator" | "grant" | "organization";
}

export interface ProjectPeople {
    scope?: "direct" | "organization" | "project";
    inherited_from_project_id?: string;
    /**
     * The creator. Null is legitimate: an organization's project outlives the
     * account that opened it, and the org's admins administer it from then on.
     */
    owner: {
        user_id: string;
        email: string | null;
        display_name: string | null;
        profile_photo?: string | null;
        role?: ProjectRole;
    } | null;
    /** Direct recipients and their grant roles. */
    members: {
        user_id?: string | null;
        email: string;
        display_name: string | null;
        profile_photo?: string | null;
        role?: AccessAssignmentRole;
    }[];
    admin_contacts?: ProjectContact[];
}

export async function getProjectPeople(
    projectId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>("projects.manage", `/projects/${projectId}/people`);
}

// ---------------------------------------------------------------------------
// Project access grants
// ---------------------------------------------------------------------------
//
// One row per recipient, each carrying its own project role. This replaces the
// roleless `shared_with` email array. Direct grants belong only to personal
// resources; organization resources use organization-member overrides.

export interface ProjectGrant {
    id?: string;
    project_id?: string;
    user_id?: string;
    email: string;
    role: AccessAssignmentRole;
    created_by?: string | null;
    created_at?: string;
    updated_at?: string;
}

export interface ContentAccessGrant {
    id?: string;
    user_id?: string;
    email: string;
    role: AccessAssignmentRole;
    created_by?: string | null;
    created_at?: string;
    updated_at?: string;
    chat_id?: string;
    tabular_review_id?: string;
}

export interface ContentAccess {
    scope: "direct" | "project";
    inherited_from_project_id?: string;
    org_id: string | null;
    access_role: ProjectRole;
    grants: ContentAccessGrant[];
}

export interface ProjectAccess {
    scope: "direct" | "organization";
    org_id: string | null;
    /** The caller's own role, so the dialog knows whether to offer controls. */
    access_role: ProjectRole;
    grants: ProjectGrant[];
}

export async function getProjectAccess(
    projectId: string,
): Promise<ProjectAccess> {
    return apiRequest<ProjectAccess>("projects.manage", `/projects/${projectId}/access`);
}

/** Create or re-role one recipient (the endpoint upserts, so both are POST). */
export async function grantProjectAccess(
    projectId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ProjectGrant> {
    return apiRequest<ProjectGrant>("projects.manage", `/projects/${projectId}/access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function revokeProjectAccess(
    projectId: string,
    email: string,
): Promise<void> {
    await apiRequest(
        "projects.manage", `/projects/${projectId}/access/${encodeURIComponent(email)}`,
        { method: "DELETE" },
    );
}

// ---------------------------------------------------------------------------
// Organizations
// ---------------------------------------------------------------------------

export interface Org {
    id: string;
    name: string;
    created_by: string | null;
    created_at?: string;
    updated_at?: string;
    /** The caller's role in this org. */
    role: OrgRole;
    can_access_private_content?: boolean;
    /**
     * When the organization's logo was last set, or null/absent for none. It
     * says whether there is a logo to fetch, and changes when the logo does.
     */
    logo_updated_at?: string | null;
    /** Accepted roster size, so a card can say "N members" without a fetch. */
    member_count?: number;
    /**
     * Whether members other than owners may export, and bulk-delete, their
     * own work in this organization from Settings > Privacy & Data. Absent
     * from a server that predates them, which reads as not allowed.
     */
    allow_member_exports?: boolean;
    allow_member_deletes?: boolean;
}

/**
 * Bare org_members row, as mutation endpoints return it (PATCH /members/:id
 * responds with the updated row — no profile enrichment).
 */
export interface OrgMemberRow {
    id: string;
    user_id: string;
    role: OrgRole;
    can_access_private_content?: boolean;
    created_at?: string;
}

/** Roster row from GET /members: the bare row plus mirrored profile fields. */
export interface OrgMember extends OrgMemberRow {
    profile_photo?: string | null;
    email: string | null;
    display_name: string | null;
}

/**
 * An invitation. Membership is only ever created by accepting one of these —
 * there is no endpoint that drops somebody into an organization full of
 * confidential material without their consent.
 *
 * `status` is reported lazily: a pending row past `expires_at` comes back as
 * "expired" without anything having written to it.
 */
export type OrgInvitationStatus =
    | "pending"
    | "accepted"
    | "declined"
    | "cancelled"
    | "expired";

export interface OrgInvitation {
    id: string;
    org_id: string;
    email: string;
    role: OrgRole;
    invited_by: string | null;
    status: OrgInvitationStatus;
    expires_at: string;
    created_at: string;
    accepted_at: string | null;
    declined_at: string | null;
    cancelled_at: string | null;
    /** Admin roster only. */
    invited_by_email?: string | null;
    /** Recipient list only — the recipient is not a member yet, so they
     *  cannot look the organization's name up any other way. */
    org_name?: string | null;
}

export async function listOrgs(): Promise<Org[]> {
    return apiRequest<Org[]>("organizations.manage", "/orgs");
}

export type { DeletedOrganization } from "@mike/contracts";

export async function listDeletedOrganizations(): Promise<import("@mike/contracts").DeletedOrganization[]> {
    return apiRequest("organizations.manage", "/orgs/deleted");
}

export async function restoreOrganization(orgId: string): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/restore`, { method: "POST" });
}

export async function createOrg(name: string): Promise<Org> {
    return apiRequest<Org>("organizations.manage", "/orgs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function getOrg(orgId: string): Promise<Org> {
    return apiRequest<Org>("organizations.manage", `/orgs/${orgId}`);
}

export async function updateOrg(orgId: string, name: string): Promise<Org> {
    return apiRequest<Org>("organizations.manage", `/orgs/${orgId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

/** Soft-delete an organization for 30 days. Owner only. */
export async function deleteOrg(orgId: string): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}`, { method: "DELETE" });
}

export type OrgDataKind =
    | "chats"
    | "tabular-reviews"
    | "projects"
    | "library"
    | "playbooks"
    | "skills"
    | "memories";

/** Permanently deletes one kind of content across an organization. Owner only. */
export async function deleteOrgData(
    orgId: string,
    kind: OrgDataKind,
): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/data/${kind}`, { method: "DELETE" });
    // Purging the organization's projects empties members' project lists.
    if (kind === "projects") notifyProjectsChanged();
}

/**
 * The organization's logo as a data URL, or null when it has none. Shown in
 * the sidebar in place of the app's logo while its workspace is active.
 */
export async function getOrgLogo(orgId: string): Promise<string | null> {
    try {
        const logo = await apiRequest<{ data_url: string }>(
            "organizations.manage", `/orgs/${orgId}/logo`,
        );
        return logo.data_url || null;
    } catch (error) {
        if (error instanceof MikeApiError && error.status === 404) return null;
        throw error;
    }
}

/** Set or replace the logo, sent as a PNG, JPEG or WebP data URL. */
export async function saveOrgLogo(
    orgId: string,
    dataUrl: string,
): Promise<{ logo_updated_at: string }> {
    return apiRequest<{ logo_updated_at: string }>("organizations.manage", `/orgs/${orgId}/logo`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data_url: dataUrl }),
    });
}

export async function deleteOrgLogo(orgId: string): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/logo`, { method: "DELETE" });
}

/**
 * An organization's model provider keys, as its members see them. Never a
 * key itself: only which providers are set up.
 */
export interface OrgApiKeySettings {
    /** The organization's own keys. */
    keys: ApiKeyStatus;
    /**
     * What the caller can run in the organization: its keys, with their own
     * beneath where that is allowed. The model picker reads this.
     */
    effective: ApiKeyStatus;
    /**
     * The models the organization's key may run, per "model list" provider.
     * Keyed by router slug; chosen by its owners and admins.
     */
    router_models: Record<string, string[]>;
    /**
     * The lists that govern the caller's work here: the organization's for
     * each provider whose key it holds, their own for the rest.
     */
    effective_router_models: Record<string, string[]>;
    /** Whether the caller may change any of this (owners and admins). */
    can_manage: boolean;
}

export async function getOrgApiKeys(orgId: string): Promise<OrgApiKeySettings> {
    return apiRequest<OrgApiKeySettings>("settings.keys", `/orgs/${orgId}/api-keys`);
}

export async function saveOrgApiKey(
    orgId: string,
    provider: ApiKeyProvider,
    apiKey: string | null,
    settings?: ApiKeySettings[keyof ApiKeySettings],
): Promise<OrgApiKeySettings> {
    return apiRequest<OrgApiKeySettings>(
        "settings.keys", `/orgs/${orgId}/api-keys/${provider}`,
        {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
                settings ? { api_key: apiKey, settings } : { api_key: apiKey },
            ),
        },
    );
}

/** Replace the models the organization's key for one provider may run. */
export async function saveOrgRouterModels(
    orgId: string,
    provider: ApiKeyProvider,
    modelIds: string[],
): Promise<OrgApiKeySettings> {
    return apiRequest<OrgApiKeySettings>(
        "organizations.manage", `/orgs/${orgId}/api-keys/${provider}/models`,
        {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model_ids: modelIds }),
        },
    );
}

export async function setOrgApiKeyEnabled(
    orgId: string,
    provider: ApiKeyProvider,
    enabled: boolean,
): Promise<OrgApiKeySettings> {
    return apiRequest<OrgApiKeySettings>(
        "settings.keys", `/orgs/${orgId}/api-keys/${provider}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

/**
 * What an organization sets for work in its workspace: the Features and
 * Model Preferences a person sets for themselves in Personal. Every member
 * reads them; owners and admins change them.
 */
export interface OrgPreferences {
    title_model: string | null;
    tabular_model: string | null;
    memory_curator_model: string | null;
    subagent_model: string | null;
    subagent_reasoning: NonNullable<Message["reasoning"]> | null;
    quick_actions_visible: boolean;
    response_details_visible: boolean;
    web_search: WebSearchSettingsResponse;
}

/** A change to an organization's preferences; `web_search` merges. */
export type OrgPreferencesUpdate = Partial<
    Omit<OrgPreferences, "web_search">
> & { web_search?: Partial<WebSearchSettings> };

export async function getOrgPreferences(
    orgId: string,
    signal?: AbortSignal,
): Promise<OrgPreferences> {
    return apiRequest<OrgPreferences>(
        "organizations.manage", `/orgs/${orgId}/preferences`,
        { signal },
    );
}

export async function updateOrgPreferences(
    orgId: string,
    update: OrgPreferencesUpdate,
): Promise<OrgPreferences> {
    return apiRequest<OrgPreferences>(
        "organizations.manage", `/orgs/${orgId}/preferences`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(update),
        },
    );
}

export interface OrgMemberDataPolicy {
    allow_member_exports: boolean;
    allow_member_deletes: boolean;
}

/** Whether members may export and bulk-delete their work here (owners only). */
export async function setOrgMemberDataPolicy(
    orgId: string,
    policy: OrgMemberDataPolicy,
): Promise<OrgMemberDataPolicy> {
    return apiRequest<OrgMemberDataPolicy>("organizations.manage", `/orgs/${orgId}/member-data-policy`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(policy),
    });
}

export async function listOrgMembers(orgId: string): Promise<OrgMember[]> {
    return apiRequest<OrgMember[]>("organizations.manage", `/orgs/${orgId}/members`);
}

export type { OrgPrivateContentItem, OrgPrivateContentKind, OrgPrivateContentPage } from "@mike/contracts";

export async function listOrgPrivateContent(orgId: string, offset = 0, search = "") {
    const query = new URLSearchParams({ limit: "50", offset: String(offset), search });
    return apiRequest<import("@mike/contracts").OrgPrivateContentPage>("organizations.manage", `/orgs/${orgId}/private-content?${query}`);
}

export async function setOrgPrivateContentPermission(orgId: string, userId: string, enabled: boolean): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/members/${userId}/private-content-permission`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
    });
}

export async function openOrgPrivateContent(orgId: string, kind: import("@mike/contracts").OrgPrivateContentKind, itemId: string): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/private-content/${kind}/${itemId}/open`, { method: "POST" });
}

export async function closeOrgPrivateContent(orgId: string, kind: import("@mike/contracts").OrgPrivateContentKind, itemId: string): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/private-content/${kind}/${itemId}`, { method: "DELETE" });
}

export async function updateOrgMember(
    orgId: string,
    userId: string,
    role: OrgRole,
): Promise<OrgMemberRow> {
    return apiRequest<OrgMemberRow>("organizations.manage", `/orgs/${orgId}/members/${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role }),
    });
}

/** Asked before removing a member, or before leaving (the caller's own id). */
export async function getOrgMemberHandover(
    orgId: string,
    userId: string,
    departingUserIds?: string[],
): Promise<OrgMemberHandover> {
    const query = departingUserIds?.length
        ? `?${new URLSearchParams({ departing_user_ids: departingUserIds.join(",") })}`
        : "";
    return apiRequest<OrgMemberHandover>(
        "organizations.manage", `/orgs/${orgId}/members/${userId}/handover${query}`,
    );
}

/**
 * Remove a member, or leave (the caller's own id). `assignTo` names the
 * member who takes over shared work. If omitted, the server selects a
 * remaining organization owner. Unshared work is archived for 30 days.
 */
export async function removeOrgMember(
    orgId: string,
    userId: string,
    assignTo?: string,
): Promise<void> {
    const query = assignTo
        ? `?${new URLSearchParams({ assign_to: assignTo }).toString()}`
        : "";
    await apiRequest("organizations.manage", `/orgs/${orgId}/members/${userId}${query}`, {
        method: "DELETE",
    });
}

/** Owner-only: private work left by departed members, by departure. */
export function listOrgDepartures(orgId: string): Promise<OrgDepartureList> {
    return apiRequest("organizations.manage", `/orgs/${orgId}/departures`);
}

/** Hands archived items to a member, who becomes their owner. */
export function reassignOrgDepartureArchives(
    orgId: string,
    archiveIds: string[],
    assignTo: string,
): Promise<OrgDepartureResolution> {
    return apiRequest("organizations.manage", `/orgs/${orgId}/archives/recover`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archive_ids: archiveIds, assign_to: assignTo }),
    });
}

/** Permanently deletes archived items with their contents. */
export function deleteOrgDepartureArchives(
    orgId: string,
    archiveIds: string[],
): Promise<OrgDepartureResolution> {
    return apiRequest("organizations.manage", `/orgs/${orgId}/archives/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archive_ids: archiveIds }),
    });
}

// --- Invitations: the admin's side ---------------------------------------

export async function listOrgInvitations(
    orgId: string,
): Promise<OrgInvitation[]> {
    return apiRequest<OrgInvitation[]>("organizations.manage", `/orgs/${orgId}/invitations`);
}

export async function createOrgInvitation(
    orgId: string,
    email: string,
    role: InvitableOrgRole,
): Promise<OrgInvitation> {
    return apiRequest<OrgInvitation>("organizations.manage", `/orgs/${orgId}/invitations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function cancelOrgInvitation(
    orgId: string,
    invitationId: string,
): Promise<void> {
    await apiRequest("organizations.manage", `/orgs/${orgId}/invitations/${invitationId}`, {
        method: "DELETE",
    });
}

export async function resendOrgInvitation(
    orgId: string,
    invitationId: string,
): Promise<OrgInvitation> {
    return apiRequest<OrgInvitation>(
        "organizations.manage", `/orgs/${orgId}/invitations/${invitationId}/resend`,
        { method: "POST" },
    );
}

// --- Invitations: the recipient's side ------------------------------------
//
// These hang off /user, not /orgs: the caller is not a member yet, so an
// org-scoped route would have to answer "which org?" before it could answer
// "are you allowed to know?". Matching is by the account's email, which is
// what lets an invitation sent before signup be claimed once the account
// exists.

export async function listMyOrgInvitations(): Promise<OrgInvitation[]> {
    return apiRequest<OrgInvitation[]>("organizations.manage", "/user/invitations");
}

export async function acceptOrgInvitation(
    invitationId: string,
): Promise<{ org_id: string; role: OrgRole }> {
    return apiRequest<{ org_id: string; role: OrgRole }>(
        "organizations.manage", `/user/invitations/${invitationId}/accept`,
        { method: "POST" },
    );
}

export async function declineOrgInvitation(
    invitationId: string,
): Promise<void> {
    await apiRequest("organizations.manage", `/user/invitations/${invitationId}/decline`, {
        method: "POST",
    });
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

export type FolderConflictResolution = "error" | "reuse" | "rename";

export type FolderPathResolution<TFolder> =
    | {
          conflict: true;
          folder_name: string;
          existing_folder_id: string;
          suggested_name: string;
      }
    | {
          conflict: false;
          folder_id: string;
          resolved_name: string;
          folders: TFolder[];
      };

export async function resolveProjectFolderPath(
    projectId: string,
    segments: string[],
    baseFolderId: string | null,
    conflictResolution: FolderConflictResolution = "error",
): Promise<FolderPathResolution<Folder>> {
    return apiRequest<FolderPathResolution<Folder>>(
        "documents.directory", `/projects/${projectId}/folder-paths/resolve`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                segments,
                base_folder_id: baseFolderId,
                conflict_resolution: conflictResolution,
            }),
        },
    );
}

export async function createProjectFolder(
    projectId: string,
    name: string,
    parentFolderId?: string | null,
): Promise<Folder> {
    return apiRequest<Folder>("documents.directory", `/projects/${projectId}/folders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            parent_folder_id: parentFolderId ?? null,
        }),
    });
}

export async function renameProjectFolder(
    projectId: string,
    folderId: string,
    name: string,
): Promise<Folder> {
    return apiRequest<Folder>("documents.directory", `/projects/${projectId}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
    });
}

export async function deleteProjectFolder(
    projectId: string,
    folderId: string,
): Promise<void> {
    await apiRequest("documents.directory", `/projects/${projectId}/folders/${folderId}`, {
        method: "DELETE",
    });
}

export async function moveSubfolderToFolder(
    projectId: string,
    folderId: string,
    parentFolderId: string | null,
): Promise<Folder> {
    return apiRequest<Folder>("documents.directory", `/projects/${projectId}/folders/${folderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent_folder_id: parentFolderId }),
    });
}

export async function moveDocumentToFolder(
    projectId: string,
    documentId: string,
    folderId: string | null,
): Promise<Document> {
    return apiRequest<Document>(
        "documents.directory", `/projects/${projectId}/documents/${documentId}/folder`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_id: folderId }),
        },
    );
}

export async function renameProjectDocument(
    projectId: string,
    documentId: string,
    filename: string,
): Promise<Document> {
    return apiRequest<Document>(
        "documents.directory", `/projects/${projectId}/documents/${documentId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename }),
        },
    );
}

export type LibraryKind = "files" | "templates";

export interface LibraryCollection {
    documents: Document[];
    folders: LibraryFolder[];
    documentsHasMore: boolean;
}

interface LibraryPagination {
    limit?: number;
    offset?: number;
}

interface LibrarySearchParams extends LibraryPagination {
    search?: string;
    fileType?: string;
    sortKey?: "name" | "type" | "size" | "version" | "created" | "updated";
    sortDirection?: "asc" | "desc";
    signal?: AbortSignal;
}

interface LibrarySearchResults {
    documents: Document[];
    documentsHasMore: boolean;
}

/**
 * Which library a call is about. The library is per workspace — a person's
 * own documents and folders in Personal, and their own in each organization
 * they belong to — so a call that lists, or files into, one of them names it:
 * `{ kind, workspace }`, with `workspace` "personal" or an organization id.
 * A bare kind names no workspace, and is not narrowed.
 */
export type LibraryScope =
    | LibraryKind
    | { kind: LibraryKind; workspace?: string };

function libraryKindOf(scope: LibraryScope): LibraryKind {
    return typeof scope === "string" ? scope : scope.kind;
}

function libraryWorkspaceOf(scope: LibraryScope): string | undefined {
    return typeof scope === "string" ? undefined : scope.workspace;
}

/** A library route, with the scope's workspace on the query string. */
function libraryUrl(
    scope: LibraryScope,
    suffix = "",
    params: URLSearchParams = new URLSearchParams(),
): string {
    const workspace = libraryWorkspaceOf(scope);
    if (workspace) params.set("workspace", workspace);
    const qs = params.toString();
    return `/library/${libraryKindOf(scope)}${suffix}${qs ? `?${qs}` : ""}`;
}

function libraryPaginationParams(
    pagination?: LibraryPagination,
): URLSearchParams {
    const params = new URLSearchParams();
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    return params;
}

export async function getLibrary(
    kind: LibraryScope,
    pagination?: LibraryPagination,
): Promise<LibraryCollection> {
    return apiRequest<LibraryCollection>(
        "documents.directory", libraryUrl(kind, "", libraryPaginationParams(pagination)),
    );
}

export async function getLibraryFolderChildren(
    kind: LibraryScope,
    folderId: string,
    pagination?: LibraryPagination,
): Promise<LibraryCollection> {
    const params = new URLSearchParams({ parent_folder_id: folderId });
    if (pagination?.limit != null)
        params.set("limit", String(pagination.limit));
    if (pagination?.offset != null)
        params.set("offset", String(pagination.offset));
    return apiRequest<LibraryCollection>("documents.directory", libraryUrl(kind, "", params));
}

export async function getLibraryFolderPath(
    kind: LibraryScope,
    folderId: string,
): Promise<{ folders: LibraryFolder[] }> {
    return apiRequest<{ folders: LibraryFolder[] }>(
        "documents.directory", libraryUrl(kind, `/folders/${folderId}`),
    );
}

export async function getLibraryLevels(
    kind: LibraryScope,
    levels: { parentId: string | null; limit: number }[],
): Promise<{
    levels: Array<LibraryCollection & { parentId: string | null }>;
}> {
    return apiRequest("documents.directory", libraryUrl(kind, "/levels"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ levels }),
    });
}

export async function searchLibraryDocuments(
    kind: LibraryScope,
    options: LibrarySearchParams,
): Promise<LibrarySearchResults> {
    const params = new URLSearchParams({ view: "search" });
    if (options.limit != null) params.set("limit", String(options.limit));
    if (options.offset != null) params.set("offset", String(options.offset));
    if (options.search) params.set("search", options.search);
    if (options.fileType) params.set("file_type", options.fileType);
    if (options.sortKey) params.set("sort_key", options.sortKey);
    if (options.sortDirection)
        params.set("sort_direction", options.sortDirection);
    return apiRequest<LibrarySearchResults>("documents.directory", libraryUrl(kind, "", params), {
        signal: options.signal,
    });
}

export async function getLibraryFilterOptions(
    kind: LibraryScope,
): Promise<{ fileTypes: string[] }> {
    return apiRequest<{ fileTypes: string[] }>(
        "documents.directory", libraryUrl(kind, "/filter-options"),
    );
}

export async function listLibraryDocumentIds(
    kind: LibraryScope,
    options?: { search?: string; fileType?: string; signal?: AbortSignal },
): Promise<string[]> {
    const params = new URLSearchParams();
    if (options?.search) params.set("search", options.search);
    if (options?.fileType) params.set("file_type", options.fileType);
    return apiRequest<string[]>("documents.directory", libraryUrl(kind, "/ids", params), {
        signal: options?.signal,
    });
}

export async function bulkDeleteLibraryDocuments(
    kind: LibraryScope,
    ids: string[],
): Promise<{ deletedIds: string[] }> {
    return apiRequest<{ deletedIds: string[] }>(
        "documents.directory", libraryUrl(kind, "/documents/bulk-delete"),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids }),
        },
    );
}

export async function uploadLibraryDocument(
    kind: LibraryScope,
    file: File,
    folderId?: string | null,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(
        await uploadLibraryDocuments(kind, [{ file, folderId }], options),
    );
}

export async function uploadLibraryDocuments(
    kind: LibraryScope,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: {
            scope: "library",
            library_kind: libraryKindOf(kind) === "files" ? "file" : "template",
            // Filed under the workspace it is uploaded in; Personal has none.
            ...(workspaceOrgId(libraryWorkspaceOf(kind))
                ? { org_id: workspaceOrgId(libraryWorkspaceOf(kind)) }
                : {}),
        },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export async function createLibraryFolder(
    kind: LibraryScope,
    name: string,
    parentFolderId?: string | null,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>("documents.directory", libraryUrl(kind, "/folders"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name,
            parent_folder_id: parentFolderId ?? null,
        }),
    });
}

export async function resolveLibraryFolderPath(
    kind: LibraryScope,
    segments: string[],
    baseFolderId: string | null,
    conflictResolution: FolderConflictResolution = "error",
): Promise<FolderPathResolution<LibraryFolder>> {
    return apiRequest<FolderPathResolution<LibraryFolder>>(
        "documents.directory", libraryUrl(kind, "/folder-paths/resolve"),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                segments,
                base_folder_id: baseFolderId,
                conflict_resolution: conflictResolution,
            }),
        },
    );
}

export async function renameLibraryFolder(
    kind: LibraryScope,
    folderId: string,
    name: string,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>(
        "documents.directory", libraryUrl(kind, `/folders/${folderId}`),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        },
    );
}

export async function deleteLibraryFolder(
    kind: LibraryScope,
    folderId: string,
): Promise<void> {
    await apiRequest("documents.directory", libraryUrl(kind, `/folders/${folderId}`), {
        method: "DELETE",
    });
}

export async function moveLibraryFolder(
    kind: LibraryScope,
    folderId: string,
    parentFolderId: string | null,
): Promise<LibraryFolder> {
    return apiRequest<LibraryFolder>(
        "documents.directory", libraryUrl(kind, `/folders/${folderId}`),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ parent_folder_id: parentFolderId }),
        },
    );
}

export async function moveLibraryDocument(
    kind: LibraryScope,
    documentId: string,
    folderId: string | null,
): Promise<Document> {
    return apiRequest<Document>(
        "documents.directory", libraryUrl(kind, `/documents/${documentId}/folder`),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_id: folderId }),
        },
    );
}

export async function renameLibraryDocument(
    kind: LibraryScope,
    documentId: string,
    filename: string,
): Promise<Document> {
    return apiRequest<Document>(
        "documents.directory", libraryUrl(kind, `/documents/${documentId}`),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename }),
        },
    );
}

export async function addDocumentToProject(
    projectId: string,
    documentId: string,
): Promise<Document> {
    return apiRequest<Document>(
        "documents.directory", `/projects/${projectId}/documents/${documentId}`,
        { method: "POST" },
    );
}

export interface DocumentVersion {
    id: string;
    version_number: number | null;
    source: string;
    created_at: string;
    filename: string | null;
    file_type?: string | null;
    size_bytes?: number | null;
    page_count?: number | null;
    textless_page_count?: number | null;
    deleted_at?: string | null;
    deleted_by?: string | null;
}

export async function listDocumentVersions(documentId: string): Promise<{
    current_version_id: string | null;
    versions: DocumentVersion[];
}> {
    return apiRequest("documents.directory", `/single-documents/${documentId}/versions`);
}

export async function uploadDocumentVersion(
    documentId: string,
    file: File,
    filename?: string,
    options?: UploadRequestOptions<DocumentVersion>,
): Promise<DocumentVersion> {
    return firstUploadResult(
        await uploadFilesWithSession<DocumentVersion>({
            purpose: "document_version_create",
            destination: { document_id: documentId, filename },
            files: [{ file }],
            onProgress: options?.onProgress,
            signal: options?.signal,
        }),
    );
}

export async function replaceDocumentVersionFile(
    documentId: string,
    versionId: string,
    file: File,
    filename?: string,
    options?: UploadRequestOptions<DocumentVersion> & {
        expectedContentSha256?: string;
        /** Skip eager PDF generation for frequent editor saves. */
        generatePdf?: boolean;
    },
): Promise<DocumentVersion> {
    const uploadedFile = filename
        ? new File([file], filename, {
              type: file.type,
              lastModified: file.lastModified,
          })
        : file;
    return firstUploadResult(
        await uploadFilesWithSession<DocumentVersion>({
            purpose: "document_version_replace",
            destination: {
                document_id: documentId,
                version_id: versionId,
                ...(options?.expectedContentSha256
                    ? { expected_content_sha256: options.expectedContentSha256 }
                    : {}),
                ...(options?.generatePdf !== undefined
                    ? { generate_pdf: options.generatePdf }
                    : {}),
            },
            files: [{ file: uploadedFile }],
            onProgress: options?.onProgress,
            signal: options?.signal,
        }),
    );
}

export async function copyDocumentVersionFromDocument(
    documentId: string,
    sourceDocumentId: string,
    filename?: string,
): Promise<DocumentVersion> {
    return apiRequest<DocumentVersion>(
        "documents.directory", `/single-documents/${documentId}/versions/from-document`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                source_document_id: sourceDocumentId,
                filename,
            }),
        },
    );
}

export async function renameDocumentVersion(
    documentId: string,
    versionId: string,
    filename: string | null,
): Promise<DocumentVersion> {
    return apiRequest<DocumentVersion>(
        "documents.directory", `/single-documents/${documentId}/versions/${versionId}`,
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename }),
        },
    );
}

export async function deleteDocumentVersion(
    documentId: string,
    versionId: string,
): Promise<{
    deleted_version_id: string;
    current_version_id: string | null;
}> {
    return apiRequest("documents.directory", `/single-documents/${documentId}/versions/${versionId}`, {
        method: "DELETE",
    });
}

export async function uploadProjectDocument(
    projectId: string,
    file: File,
    folderId?: string | null,
    options?: UploadRequestOptions<Document>,
): Promise<Document> {
    return firstUploadResult(
        await uploadProjectDocuments(projectId, [{ file, folderId }], options),
    );
}

export async function uploadProjectDocuments(
    projectId: string,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: { scope: "project", project_id: projectId },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

/**
 * Upload documents on their own — attached to a chat, outside any project.
 * `workspace` is the workspace they are uploaded in ("personal" or an
 * organization id): a document uploaded in an organization's workspace
 * belongs to that organization.
 */
export async function uploadStandaloneDocument(
    file: File,
    options?: UploadRequestOptions<Document>,
    workspace?: string,
): Promise<Document> {
    return firstUploadResult(
        await uploadStandaloneDocuments([{ file }], options, workspace),
    );
}

export async function uploadStandaloneDocuments(
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
    workspace?: string,
): Promise<UploadOutcome<Document>[]> {
    const orgId = workspaceOrgId(workspace);
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: {
            scope: "standalone",
            ...(orgId ? { org_id: orgId } : {}),
        },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export async function getDocumentStatuses(documentIds: string[], signal?: AbortSignal): Promise<Document[]> {
    try {
        return await apiRequest<Document[]>("documents.directory", "/single-documents/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ document_ids: documentIds }),
            signal,
        });
    } catch (error) {
        // Self-hosted frontends and backends may be upgraded independently.
        // Only an unsupported endpoint selects the legacy reads: auth/server
        // failures must retain their normal handling and retry behavior.
        if (!(error instanceof MikeApiError) || ![404, 405].includes(error.status)) throw error;
        signal?.throwIfAborted();
        const results = await settleWithConcurrency([...new Set(documentIds)], 2, async id => {
            signal?.throwIfAborted();
            return apiRequest<Document>("documents.directory", `/single-documents/${encodeURIComponent(id)}`, { signal });
        });
        signal?.throwIfAborted();
        return results.flatMap(result => {
            if (result.status === "fulfilled") return [result.value];
            // The batch endpoint also omits deleted or no-longer-readable
            // documents. Other failures must not look like an empty result.
            if (result.reason instanceof MikeApiError && result.reason.status === 404) return [];
            throw result.reason;
        });
    }
}

export async function getDocument(documentId: string): Promise<Document> {
    return apiRequest<Document>("documents.directory", `/single-documents/${documentId}`);
}

export async function deleteDocument(documentId: string): Promise<void> {
    await apiRequest("documents.directory", `/single-documents/${documentId}`, { method: "DELETE" });
}

interface DocumentEditResolution {
    ok: boolean;
    already_resolved?: boolean;
    status?: "accepted" | "rejected";
    version_id: string | null;
    download_url: string | null;
    remaining_pending?: number;
}

export async function resolveDocumentEdit(
    documentId: string,
    editId: string,
    verb: "accept" | "reject",
): Promise<DocumentEditResolution> {
    return apiRequest<DocumentEditResolution>(
        "documents.directory", `/single-documents/${encodeURIComponent(documentId)}/edits/${encodeURIComponent(editId)}/${verb}`,
        { method: "POST" },
    );
}

export async function getDocumentUrl(
    documentId: string,
    versionId?: string | null,
): Promise<{ url: string; filename: string; version_id: string | null }> {
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
    return apiRequest("documents.directory", `/single-documents/${documentId}/url${qs}`);
}

function documentFilePath(
    documentId: string,
    versionId?: string | null,
): string {
    const qs = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
    return `/single-documents/${encodeURIComponent(documentId)}/file${qs}`;
}

export function getDocumentFileUrl(
    documentId: string,
    versionId?: string | null,
): string {
    return `${API_BASE}${documentFilePath(documentId, versionId)}`;
}

export async function getDocumentFile(
    documentId: string,
    versionId?: string | null,
): Promise<{ blob: Blob; filename: string | null }> {
    return apiBlobRequest("documents.directory", documentFilePath(documentId, versionId));
}

export async function downloadDocumentsZip(
    documentIds: string[],
    folderIds: string[] = [],
): Promise<Blob> {
    const response = await apiFetch(
        `${API_BASE}/single-documents/download-zip`,
        {
            method: "POST",
            cache: "no-store",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                document_ids: documentIds,
                folder_ids: folderIds,
            }),
        }, "documents.directory",
    );
    if (!response.ok) {
        throw await toApiError(response, "/single-documents/download-zip", "POST", "documents.directory");
    }
    return response.blob();
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

export async function createChat(payload?: {
    project_id?: string;
    /**
     * The organization whose workspace a standalone chat is started in.
     * Omitted in Personal; not consulted when the chat is in a project.
     */
    org_id?: string;
}): Promise<{ id: string }> {
    return apiRequest<{ id: string }>("chat.turn", "/chat/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload ?? {}),
    });
}

export async function listChats(options?: {
    limit?: number;
    offset?: number;
    beforeUpdatedAt?: string;
    beforeId?: string;
    workspace?: string;
}): Promise<Chat[]> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    if (options?.beforeUpdatedAt)
        params.set("before_updated_at", options.beforeUpdatedAt);
    if (options?.beforeId) params.set("before_id", options.beforeId);
    if (options?.workspace) params.set("workspace", options.workspace);
    const query = params.toString();
    return apiRequest<Chat[]>("chat.turn", `/chat${query ? `?${query}` : ""}`);
}

export async function listProjectChats(projectId: string): Promise<Chat[]> {
    return apiRequest<Chat[]>("projects.manage", `/projects/${projectId}/chats`);
}

export async function getChat(chatId: string): Promise<ChatDetailOut> {
    const raw = await apiRequest<ServerChatDetailOut>("chat.turn", `/chat/${chatId}`);
    const messages: Message[] = raw.messages.map((m) => {
        if (m.role === "user") {
            return {
                id: m.id,
                role: "user",
                content: typeof m.content === "string" ? m.content : "",
                files: m.files ?? undefined,
                skill: m.skill ?? undefined,
                playbook: m.playbook ?? undefined,
                ...(m.origin ? { origin: m.origin } : {}),
            };
        }
        const events = Array.isArray(m.content)
            ? (m.content as AssistantEvent[])
            : undefined;
        return {
            id: m.id,
            role: "assistant",
            content:
                events
                    ?.filter((e) => e.type === "content")
                    .map((e) => (e as { type: "content"; text: string }).text)
                    .join("") ?? "",
            citations: m.citations ?? undefined,
            events,
        };
    });
    return {
        // Fold the caller's served standing into the row so consumers gate
        // with roleFrom(chat) exactly as list surfaces do. Dropping these
        // fields is how the global chat page ended up handing a project
        // viewer a fully writable composer whose sends 403.
        chat: {
            ...raw.chat,
            is_owner: raw.is_owner,
            access_role: raw.access_role,
        },
        messages,
        active_turn: raw.active_turn ?? null,
        open_run_status: raw.open_run_status ?? null,
        remote_answers_held: raw.remote_answers_held === true,
    };
}

/**
 * Attach to a turn the server is generating (or has just finished) for this
 * chat. Frames with a sequence number >= `from` are replayed, then the live
 * ones follow until the turn ends. `from` is the id of the last frame the
 * caller saw plus one; 1 means everything.
 */
export async function streamChatTurn(payload: {
    chatId: string;
    turnId: string;
    from?: number;
    signal?: AbortSignal;
}): Promise<Response> {
    const { chatId, turnId, from = 1, signal } = payload;
    return apiFetch(
        `${API_BASE}/chat/${chatId}/turn/${turnId}/stream?from=${from}`,
        { headers: { Accept: "text/event-stream" }, signal }, "chat.turn",
    );
}

/**
 * The one way to cut a generation short. Closing the stream only detaches
 * this client; the server keeps generating for everyone else.
 */
export async function stopChatTurn(
    chatId: string,
    turnId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest<{ stopped: boolean; finished: boolean }>(
        "chat.turn", `/chat/${chatId}/turn/${turnId}/stop`,
        { method: "POST" },
    );
}

export async function renameChat(chatId: string, title: string): Promise<void> {
    await apiRequest("chat.turn", `/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    });
}

export async function updateChatModel(
    chatId: string,
    model: string,
): Promise<{ id: string; title: string | null; model: string }> {
    return apiRequest("chat.turn", `/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        keepalive: true,
    });
}

export async function updateChatReasoningLevel(
    chatId: string,
    reasoningLevel: NonNullable<Message["reasoning"]>,
): Promise<{
    id: string;
    title: string | null;
    model: string;
    reasoning_level: NonNullable<Message["reasoning"]>;
}> {
    return apiRequest("chat.turn", `/chat/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasoningLevel }),
        keepalive: true,
    });
}

export async function getChatPeople(chatId: string): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>("chat.turn", `/chat/${chatId}/people`);
}

export async function getChatAccess(chatId: string): Promise<ContentAccess> {
    return apiRequest<ContentAccess>("chat.turn", `/chat/${chatId}/access`);
}

export async function grantChatAccess(
    chatId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ContentAccessGrant> {
    return apiRequest<ContentAccessGrant>("chat.turn", `/chat/${chatId}/access`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
    });
}

export async function revokeChatAccess(
    chatId: string,
    email: string,
): Promise<void> {
    await apiRequest("chat.turn", `/chat/${chatId}/access/${encodeURIComponent(email)}`, {
        method: "DELETE",
    });
}

export async function updateLastSelectedChatSettings(payload: {
    lastSelectedChatModel?: string;
    lastSelectedReasoningLevel?: NonNullable<Message["reasoning"]>;
}): Promise<UserProfile> {
    return apiRequest<UserProfile>("chat.turn", "/user/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
    });
}

export async function leaveChat(chatId: string): Promise<void> {
    await apiRequest("chat.turn", `/chat/${chatId}/leave`, { method: "POST" });
}

export async function deleteChat(chatId: string): Promise<void> {
    await apiRequest("chat.turn", `/chat/${chatId}`, { method: "DELETE" });
}

const panelDocumentRequests = new Map<string, Promise<PanelDocument>>();

/**
 * A source document for the side panel, such as a cited case. `workspace`
 * ("personal" or an organization id) is the workspace of the chat or project
 * the citation came from: a case is read with that workspace's CourtListener
 * connection. Omitted, the server reads it as Personal.
 */
export async function getPanelDocument(
    documentId: string,
    workspace?: string,
): Promise<PanelDocument> {
    // The same document in two workspaces is two requests: each may use a
    // different token, and one may be refused where the other is not.
    const key = JSON.stringify([workspace ?? null, documentId]);
    let request = panelDocumentRequests.get(key);
    if (!request) {
        request = apiRequest<unknown>(
            "documents.directory", connectorPath(
                `/documents/${encodeURIComponent(documentId)}`,
                workspace,
            ),
        )
            .then((value) => {
                if (!isPanelDocument(value)) {
                    throw new Error("Invalid source document response");
                }
                return value;
            })
            .finally(() => panelDocumentRequests.delete(key));
        panelDocumentRequests.set(key, request);
    }
    return request;
}

/**
 * The browser's IANA time zone (e.g. "Europe/London"), sent with chat requests
 * so the assistant knows the user's local date and time.
 */
function browserTimeZone(): string | undefined {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
        return undefined;
    }
}

export async function streamChat(payload: {
    messages: {
        role: string;
        content: string;
        files?: MessageFile[];
        skill?: { id: string; title: string };
    }[];
    chat_id?: string;
    project_id?: string;
    /**
     * The organization whose workspace the chat is in. It decides where a
     * NEW chat is filed; an existing chat keeps the organization it has.
     */
    org_id?: string;
    model?: string;
    reasoning?: Message["reasoning"];
    ask_inputs_response?: AskInputsResponsePayload;
    signal?: AbortSignal;
}): Promise<Response> {
    const { signal, ...body } = payload;
    return apiFetch(`${API_BASE}/chat`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        },
        body: JSON.stringify({ ...body, time_zone: browserTimeZone() }),
        signal,
    }, "chat.turn");
}

type StreamChatMessage = {
    role: string;
    content: string;
    files?: MessageFile[];
    skill?: { id: string; title: string };
};

export async function streamProjectChat(payload: {
    projectId: string;
    messages: StreamChatMessage[];
    chat_id?: string;
    model?: string;
    reasoning?: Message["reasoning"];
    displayed_doc?: { filename: string; document_id: string };
    attached_documents?: { filename: string; document_id: string }[];
    ask_inputs_response?: AskInputsResponsePayload;
    signal?: AbortSignal;
}): Promise<Response> {
    const { projectId, signal, ...body } = payload;
    return apiFetch(`${API_BASE}/projects/${projectId}/chat`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        },
        body: JSON.stringify({ ...body, time_zone: browserTimeZone() }),
        signal,
    }, "project_chat.turn");
}

// ---------------------------------------------------------------------------
// Tabular Review
// ---------------------------------------------------------------------------

export async function listTabularReviews(
    projectId?: string,
    pagination?: {
        limit?: number;
        offset?: number;
        search?: string;
        sortKey?: string;
        sortDirection?: "asc" | "desc";
        scope?: "all" | "in-project" | "standalone";
        workspace?: string;
        includeStatus?: boolean;
        ownerUserId?: string;
        signal?: AbortSignal;
    },
): Promise<TabularReview[]> {
    const params = new URLSearchParams();
    if (projectId) params.set("project_id", projectId);
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);
    if (pagination?.workspace) params.set("workspace", pagination.workspace);
    if (pagination?.includeStatus) params.set("include", "status");
    if (pagination?.ownerUserId)
        params.set("owner_user_id", pagination.ownerUserId);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<TabularReview[]>("tabular.run", `/tabular-review${qs}`, {
        signal: pagination?.signal,
    });
}

export async function getTabularReviewHistoryStatuses(
    ids: string[],
    signal?: AbortSignal,
): Promise<TabularReviewHistoryStatus[]> {
    const params = new URLSearchParams({ ids: ids.join(",") });
    return apiRequest("tabular.run", `/tabular-review/history-status?${params}`, { signal });
}

export async function listTabularReviewIds(
    projectId?: string,
    options?: {
        search?: string;
        scope?: "all" | "in-project" | "standalone";
        workspace?: string;
        ownerUserId?: string;
        signal?: AbortSignal;
    },
): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (projectId) params.set("project_id", projectId);
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.workspace) params.set("workspace", options.workspace);
    if (options?.ownerUserId) params.set("owner_user_id", options.ownerUserId);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>(
        "tabular.run", `/tabular-review/ids${qs}`,
        { signal: options?.signal },
    );
}

/** Everyone who created a review in a project, for its Creator filter. */
export async function listProjectReviewCreators(
    projectId: string,
    signal?: AbortSignal,
): Promise<AuditActor[]> {
    const params = new URLSearchParams({ project_id: projectId });
    return apiRequest("projects.manage", `/tabular-review/creators?${params}`, { signal });
}

export async function createTabularReview(payload: {
    title?: string;
    document_ids: string[];
    columns_config: { index: number; name: string; prompt: string }[];
    skill_id?: string;
    project_id?: string;
    /**
     * The organization whose workspace a standalone review is started in.
     * Omitted in Personal; not consulted when the review is in a project.
     */
    org_id?: string;
    document_grouping?: "document" | "folder";
    model: string;
}): Promise<TabularReview> {
    const review = await apiRequest<TabularReview>("tabular.run", "/tabular-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    notifyTabularReviewsChanged();
    return review;
}

export async function getTabularReview(
    reviewId: string,
    previous?: TabularReviewDetailOut,
): Promise<TabularReviewDetailOut> {
    const base = previous?.review.id === reviewId && previous.cell_revision ? previous : undefined;
    const query = base ? `?cell_revision=${encodeURIComponent(base.cell_revision!)}` : "";
    const { removed_cell_ids, ...detail } = await apiRequest<TabularReviewDetailOut & { removed_cell_ids?: string[] }>(
        "tabular.run", `/tabular-review/${reviewId}${query}`);
    if (!base || !removed_cell_ids) return detail;
    const cells = new Map(base.cells.map(cell => [cell.id, cell]));
    for (const id of removed_cell_ids) cells.delete(id);
    for (const cell of detail.cells) cells.set(cell.id, cell);
    return { ...detail, cells: [...cells.values()] };
}

export async function updateTabularReview(
    reviewId: string,
    payload: {
        title?: string;
        columns_config?: { index: number; name: string; prompt: string }[];
        document_ids?: string[];
        project_id?: string | null;
        document_grouping?: "document" | "folder";
        model?: string;
    },
): Promise<TabularReview> {
    const review = await apiRequest<TabularReview>("tabular.run", `/tabular-review/${reviewId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    notifyTabularReviewsChanged();
    return review;
}

export async function getTabularReviewPeople(
    reviewId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>("tabular.run", `/tabular-review/${reviewId}/people`);
}

export async function getTabularReviewAccess(
    reviewId: string,
): Promise<ContentAccess> {
    return apiRequest<ContentAccess>("tabular.run", `/tabular-review/${reviewId}/access`);
}

export async function grantTabularReviewAccess(
    reviewId: string,
    email: string,
    role: AccessAssignmentRole,
): Promise<ContentAccessGrant> {
    return apiRequest<ContentAccessGrant>(
        "tabular.run", `/tabular-review/${reviewId}/access`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, role }),
        },
    );
}

export async function revokeTabularReviewAccess(
    reviewId: string,
    email: string,
): Promise<void> {
    await apiRequest(
        "tabular.run", `/tabular-review/${reviewId}/access/${encodeURIComponent(email)}`,
        { method: "DELETE" },
    );
}

export async function generateTabularColumnPrompt(
    title: string,
    options?: {
        format?: string;
        documentName?: string;
        tags?: string[];
        /** "personal" or an organization's id: whose tabular model drafts it. */
        workspace?: string;
    },
): Promise<{ prompt: string; source: "preset" | "llm" | "fallback" }> {
    return apiRequest<{
        prompt: string;
        source: "preset" | "llm" | "fallback";
    }>("tabular.run", "/tabular-review/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            title,
            format: options?.format,
            documentName: options?.documentName,
            tags: options?.tags,
            workspace: options?.workspace,
        }),
    });
}

export async function uploadReviewDocument(
    reviewId: string,
    file: File,
    options?: {
        projectId?: string;
        /**
         * The review's workspace, for a review outside any project: the file
         * is filed there, because a review takes documents from its own
         * workspace only.
         */
        workspace?: string;
        documentIds?: string[];
        columnsConfig?: { index: number; name: string; prompt: string }[];
    },
): Promise<Document> {
    const uploaded = options?.projectId
        ? await uploadProjectDocument(options.projectId, file)
        : await uploadStandaloneDocument(file, undefined, options?.workspace);

    await updateTabularReview(reviewId, {
        columns_config: options?.columnsConfig,
        document_ids: [...(options?.documentIds ?? []), uploaded.id],
    });

    return uploaded;
}

export async function deleteTabularReview(reviewId: string): Promise<void> {
    await apiRequest("tabular.run", `/tabular-review/${reviewId}`, { method: "DELETE" });
    notifyTabularReviewsChanged();
}

export async function streamTabularGeneration(
    reviewId: string,
    expectedUpdatedAt: string,
    signal?: AbortSignal,
): Promise<Response> {
    return apiFetch(`${API_BASE}/tabular-review/${reviewId}/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_updated_at: expectedUpdatedAt }),
        signal,
    }, "tabular.run");
}

/**
 * Reconnect to a generation that is already running (GET, not POST): a pure
 * observer that takes no generation lease and enqueues nothing, so resuming a
 * run can never 409 or restart it. Used when a stream drops mid-run and when
 * the view mounts on a review that is already `is_running`.
 *
 * `from` is the sequence number to replay from — the last `id:` seen plus one
 * — so a reconnect picks up where it left off instead of replaying the whole
 * run. A server with no in-process run ignores it and tails the database.
 */
export async function streamTabularGenerationResume(
    reviewId: string,
    signal?: AbortSignal,
    from?: number,
): Promise<Response> {
    const query = from ? `?from=${from}` : "";
    return apiFetch(
        `${API_BASE}/tabular-review/${reviewId}/generate/stream${query}`,
        { signal: signal ?? undefined }, "tabular.run",
    );
}

/**
 * Stop a generation the server is running. Closing the SSE socket no longer
 * cancels anything, so this is the Stop control's only lever. A deployment
 * whose extraction runs on the queue — or a run owned by another replica —
 * has nothing in-process to stop and answers 404 `generation_not_found`.
 */
export async function stopTabularGeneration(
    reviewId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest("tabular.run", `/tabular-review/${reviewId}/generate/stop`, {
        method: "POST",
    });
}

export async function streamTabularChat(
    reviewId: string,
    messages: { role: string; content: string }[],
    chat_id?: string | null,
    signal?: AbortSignal,
    context?: { reviewTitle?: string | null; projectName?: string | null },
    model?: Message["model"],
    reasoning?: Message["reasoning"],
): Promise<Response> {
    return apiFetch(`${API_BASE}/tabular-review/${reviewId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            messages,
            chat_id: chat_id ?? undefined,
            review_title: context?.reviewTitle ?? undefined,
            project_name: context?.projectName ?? undefined,
            model,
            reasoning,
            time_zone: browserTimeZone(),
        }),
        signal: signal ?? undefined,
    }, "tabular.chat");
}

/**
 * Attach to a review-chat turn the server is generating (or has just
 * finished). Frames with a sequence number >= `from` are replayed, then the
 * live ones follow until the turn ends; `from` is the last frame the caller
 * saw plus one, and 1 means everything.
 */
export async function streamTabularChatTurn(payload: {
    reviewId: string;
    chatId: string;
    turnId: string;
    from?: number;
    signal?: AbortSignal;
}): Promise<Response> {
    const { reviewId, chatId, turnId, from = 1, signal } = payload;
    return apiFetch(
        `${API_BASE}/tabular-review/${reviewId}/chats/${chatId}/turn/${turnId}/stream?from=${from}`,
        { headers: { Accept: "text/event-stream" }, signal }, "tabular.chat",
    );
}

/**
 * The one way to cut a review-chat answer short. Closing the stream only
 * detaches this client; the server keeps generating for everyone else.
 */
export async function stopTabularChatTurn(
    reviewId: string,
    chatId: string,
    turnId: string,
): Promise<{ stopped: boolean; finished: boolean }> {
    return apiRequest<{ stopped: boolean; finished: boolean }>(
        "tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}/turn/${turnId}/stop`,
        { method: "POST" },
    );
}

export interface TRCitationAnnotation {
    type: "tabular_citation";
    ref: number;
    col_index: number;
    row_index: number;
    col_name: string;
    doc_name: string;
    quote: string;
}

interface RawTRMessage {
    id: string;
    chat_id: string;
    role: "user" | "assistant";
    content: string | AssistantEvent[] | null;
    annotations?: TRCitationAnnotation[] | null;
    created_at: string;
}

interface TRDisplayMessage {
    role: "user" | "assistant";
    content: string;
    events?: AssistantEvent[];
    annotations?: TRCitationAnnotation[];
}

export interface TRChat {
    id: string;
    title: string | null;
    model: string | null;
    reasoning_level: NonNullable<Message["reasoning"]> | null;
    created_at: string;
    updated_at: string;
    /**
     * Set while the server is still generating an answer into this thread. A
     * panel that has just loaded (a refresh, a second tab, a thread opened
     * from the list while its answer runs elsewhere) attaches to it instead
     * of showing a transcript whose last answer is simply missing.
     */
    active_turn?: ActiveAssistantTurn | null;
}

const TABULAR_CHAT_SELECTION_PREFIX = "tabular-review-chat:";

export function tabularChatSelectionKey(
    reviewId: string,
    chatId: string,
): string {
    return `${TABULAR_CHAT_SELECTION_PREFIX}${reviewId}:${chatId}`;
}

export function parseTabularChatSelectionKey(
    selectionKey: string,
): { reviewId: string; chatId: string } | null {
    if (!selectionKey.startsWith(TABULAR_CHAT_SELECTION_PREFIX)) return null;
    const value = selectionKey.slice(TABULAR_CHAT_SELECTION_PREFIX.length);
    const separatorIndex = value.indexOf(":");
    if (separatorIndex <= 0 || separatorIndex === value.length - 1) return null;
    return {
        reviewId: value.slice(0, separatorIndex),
        chatId: value.slice(separatorIndex + 1),
    };
}

export function mapTRMessages(raw: RawTRMessage[]): TRDisplayMessage[] {
    return raw.map((m) => {
        if (m.role === "user") {
            return {
                role: "user" as const,
                content: typeof m.content === "string" ? m.content : "",
            };
        }
        const events = Array.isArray(m.content)
            ? (m.content as AssistantEvent[])
            : undefined;
        const content =
            events
                ?.filter((e) => e.type === "content")
                .map((e) => (e as { type: "content"; text: string }).text)
                .join("") ?? "";
        return {
            role: "assistant" as const,
            content,
            events,
            annotations: m.annotations ?? undefined,
        };
    });
}

export async function getTabularChats(reviewId: string): Promise<TRChat[]> {
    return apiRequest<TRChat[]>("tabular.chat", `/tabular-review/${reviewId}/chats`);
}

export async function getTabularChatMessages(
    reviewId: string,
    chatId: string,
): Promise<RawTRMessage[]> {
    return apiRequest<RawTRMessage[]>(
        "tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}/messages`,
    );
}

export async function deleteTabularChat(
    reviewId: string,
    chatId: string,
): Promise<void> {
    await apiRequest("tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "DELETE",
    });
}

export async function renameTabularChat(
    reviewId: string,
    chatId: string,
    title: string,
): Promise<void> {
    await apiRequest("tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
    });
}

export async function updateTabularChatModel(
    reviewId: string,
    chatId: string,
    model: string,
): Promise<TRChat> {
    return apiRequest("tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        keepalive: true,
    });
}

export async function updateTabularChatReasoningLevel(
    reviewId: string,
    chatId: string,
    reasoningLevel: NonNullable<Message["reasoning"]>,
): Promise<TRChat> {
    return apiRequest("tabular.chat", `/tabular-review/${reviewId}/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reasoningLevel }),
        keepalive: true,
    });
}

export async function regenerateTabularCell(
    reviewId: string,
    rowId: string,
    columnIndex: number,
): Promise<
    | {
          summary: string;
          flag: "green" | "grey" | "yellow" | "red";
          reasoning: string;
      }
    // HTTP 202 — regeneration continues in the background
    | { status: "generating" }
> {
    const result = await apiRequest<Awaited<ReturnType<typeof regenerateTabularCell>>>("tabular.run", `/tabular-review/${reviewId}/regenerate-cell`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            row_id: rowId,
            column_index: columnIndex,
        }),
    });
    notifyTabularReviewsChanged();
    return result;
}

export async function clearTabularCells(
    reviewId: string,
    rowIds: string[],
): Promise<void> {
    await apiRequest("tabular.run", `/tabular-review/${reviewId}/clear-cells`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row_ids: rowIds }),
    });
    notifyTabularReviewsChanged();
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

type SkillType = Skill["metadata"]["type"];

export async function listSkills(type?: SkillType, workspace?: string): Promise<Skill[]> {
    const params = new URLSearchParams();
    if (type) params.set("type", type);
    if (workspace) params.set("workspace", workspace);
    const query = params.toString();
    return apiRequest<Skill[]>("skills.run", `/skills${query ? `?${query}` : ""}`);
}

// The table uses reduced, paginated records. Pickers use listSkills(), whose
// workspace-only filter keeps instructions and tabular columns in the response.
export async function listSkillsPage(pagination?: {
    limit?: number;
    offset?: number;
    search?: string;
    sortKey?: string;
    sortDirection?: "asc" | "desc";
    scope?:
        | "all"
        | "owned"
        | "shared"
        | "private"
        | "collaborative"
        | "public"
        | "nonpublic";
    type?: SkillType;
    practice?: string;
    language?: string;
    jurisdiction?: string;
    workspace?: string;
    signal?: AbortSignal;
}): Promise<Skill[]> {
    const params = new URLSearchParams();
    if (pagination?.type) params.set("type", pagination.type);
    if (pagination?.limit) params.set("limit", String(pagination.limit));
    if (pagination?.offset) params.set("offset", String(pagination.offset));
    if (pagination?.search) params.set("search", pagination.search);
    if (pagination?.sortKey) params.set("sort_key", pagination.sortKey);
    if (pagination?.sortDirection)
        params.set("sort_direction", pagination.sortDirection);
    if (pagination?.scope && pagination.scope !== "all")
        params.set("scope", pagination.scope);
    if (pagination?.practice) params.set("practice", pagination.practice);
    if (pagination?.language) params.set("language", pagination.language);
    if (pagination?.jurisdiction)
        params.set("jurisdiction", pagination.jurisdiction);
    if (pagination?.workspace) params.set("workspace", pagination.workspace);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<Skill[]>("skills.run", `/skills${qs}`, {
        signal: pagination?.signal,
    });
}

export async function listSkillIds(options?: {
    search?: string;
    scope?:
        | "all"
        | "owned"
        | "shared"
        | "private"
        | "collaborative"
        | "public"
        | "nonpublic";
    type?: SkillType;
    practice?: string;
    language?: string;
    jurisdiction?: string;
    workspace?: string;
    signal?: AbortSignal;
}): Promise<{ id: string; user_id: string }[]> {
    const params = new URLSearchParams();
    if (options?.type) params.set("type", options.type);
    if (options?.search) params.set("search", options.search);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.practice) params.set("practice", options.practice);
    if (options?.language) params.set("language", options.language);
    if (options?.jurisdiction) params.set("jurisdiction", options.jurisdiction);
    if (options?.workspace) params.set("workspace", options.workspace);

    const qs = params.toString() ? `?${params.toString()}` : "";
    return apiRequest<{ id: string; user_id: string }[]>(
        "skills.run", `/skills/ids${qs}`,
        {
            signal: options?.signal,
        },
    );
}

// Always-unpaginated: the static, code-generated system-skill list (37
// entries, zero user-data growth). Fetched once by usePaginatedSkills and
// kept fully in memory rather than folded into the paginated RPC above.
export async function listSystemSkills(
    type?: SkillType,
): Promise<Skill[]> {
    const qs = type ? `?type=${type}` : "";
    return apiRequest<Skill[]>("skills.run", `/skills/system${qs}`);
}

export interface SkillFilterOptions {
    practices: string[];
    languages: string[];
    jurisdictions: string[];
}

export async function getSkillFilterOptions(options?: {
    type?: SkillType;
    scope?: "all" | "owned" | "shared";
    workspace?: string;
    signal?: AbortSignal;
}): Promise<SkillFilterOptions> {
    const params = new URLSearchParams();
    if (options?.type) params.set("type", options.type);
    if (options?.scope && options.scope !== "all")
        params.set("scope", options.scope);
    if (options?.workspace) params.set("workspace", options.workspace);
    const query = params.toString();
    return apiRequest<SkillFilterOptions>(
        "skills.run", `/skills/filter-options${query ? `?${query}` : ""}`,
        {
            signal: options?.signal,
        },
    );
}

export async function getSkill(skillId: string): Promise<Skill> {
    return apiRequest<Skill>("skills.run", `/skills/${skillId}`);
}

export async function createSkill(payload: {
    metadata: {
        title: string;
        type: "assistant" | "tabular";
        language?: string | null;
        practice?: string | null;
        jurisdictions?: string[] | null;
    };
    skill_md?: string;
    columns_config?: { index: number; name: string; prompt: string }[];
    org_id?: string;
    visibility?: ContentVisibility;
}): Promise<Skill> {
    return apiRequest<Skill>("skills.run", "/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function updateSkill(
    skillId: string,
    payload: {
        metadata?: {
            title?: string;
            language?: string | null;
            practice?: string | null;
            jurisdictions?: string[] | null;
        };
        skill_md?: string;
        columns_config?: { index: number; name: string; prompt: string }[];
        visibility?: ContentVisibility;
    },
): Promise<Skill> {
    return apiRequest<Skill>("skills.run", `/skills/${skillId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function deleteSkill(skillId: string): Promise<void> {
    await apiRequest("skills.run", `/skills/${skillId}`, { method: "DELETE" });
}

export async function openSourceSkill(
    skillId: string,
    payload: {
        contributor_mode: OpenSourceSkillContributorMode;
        contributor?: SkillContributor | null;
    },
): Promise<OpenSourceSkillResponse> {
    return apiRequest<OpenSourceSkillResponse>(
        "skills.run", `/skills/${skillId}/open-source`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
        },
    );
}

export async function shareSkill(
    skillId: string,
    payload: { emails: string[]; role: AccessAssignmentRole },
): Promise<void> {
    await apiRequest<void>("skills.run", `/skills/${skillId}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function listSkillShares(skillId: string): Promise<
    {
        id: string;
        user_id?: string;
        shared_with_email: string;
        display_name?: string | null;
        role: AccessAssignmentRole;
        created_at?: string;
    }[]
> {
    return apiRequest("skills.run", `/skills/${skillId}/shares`);
}

export async function getSkillPeople(
    skillId: string,
): Promise<ProjectPeople> {
    return apiRequest<ProjectPeople>("skills.run", `/skills/${skillId}/people`);
}

export async function deleteSkillShare(
    skillId: string,
    shareId: string,
): Promise<void> {
    await apiRequest("skills.run", `/skills/${skillId}/shares/${shareId}`, {
        method: "DELETE",
    });
}

export async function listQuickActions(
    surface: QuickAction["surface"] = "app",
    workspace?: string,
): Promise<QuickAction[]> {
    const params = new URLSearchParams({ surface });
    if (workspace) params.set("workspace", workspace);
    return apiRequest<QuickAction[]>("quick_actions.run", `/quick-actions?${params}`);
}

export async function createQuickAction(payload: {
    skill_id: string;
    name: string;
    prompt: string;
    document_upload: boolean;
    surface: QuickAction["surface"];
    enabled?: boolean;
    sort_order?: number;
}): Promise<QuickAction> {
    return apiRequest<QuickAction>("quick_actions.run", "/quick-actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function updateQuickAction(
    quickActionId: string,
    payload: Partial<
        Pick<
            QuickAction,
            | "skill_id"
            | "name"
            | "prompt"
            | "document_upload"
            | "surface"
            | "enabled"
            | "sort_order"
        >
    >,
): Promise<QuickAction> {
    return apiRequest<QuickAction>("quick_actions.run", `/quick-actions/${quickActionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function listSkillAddons(): Promise<SkillAddon[]> {
    return apiRequest<SkillAddon[]>("skills.import_addon", "/skill-addons");
}

export async function getSkillAddon(
    addonId: string,
): Promise<SkillAddon> {
    return apiRequest<SkillAddon>("skills.import_addon", `/skill-addons/${addonId}`);
}

export async function importSkillAddon(addonId: string): Promise<Skill> {
    return apiRequest<Skill>("skills.import_addon", `/skill-addons/${addonId}/import`, {
        method: "POST",
    });
}

export async function listSkillAssets(
    skillId: string,
): Promise<Document[]> {
    return apiRequest<Document[]>("skills.run", `/skills/${skillId}/assets`);
}

export async function copyDocumentsToSkillAssets(
    skillId: string,
    documentIds: string[],
): Promise<Document[]> {
    return apiRequest<Document[]>(
        "skills.run", `/skills/${skillId}/assets/from-documents`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ document_ids: documentIds }),
        },
    );
}

export async function uploadSkillAssets(
    skillId: string,
    files: UploadSessionInput[],
    options?: UploadRequestOptions<Document>,
): Promise<UploadOutcome<Document>[]> {
    return uploadFilesWithSession<Document>({
        purpose: "document_create",
        destination: { scope: "skill", skill_id: skillId },
        files,
        onProgress: options?.onProgress,
        signal: options?.signal,
    });
}

export function skillAddonAssetDisplayUrl(
    addonId: string,
    assetId: string,
): string {
    return `${API_BASE}/skill-addons/${encodeURIComponent(addonId)}/assets/${encodeURIComponent(assetId)}/display`;
}

export async function deleteSkillAsset(
    skillId: string,
    assetId: string,
): Promise<void> {
    await apiRequest("skills.run", `/skills/${skillId}/assets/${assetId}`, {
        method: "DELETE",
    });
}

export async function getGoogleWorkspaceStatus(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    workspace?: string,
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        "google.workspace", connectorPath(`/user/integrations/${provider}`, workspace),
    );
}
export async function startGoogleWorkspaceOAuth(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    workspace?: string,
) {
    return apiRequest<{ authorizationUrl: string }>(
        "google.workspace", connectorPath(`/user/integrations/${provider}/oauth/start`, workspace),
        { method: "POST" },
    );
}
export async function cancelGoogleWorkspaceOAuth(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    state: string,
    workspace?: string,
) {
    return apiRequest<void>(
        "google.workspace", connectorPath(`/user/integrations/${provider}/oauth/cancel`, workspace),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state }),
        },
    );
}
export async function disconnectGoogleWorkspace(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    workspace?: string,
) {
    return apiRequest<void>(
        "google.workspace", connectorPath(`/user/integrations/${provider}`, workspace),
        { method: "DELETE" },
    );
}
export async function updateGoogleWorkspaceSettings(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    settings: { enabled?: boolean; requireWriteApproval?: boolean; readOnly?: boolean },
    workspace?: string,
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        "google.workspace", connectorPath(`/user/integrations/${provider}`, workspace),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(settings),
        },
    );
}
export async function setGoogleWorkspaceToolEnabled(
    provider: import("@mike/contracts").GoogleWorkspaceProvider,
    toolName: string,
    enabled: boolean,
    workspace?: string,
) {
    return apiRequest<import("@mike/contracts").GoogleWorkspaceStatus>(
        "google.workspace", connectorPath(
            `/user/integrations/${provider}/tools/${encodeURIComponent(toolName)}`,
            workspace,
        ),
        {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ enabled }),
        },
    );
}

// ---------------------------------------------------------------------------
// Playbooks
// ---------------------------------------------------------------------------

export type PlaybookClauseUsage =
    | "illustrative"
    | "preferred"
    | "verbatim"
    | "accepted"
    | "unacceptable";
export interface PlaybookClause {
    text: string;
    usage: PlaybookClauseUsage;
    sourceRefs: string[];
}
export interface PlaybookPosition {
    name: string;
    criteria: string;
    sampleClauses: PlaybookClause[];
}
export interface PlaybookRule {
    id: string;
    name: string;
    concept: string;
    scope: "clause" | "agreement";
    required: boolean;
    guidance: string;
    standard: PlaybookPosition | null;
    fallbacks: PlaybookPosition[];
    unacceptable: PlaybookPosition[];
    conditions: string[];
    actions: Array<{ scenario: string; instruction: string }>;
    sourceRefs: string[];
}
export interface PlaybookTopic {
    id: string;
    name: string;
    rules: PlaybookRule[];
}
export interface PlaybookContent {
    name: string;
    description: string;
    representedParty: string;
    documentTypes: string[];
    jurisdictions: string[];
    /** Rules outside a topic; absent on older saved playbooks. */
    rules?: PlaybookRule[];
    topics: PlaybookTopic[];
}
export interface Playbook {
    id: string;
    userId: string;
    name: string;
    description: string;
    orgId: string | null;
    visibility: "private" | "organization";
    /** The caller's role: viewer (view and run), editor, or owner. */
    role: "owner" | "editor" | "viewer";
    isCreator: boolean;
    /** Edit rules, details and sources: editor or owner. */
    canEdit: boolean;
    /** Share, change visibility and delete: owner. */
    canManageAccess: boolean;
    /** Who it is shared with; filled for its owners only. */
    sharedWith: string[];
    /** The creator's profile name and photo; null when they have not set one. */
    creatorName: string | null;
    creatorPhoto: string | null;
    content: PlaybookContent;
    sourceFilename: string | null;
    importModel: string | null;
    createdAt: string;
    updatedAt: string;
}
export type PlaybookFindingStatus =
    | "not_applicable"
    | "acceptable"
    | "needs_review"
    | "unacceptable"
    | "missing_required"
    | "outside_scope";
export interface PlaybookFinding {
    id: string;
    topicId: string | null;
    ruleId: string | null;
    ruleName: string;
    status: PlaybookFindingStatus;
    quote: string;
    location: string;
    analysis: string;
    suggestedText: string;
    /** For a missing clause: the end of the clause it was inserted after. */
    insertAfter?: string;
    /** The tracked change made in the reviewed Word document, if any. */
    edit?: EditAnnotation | null;
}
export type PlaybookReviewScope = "full" | "issues";

export interface PlaybookRun {
    id: string;
    playbookId: string;
    model: string;
    documentName: string | null;
    /** The stored document reviewed, when it was one. */
    documentId?: string | null;
    /** The version holding the review's tracked changes, if it made any. */
    editedVersionId?: string | null;
    reviewMode: "strict" | "permissive";
    /** "issues" reported only what needs attention. Absent on older runs. */
    reviewScope?: PlaybookReviewScope;
    status: string;
    summary: string | null;
    findings: PlaybookFinding[];
    error: string | null;
    startedAt: string;
    completedAt: string | null;
}
export interface PlaybookConfiguration {
    availableModelIds: string[];
    defaultModel: string | null;
}

export async function getPlaybookConfiguration(
    workspace?: string | null,
): Promise<PlaybookConfiguration> {
    return apiRequest(
        "playbooks.save", `/playbooks/configuration${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
    );
}

export async function listPlaybooks(
    workspace?: string | null,
): Promise<Playbook[]> {
    return apiRequest(
        "playbooks.save", `/playbooks${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
    );
}

export async function getPlaybook(playbookId: string): Promise<Playbook> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}`);
}

/** The Word or PDF file a playbook was imported from, streamed for the viewer. */
export function getPlaybookSourceUrl(playbookId: string): string {
    return `${API_BASE}/playbooks/${encodeURIComponent(playbookId)}/source`;
}

/** A supplementary document: a copy the playbook keeps for its rules to cite. */
export interface PlaybookSupplementarySource {
    id: string;
    filename: string;
    fileType: "docx" | "pdf";
    sizeBytes: number;
    createdAt: string;
}

function playbookSourcesPath(playbookId: string): string {
    return `/playbooks/${encodeURIComponent(playbookId)}/sources`;
}

export async function listPlaybookSources(
    playbookId: string,
): Promise<PlaybookSupplementarySource[]> {
    return apiRequest("playbooks.import", playbookSourcesPath(playbookId));
}

export function getPlaybookSupplementaryFileUrl(
    playbookId: string,
    sourceId: string,
): string {
    return `${API_BASE}${playbookSourcesPath(playbookId)}/${encodeURIComponent(sourceId)}/file`;
}

/** Upload a .docx or .pdf straight to storage, then add it to the playbook. */
export async function uploadPlaybookSource(
    playbookId: string,
    file: File,
): Promise<PlaybookSupplementarySource> {
    const staged = await apiRequest<{
        uploadUrl: string;
        storageKey: string;
        contentType: string;
    }>("playbooks.import", `${playbookSourcesPath(playbookId)}/upload-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, sizeBytes: file.size }),
    });
    const upload = await fetch(staged.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": staged.contentType },
        body: file,
    });
    if (!upload.ok) {
        throw new Error("The document could not be uploaded. Please try again.");
    }
    return apiRequest("playbooks.import", playbookSourcesPath(playbookId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ storageKey: staged.storageKey, filename: file.name }),
    });
}

/** Copy a document from the library or a project into the playbook. */
export async function addPlaybookSourceFromDocument(
    playbookId: string,
    documentId: string,
): Promise<PlaybookSupplementarySource> {
    return apiRequest("playbooks.import", playbookSourcesPath(playbookId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ documentId }),
    });
}

export async function deletePlaybookSource(
    playbookId: string,
    sourceId: string,
): Promise<void> {
    return apiRequest(
        "playbooks.import", `${playbookSourcesPath(playbookId)}/${encodeURIComponent(sourceId)}`,
        { method: "DELETE" },
    );
}

/**
 * Start a playbook with no Word source. The editor can author one by hand, so
 * an import is not the only way to get a first playbook.
 */
export type NewPlaybookDetails = Partial<
    Pick<
        PlaybookContent,
        | "name"
        | "description"
        | "representedParty"
        | "documentTypes"
        | "jurisdictions"
    > &
        Pick<Playbook, "visibility">
>;

export async function createPlaybook(
    details: NewPlaybookDetails = {},
    workspace?: string | null,
): Promise<Playbook> {
    const name = details.name?.trim();
    return apiRequest("playbooks.save", "/playbooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            ...details,
            name: name || undefined,
            ...(workspace ? { workspace } : {}),
        }),
    });
}

/** An import compiling on the server, which the page follows by polling. */
export interface PlaybookImport {
    id: string;
    status: "running" | "completed" | "failed";
    stage: string;
    error: string | null;
    filename: string;
    name: string | null;
    /** The playbook being replaced, or the one created once completed. */
    playbookId: string | null;
    startedAt: string;
    completedAt: string | null;
}

/**
 * Starts compiling a playbook and returns the running import at once; the
 * compile continues on the server whether or not the page stays open. An
 * upload goes straight to object storage under a signed URL, then the API
 * compiles it from that key, so the API never receives the file body.
 */
export async function startPlaybookImport(
    /** An upload, or a document already in the caller's files. */
    source: File | { documentId: string },
    model: string,
    name?: string,
    /** Replace this playbook's content rather than create a new playbook. */
    playbookId?: string,
    workspace?: string | null,
): Promise<PlaybookImport> {
    const options = {
        model,
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(playbookId ? { playbookId } : {}),
        ...(workspace ? { workspace } : {}),
    };
    if (!(source instanceof File)) {
        return apiRequest<PlaybookImport>("playbooks.import", "/playbooks/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ documentId: source.documentId, ...options }),
        });
    }
    const file = source;
    const staged = await apiRequest<{
        uploadUrl: string;
        storageKey: string;
        contentType: string;
    }>("playbooks.import", "/playbooks/import/upload-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, sizeBytes: file.size }),
    });

    const upload = await fetch(staged.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": staged.contentType },
        body: file,
    });
    if (!upload.ok) {
        throw new Error("The playbook could not be uploaded. Please try again.");
    }

    return apiRequest<PlaybookImport>("playbooks.import", "/playbooks/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            storageKey: staged.storageKey,
            filename: file.name,
            ...options,
        }),
    });
}

export async function getPlaybookImport(
    importId: string,
): Promise<PlaybookImport> {
    return apiRequest("playbooks.import", `/playbooks/imports/${encodeURIComponent(importId)}`);
}

/** The caller's imports still compiling in the workspace. */
export async function listRunningPlaybookImports(
    workspace?: string | null,
): Promise<PlaybookImport[]> {
    return apiRequest(
        "playbooks.import", `/playbooks/imports${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`,
    );
}

export async function updatePlaybook(
    playbookId: string,
    content: PlaybookContent,
    /** Sharing has its own calls (sharePlaybook); only visibility rides along. */
    access?: Pick<Playbook, "visibility">,
): Promise<Playbook> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, ...access }),
    });
}

/** Who can open a playbook, in the roster shape the people dialog reads. */
export async function getPlaybookPeople(
    playbookId: string,
): Promise<ProjectPeople> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}/people`);
}

export interface PlaybookShare {
    /** The grant's id; a member's user id for an organization's playbook. */
    id: string;
    user_id?: string;
    shared_with_email: string;
    display_name?: string | null;
    role: AccessAssignmentRole;
}

/** The grants themselves, for the playbook's owners. */
export async function listPlaybookShares(
    playbookId: string,
): Promise<PlaybookShare[]> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}/shares`);
}

export async function sharePlaybook(
    playbookId: string,
    payload: { emails: string[]; role: AccessAssignmentRole },
): Promise<void> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}/share`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function revokePlaybookShare(
    playbookId: string,
    shareId: string,
): Promise<void> {
    return apiRequest(
        "playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}/shares/${encodeURIComponent(shareId)}`,
        { method: "DELETE" },
    );
}

/**
 * Starts a review. It runs on the server apart from this request, so the run
 * comes back still running; its status says when it has finished.
 */
export async function reviewDocumentWithPlaybook(
    playbookId: string,
    payload: {
        /** Text to review; a stored Word document is read by the server. */
        documentText?: string;
        documentName?: string;
        /** A stored document: a Word document also gets tracked changes. */
        documentId?: string;
        instructions?: string;
        model: string;
        reviewMode: "strict" | "permissive";
        reviewScope?: PlaybookReviewScope;
    },
): Promise<PlaybookRun> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
}

export async function listPlaybookRuns(
    playbookId: string,
): Promise<PlaybookRun[]> {
    return apiRequest("playbooks.review", `/playbooks/${encodeURIComponent(playbookId)}/runs`);
}

/** A run listed across playbooks, named after the playbook it reviewed. */
export type PlaybookRunListItem = PlaybookRun & { playbookName: string };

/** The caller's runs across the playbooks they can open in a workspace. */
export async function listAllPlaybookRuns(
    workspace?: string | null,
): Promise<PlaybookRunListItem[]> {
    const query = workspace
        ? `?workspace=${encodeURIComponent(workspace)}`
        : "";
    return apiRequest("playbooks.review", `/playbooks/runs${query}`);
}

/** Deletes one of the caller's runs; one still running is stopped first. */
export async function deletePlaybookRun(runId: string): Promise<void> {
    return apiRequest("playbooks.review", `/playbooks/runs/${encodeURIComponent(runId)}`, {
        method: "DELETE",
    });
}

/** A run as the sidebar's History lists it. */
export interface PlaybookRunHistoryItem {
    id: string;
    playbookId: string;
    playbookName: string;
    documentName: string | null;
    status: string;
    error: string | null;
    startedAt: string;
    completedAt: string | null;
}

/** A page of the caller's runs, newest first, for the sidebar's History. */
export async function listPlaybookRunHistory(options: {
    workspace?: string | null;
    /** The `startedAt` of the last run already read. */
    before?: string;
    limit?: number;
    signal?: AbortSignal;
}): Promise<PlaybookRunHistoryItem[]> {
    const params = new URLSearchParams();
    if (options.workspace) params.set("workspace", options.workspace);
    if (options.before) params.set("before", options.before);
    if (options.limit) params.set("limit", String(options.limit));
    const query = params.toString();
    return apiRequest("playbooks.review", `/playbooks/runs/history${query ? `?${query}` : ""}`, {
        signal: options.signal,
    });
}

export interface PlaybookRunStatus {
    id: string;
    status: string;
    completedAt: string | null;
}

/** Small status snapshots of the caller's runs, for polling running ones. */
export async function getPlaybookRunStatuses(
    ids: string[],
    signal?: AbortSignal,
): Promise<PlaybookRunStatus[]> {
    const params = new URLSearchParams({ ids: ids.join(",") });
    return apiRequest("playbooks.review", `/playbooks/runs/status?${params}`, { signal });
}

export async function deletePlaybook(playbookId: string): Promise<void> {
    return apiRequest("playbooks.save", `/playbooks/${encodeURIComponent(playbookId)}`, {
        method: "DELETE",
    });
}

// ---------------------------------------------------------------------------
// Automation: runs, schedules and A2A. Everything is per
// workspace, like connectors.

export type AgentRunStatus =
    | "queued"
    | "running"
    | "waiting_for_user"
    | "waiting_for_agents"
    | "completed"
    | "failed"
    | "canceled"
    | "expired";

export type AgentRun = {
    id: string;
    chat_id: string;
    chat_title: string | null;
    project_id: string | null;
    source: "schedule" | "a2a" | "remote_agents";
    source_name: string | null;
    prompt: string;
    status: AgentRunStatus;
    error_code: string | null;
    /** The answer this run wrote in its chat, once its turn has started. */
    assistant_message_id?: string | null;
    /** The start of the run's answer as plain text; null until it has one. */
    answer_excerpt?: string | null;
    expires_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
};

export type RunSchedule = {
    id: string;
    project_id: string | null;
    name: string;
    prompt: string;
    cron: string;
    time_zone: string;
    model: string | null;
    enabled: boolean;
    next_run_at: string | null;
    last_run_at: string | null;
    last_skipped_at: string | null;
    created_at: string;
};

export type RunScheduleInput = {
    name?: string;
    prompt?: string;
    cron?: string;
    time_zone?: string;
    model?: string | null;
    project_id?: string | null;
    enabled?: boolean;
};

export type A2aClient = {
    id: string;
    project_id: string | null;
    name: string;
    token_prefix: string;
    last_used_at: string | null;
    created_at: string;
};

export type A2aRemoteAgent = {
    id: string;
    name: string;
    description: string | null;
    card_url: string;
    endpoint_url: string;
    skills: { id: string; name: string; description?: string }[];
    /** How Mike hears back about a task it handed the agent. */
    delivery: "push" | "stream" | "poll";
    has_token: boolean;
    /** How Mike authenticates to the agent; "oauth" means a person signs in at its host. */
    auth: "none" | "bearer" | "oauth";
    /** Whether the person has signed in at the agent's host; present only for OAuth agents. */
    /**
     * For an agent that takes a sign-in: where, whether Mike holds one, and
     * the client ID entered for it (null: Mike registers itself).
     */
    sign_in: {
        host: string;
        signed_in: boolean;
        signed_in_at: string | null;
        client_id: string | null;
        has_client_secret: boolean;
    } | null;
    enabled: boolean;
    /** Whether a message to the agent is sent at once or waits for approval. */
    permission?: "allow" | "ask";
    card_fetched_at: string | null;
    last_used_at: string | null;
    created_at: string;
};

const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
});

/** Where the next page of runs starts, as the server sent it. */
export type AgentRunPageCursor = { before_created_at: string; before_id: string };

export type AgentRunPage = {
    /** The first page starts with every run that waits for the person. */
    runs: AgentRun[];
    next: AgentRunPageCursor | null;
};

export async function listAgentRuns(
    workspace?: string,
    before?: AgentRunPageCursor | null,
): Promise<AgentRunPage> {
    const params = new URLSearchParams();
    if (workspace) params.set("workspace", workspace);
    if (before) {
        params.set("before_created_at", before.before_created_at);
        params.set("before_id", before.before_id);
    }
    const query = params.toString();
    return apiRequest<AgentRunPage>("runs.list", query ? `/runs?${query}` : "/runs");
}

/** One run, for a link to a run outside the loaded pages; null when it is gone. */
export async function getAgentRun(runId: string, workspace?: string): Promise<AgentRun | null> {
    try {
        return await apiRequest<AgentRun>("runs.list", connectorPath(`/runs/${encodeURIComponent(runId)}`, workspace));
    } catch (error) {
        if (error instanceof MikeApiError && error.status === 404) return null;
        throw error;
    }
}

export async function getWaitingRunCount(workspace?: string): Promise<number> {
    const { waiting } = await apiRequest<{ waiting: number }>("runs.summary", connectorPath("/runs/summary", workspace));
    return waiting;
}

export async function cancelAgentRun(runId: string, workspace?: string): Promise<void> {
    await apiRequest("runs.cancel", connectorPath(`/runs/${encodeURIComponent(runId)}/cancel`, workspace), {
        method: "POST",
    });
}

export async function listRunSchedules(workspace?: string): Promise<RunSchedule[]> {
    const { schedules } = await apiRequest<{ schedules: RunSchedule[] }>(
        "settings.automation", connectorPath("/runs/schedules", workspace),
    );
    return schedules;
}

export function createRunSchedule(input: RunScheduleInput, workspace?: string): Promise<RunSchedule> {
    return apiRequest<RunSchedule>(
        "settings.automation", connectorPath("/runs/schedules", workspace), jsonInit("POST", input),
    );
}

export function updateRunSchedule(id: string, input: RunScheduleInput, workspace?: string): Promise<RunSchedule> {
    return apiRequest<RunSchedule>(
        "settings.automation",
        connectorPath(`/runs/schedules/${encodeURIComponent(id)}`, workspace),
        jsonInit("PATCH", input),
    );
}

export async function deleteRunSchedule(id: string, workspace?: string): Promise<void> {
    await apiRequest("settings.automation", connectorPath(`/runs/schedules/${encodeURIComponent(id)}`, workspace), {
        method: "DELETE",
    });
}

export function runScheduleNow(
    id: string,
    workspace?: string,
): Promise<{ id: string; chat_id: string; status: AgentRunStatus }> {
    return apiRequest(
        "settings.automation",
        connectorPath(`/runs/schedules/${encodeURIComponent(id)}/run`, workspace),
        { method: "POST" },
    );
}

export async function listA2aClients(workspace?: string): Promise<A2aClient[]> {
    const { clients } = await apiRequest<{ clients: A2aClient[] }>(
        "settings.automation", connectorPath("/a2a/clients", workspace),
    );
    return clients;
}

/** The token is in this answer only. */
export function createA2aClient(
    input: { name: string; project_id?: string | null },
    workspace?: string,
): Promise<A2aClient & { token: string }> {
    return apiRequest("settings.automation", connectorPath("/a2a/clients", workspace), jsonInit("POST", input));
}

export async function deleteA2aClient(id: string, workspace?: string): Promise<void> {
    await apiRequest("settings.automation", connectorPath(`/a2a/clients/${encodeURIComponent(id)}`, workspace), {
        method: "DELETE",
    });
}

export async function listA2aRemoteAgents(workspace?: string): Promise<A2aRemoteAgent[]> {
    const { agents } = await apiRequest<{ agents: A2aRemoteAgent[] }>(
        "settings.automation", connectorPath("/a2a/agents", workspace),
    );
    return agents;
}

export function createA2aRemoteAgent(
    input: {
        card_url: string;
        bearer_token?: string | null;
        oauth_client_id?: string | null;
        oauth_client_secret?: string | null;
    },
    workspace?: string,
): Promise<A2aRemoteAgent> {
    return apiRequest("settings.automation", connectorPath("/a2a/agents", workspace), jsonInit("POST", input));
}

export function updateA2aRemoteAgent(
    id: string,
    input: {
        name?: string;
        enabled?: boolean;
        permission?: "allow" | "ask";
        bearer_token?: string | null;
        /** null or "": Mike registers itself at the sign-in server. */
        oauth_client_id?: string | null;
        /** Sent with `oauth_client_id`; null removes the saved secret. */
        oauth_client_secret?: string | null;
    },
    workspace?: string,
): Promise<A2aRemoteAgent> {
    return apiRequest(
        "settings.automation",
        connectorPath(`/a2a/agents/${encodeURIComponent(id)}`, workspace),
        jsonInit("PATCH", input),
    );
}

export function refreshA2aRemoteAgent(id: string, workspace?: string): Promise<A2aRemoteAgent> {
    return apiRequest(
        "settings.automation",
        connectorPath(`/a2a/agents/${encodeURIComponent(id)}/refresh`, workspace),
        { method: "POST" },
    );
}

export async function deleteA2aRemoteAgent(id: string, workspace?: string): Promise<void> {
    await apiRequest("settings.automation", connectorPath(`/a2a/agents/${encodeURIComponent(id)}`, workspace), {
        method: "DELETE",
    });
}

/**
 * Start signing in at an OAuth agent's host: open `authorizationUrl` in a
 * popup, whose last page posts an `a2a_oauth_result` message from
 * `callbackOrigin`.
 */
export function startA2aAgentSignIn(
    id: string,
    workspace?: string,
): Promise<{ authorizationUrl: string; callbackOrigin: string }> {
    return apiRequest(
        "settings.automation",
        connectorPath(`/a2a/agents/${encodeURIComponent(id)}/sign-in`, workspace),
        { method: "POST" },
    );
}

/** Forget the sign-in Mike holds for an OAuth agent. */
export function signOutA2aAgent(id: string, workspace?: string): Promise<A2aRemoteAgent> {
    return apiRequest(
        "settings.automation",
        connectorPath(`/a2a/agents/${encodeURIComponent(id)}/sign-in`, workspace),
        { method: "DELETE" },
    );
}

/** The API's public base, where other agents reach Mike's A2A endpoint. */
export function a2aEndpointUrl(): string {
    const origin = typeof window === "undefined" ? "" : window.location.origin;
    return `${origin}${API_BASE}/a2a`;
}
