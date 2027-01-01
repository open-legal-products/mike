import { listOrgPrivateContent, setOrgPrivateContentPermission, openOrgPrivateContent, closeOrgPrivateContent } from "./mikeApi";
import { setUserProfilePhoto, listDeletedOrganizations, restoreOrganization } from "./mikeApi";
import { listOrgDepartures, reassignOrgDepartureArchives, deleteOrgDepartureArchives } from "./mikeApi";
import { getGoogleWorkspaceStatus, startGoogleWorkspaceOAuth, cancelGoogleWorkspaceOAuth, disconnectGoogleWorkspace, updateGoogleWorkspaceSettings, setGoogleWorkspaceToolEnabled, updateGoogleDriveSettings, setGoogleDriveToolEnabled, createGoogleDrivePickerSession } from "./mikeApi";
import { getCourtListenerConnector, setCourtListenerConnectorEnabled, saveCourtListenerConnectorToken, deleteCourtListenerConnectorToken } from "./mikeApi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantEvent, Chat } from "@/app/components/shared/types";
import { subscribeTabularReviewChanges } from "./tabularReviewChanges";
import { subscribeProjectChanges } from "./projectChanges";
import { getTabularReviewHistoryStatuses } from "./mikeApi";

// Backend 5xx responses are reported to Sentry from the client with the
// request id; the reporter is mocked so these tests assert the call, and
// the reporter's own suite covers what it does with it.
const reportApiFailure = vi.hoisted(() => vi.fn());
const reportNetworkFailure = vi.hoisted(() => vi.fn());
const reportGatewayLimit = vi.hoisted(() => vi.fn());
const markErrorHandled = vi.hoisted(() => vi.fn());
vi.mock("@/app/lib/errorReporting", () => ({
    trackPendingRequest: () => () => {},
    markErrorHandled,
    reportApiFailure,
    reportGatewayLimit,
    reportNetworkFailure,
}));

import { userFacingApiError } from "./userFacingError";
import {
    MikeApiError,
    SCHEMA_OUT_OF_DATE_MESSAGE,
    UPSTREAM_UNAVAILABLE_MESSAGE,
    addDocumentToProject,
    clearTabularCells,
    completeUserOnboarding,
    copyDocumentVersionFromDocument,
    copyDocumentsToSkillAssets,
    createChat,
    createQuickAction,
    createLibraryFolder,
    createMcpConnector,
    createProject,
    createProjectFolder,
    createTabularReview,
    createSkill,
    deleteAccount,
    deleteAllChats,
    deleteAllData,
    deleteAllLibrary,
    deleteAllMemories,
    deleteAllPlaybooks,
    setOrgMemberDataPolicy,
    deleteAllProjects,
    deleteAllSkills,
    deleteAllTabularReviews,
    deleteChat,
    leaveChat,
    deleteDocument,
    deleteDocumentVersion,
    deleteLibraryFolder,
    deleteMcpConnector,
    deleteProject,
    deleteProjectFolder,
    deleteTabularChat,
    deleteTabularReview,
    deleteSkill,
    deleteSkillAsset,
    deleteSkillShare,
    cancelGoogleDriveOAuth,
    disconnectGoogleDrive,
    downloadDocumentsZip,
    downloadUserExport,
    generateTabularColumnPrompt,
    getChatAccess,
    getChat,
    getChatPeople,
    getAuditHistory,
    getAuditActors,
    getApiKeyUsage,
    getPanelDocument,
    getDocument,
    getDocumentStatuses,
    getDocumentFile,
    getDocumentFileUrl,
    getDocumentUrl,
    getConfiguredModels,
    getLibrary,
    getLibraryLevels,
    getLibraryFilterOptions,
    getLibraryFolderChildren,
    getLibraryFolderPath,
    getGoogleDriveStatus,
    getMcpConnector,
    getOllamaModels,
    getOpenCodeGoModels,
    getXaiModels,
    getCustomEndpointModels,
    getBedrockModels,
    getOpenRouterModels,
    getVercelModels,
    getProject,
    getProjectMemory,
    getProjectDirectoryLevel,
    getProjectFilterOptions,
    getProjectPeople,
    getTabularChatMessages,
    getTabularChats,
    getTabularReview,
    getTabularReviewAccess,
    getTabularReviewPeople,
    getUserExportStatus,
    getCustomInstructions,
    getResponseStyle,
    getWebSearchSettings,
    getUserMemory,
    getUserProfile,
    getSkill,
    getSkillPeople,
    getSkillAddon,
    getSkillFilterOptions,
    isMfaRequiredError,
    acceptOrgInvitation,
    cancelOrgInvitation,
    createOrg,
    createOrgInvitation,
    deleteOrg,
    deleteOrgData,
    getOrgLogo,
    saveOrgLogo,
    deleteOrgLogo,
    getOrgApiKeys,
    getOrgPreferences,
    updateOrgPreferences,
    saveOrgApiKey,
    saveOrgRouterModels,
    setOrgApiKeyEnabled,
    getOrgMemberHandover,
    declineOrgInvitation,
    getOrg,
    getProjectAccess,
    grantProjectAccess,
    grantChatAccess,
    grantTabularReviewAccess,
    listChats,
    listMyOrgInvitations,
    listOrgInvitations,
    listOrgMembers,
    listOrgs,
    removeOrgMember,
    resendOrgInvitation,
    revokeProjectAccess,
    revokeChatAccess,
    revokeTabularReviewAccess,
    updateOrgMember,
    updateOrg,
    listDocumentVersions,
    listLibraryDocumentIds,
    listMcpConnectors,
    listProjectChats,
    listProjectIds,
    listProjectSummaries,
    listProjects,
    listProjectsPage,
    listSystemSkills,
    listTabularReviewIds,
    listTabularReviews,
    listProjectReviewCreators,
    listSkillIds,
    listSkillAddons,
    listSkillAssets,
    listSkillShares,
    listSkills,
    listSkillsPage,
    lookupUserByEmail,
    mapTRMessages,
    skillAddonAssetDisplayUrl,
    moveDocumentToFolder,
    moveLibraryDocument,
    moveLibraryFolder,
    moveSubfolderToFolder,
    openSourceSkill,
    refreshMcpConnectorTools,
    regenerateTabularCell,
    renameChat,
    renameDocumentVersion,
    renameLibraryDocument,
    renameLibraryFolder,
    renameProjectDocument,
    renameProjectFolder,
    renameTabularChat,
    resolveLibraryFolderPath,
    resolveProjectFolderPath,
    resolveDocumentEdit,
    saveApiKey,
    setApiKeyEnabled,
    bulkDeleteLibraryDocuments,
    searchProjectDirectory,
    searchLibraryDocuments,
    setMcpToolEnabled,
    setProjectMemoryEnabled,
    setUserMemoryEnabled,
    shareSkill,
    startGoogleDriveOAuth,
    startMcpConnectorOAuth,
    startUserExport,
    streamChat,
    streamChatTurn,
    stopChatTurn,
    streamProjectChat,
    streamTabularChat,
    streamTabularChatTurn,
    stopTabularChatTurn,
    stopTabularGeneration,
    streamTabularGeneration,
    streamTabularGenerationResume,
    syncUserPasswordSet,
    tabularChatSelectionKey,
    parseTabularChatSelectionKey,
    updateMcpConnector,
    updateProject,
    updateProjectMemory,
    updateChatModel,
    updateChatReasoningLevel,
    updateLastSelectedChatSettings,
    updateTabularChatModel,
    updateTabularChatReasoningLevel,
    updateTabularReview,
    updateUserMfaOnLogin,
    updateUserProfile,
    updateSkill,
    updateQuickAction,
    updateCustomInstructions,
    updateResponseStyle,
    updateWebSearchSettings,
    updateUserMemory,
    importSkillAddon,
    listQuickActions,
} from "./mikeApi";

const fetchMock = vi.fn();

const jsonResponse = (body: unknown, init?: ResponseInit) =>
    new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
        ...init,
    });

/** Build a Response whose body is a real ReadableStream of the given chunks. */
const streamResponse = (chunks: string[]) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
    });
};

const readAll = async (response: Response) => {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
};

const lastFetchCall = () => {
    const call = fetchMock.mock.calls.at(-1);
    if (!call) throw new Error("fetch was not called");
    return { url: call[0] as string, init: call[1] as RequestInit };
};

beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});


// Chat requests carry the browser's IANA time zone for the assistant.
const BROWSER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe("document status polling across backend versions", () => {
    it.each([404, 405])("uses individual document reads when the batch endpoint returns %s", async (status) => {
        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith("/status")) return jsonResponse({}, { status });
            if (url.endsWith("/missing")) return jsonResponse({}, { status: 404 });
            return jsonResponse({ id: url.split("/").at(-1), status: "ready" });
        });
        const controller = new AbortController();
        await expect(getDocumentStatuses(["d1", "missing", "d2"], controller.signal)).resolves.toEqual([
            { id: "d1", status: "ready" }, { id: "d2", status: "ready" },
        ]);
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            "/api/single-documents/status", "/api/single-documents/d1", "/api/single-documents/missing", "/api/single-documents/d2",
        ]);
        expect(fetchMock.mock.calls.every(([, init]) => init.signal === controller.signal)).toBe(true);
    });

    it.each([401, 403, 500])("does not turn a batch %s into individual reads", async (status) => {
        fetchMock.mockResolvedValue(jsonResponse({}, { status }));
        await expect(getDocumentStatuses(["d1"])).rejects.toMatchObject({ status });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not start fallback reads after cancellation", async () => {
        const controller = new AbortController();
        fetchMock.mockImplementation(async () => {
            controller.abort();
            return jsonResponse({}, { status: 404 });
        });
        await expect(getDocumentStatuses(["d1"], controller.signal)).rejects.toBeDefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("bounds legacy reads and propagates individual failures", async () => {
        let active = 0;
        let peak = 0;
        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith("/status")) return jsonResponse({}, { status: 404 });
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setTimeout(resolve, 1));
            active--;
            return jsonResponse({ id: url.split("/").at(-1), status: "ready" });
        });
        const ids = Array.from({ length: 8 }, (_, i) => `d${i}`);
        await expect(getDocumentStatuses(ids)).resolves.toHaveLength(8);
        expect(peak).toBe(2);
        fetchMock.mockImplementation(async (url: string) => jsonResponse({}, { status: url.endsWith("/status") ? 404 : 500 }));
        await expect(getDocumentStatuses(["d1"])).rejects.toMatchObject({ status: 500 });
    });

    it("stops queued legacy reads when the view unmounts", async () => {
        const controller = new AbortController();
        fetchMock.mockImplementation(async (url: string) => {
            if (url.endsWith("/status")) return jsonResponse({}, { status: 404 });
            controller.abort();
            return jsonResponse({ id: "d1", status: "ready" });
        });
        await expect(getDocumentStatuses(["d1", "d2", "d3"], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});

describe("MikeApiError / isMfaRequiredError", () => {
    it("carries status and code, defaulting code to null", () => {
        const withCode = new MikeApiError({
            message: "nope",
            status: 403,
            code: "mfa_verification_required",
        });
        expect(withCode.name).toBe("MikeApiError");
        expect(withCode.status).toBe(403);
        expect(withCode.code).toBe("mfa_verification_required");

        const withoutCode = new MikeApiError({ message: "nope", status: 500 });
        expect(withoutCode.code).toBeNull();
    });

    it("recognizes exactly the 403 + mfa_verification_required combination", () => {
        expect(
            isMfaRequiredError(
                new MikeApiError({
                    message: "x",
                    status: 403,
                    code: "mfa_verification_required",
                }),
            ),
        ).toBe(true);
        expect(
            isMfaRequiredError(
                new MikeApiError({ message: "x", status: 403, code: "other" }),
            ),
        ).toBe(false);
        expect(
            isMfaRequiredError(
                new MikeApiError({
                    message: "x",
                    status: 401,
                    code: "mfa_verification_required",
                }),
            ),
        ).toBe(false);
        expect(isMfaRequiredError(new Error("plain"))).toBe(false);
    });
});

describe("apiRequest plumbing (via thin wrappers)", () => {
    it("uses the cookie-authenticated gateway and JSON accept header", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ tier: "free" }));

        const profile = await getUserProfile();

        expect(profile).toEqual({ tier: "free" });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/user/profile");
        expect(init.cache).toBe("no-store");
        expect(init.headers).toMatchObject({
            Accept: "application/json",
        });
        expect(init.credentials).toBe("include");
    });

    it("never attaches an Authorization header", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjects();

        const { init } = lastFetchCall();
        expect(
            (init.headers as Record<string, string>).Authorization,
        ).toBeUndefined();
        expect(init.credentials).toBe("include");
    });

    it("appends ?include=documents when requested", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjects({ includeDocuments: true });

        expect(lastFetchCall().url).toBe("/api/projects?include=documents&limit=100&offset=0");
    });

    it("paginates document-rich participation requests while preserving metadata-only listing", async () => {
        fetchMock.mockImplementation(async () => jsonResponse([]));
        await listProjects({ participatingOnly: true });
        expect(lastFetchCall().url).toBe("/api/projects?participating=true");
        await listProjects({ includeDocuments: true, participatingOnly: true });
        expect(lastFetchCall().url).toBe("/api/projects?include=documents&participating=true&limit=100&offset=0");
    });

    it("fetches every project-choice page within the requested workspace", async () => {
        const first = Array.from({ length: 100 }, (_, i) => ({ id: `project-${i}` }));
        fetchMock.mockResolvedValueOnce(jsonResponse(first));
        fetchMock.mockResolvedValueOnce(jsonResponse([{ id: "last-project" }]));
        const projects = await listProjects({ workspace: "org-1" });
        expect(projects).toHaveLength(101);
        expect(projects.at(-1)?.id).toBe("last-project");
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            "/api/projects?workspace=org-1&limit=100&offset=0",
            "/api/projects?workspace=org-1&limit=100&offset=100",
        ]);
    });

    it("loads all pages when documents are requested, including participating projects", async () => {
        const first = Array.from({length:100}, (_, i) => ({id:`p${i}`, documents:[]}));
        fetchMock.mockResolvedValueOnce(jsonResponse(first)).mockResolvedValueOnce(jsonResponse([{id:"last",documents:[]}])) ;
        const projects = await listProjects({includeDocuments:true,participatingOnly:true});
        expect(projects).toHaveLength(101);
        expect(lastFetchCall().url).toBe("/api/projects?include=documents&participating=true&limit=100&offset=100");
    });

    // Regression guard: legacy tabular-review project pickers call
    // listProjects() with no
    // arguments and need every project back. The backend route decides
    // whether to paginate purely by checking whether pagination-related
    // query params are present at all — if listProjects() ever started
    // sending one, those callers would silently start seeing a truncated
    // list instead of an error.
    it("sends no query string at all, so the backend never paginates it", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjects();

        expect(lastFetchCall().url).toBe("/api/projects");
    });

    it("returns undefined for 204 responses", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await expect(deleteAllChats()).resolves.toBeUndefined();
        expect(lastFetchCall().init.method).toBe("DELETE");
    });

    it("returns undefined when content-length is 0", async () => {
        fetchMock.mockResolvedValue(
            new Response(null, {
                status: 200,
                headers: { "content-length": "0" },
            }),
        );

        await expect(deleteAllChats()).resolves.toBeUndefined();
    });

    it("maps a JSON error body to a MikeApiError with code and detail", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                { detail: "MFA required", code: "mfa_verification_required" },
                { status: 403 },
            ),
        );

        const error = await getUserProfile().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(MikeApiError);
        const apiError = error as MikeApiError;
        expect(apiError.status).toBe(403);
        expect(apiError.code).toBe("mfa_verification_required");
        expect(apiError.message).toBe("MFA required");
        expect(isMfaRequiredError(apiError)).toBe(true);
    });

    it("falls back to a generic message when detail is not a string", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ detail: { nested: true } }, { status: 500 }),
        );

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 500,
            code: null,
            message: "Something went wrong. Please try again.",
        });
    });

    it("treats a 4xx with an unusable detail as a malformed response", async () => {
        // The non-5xx sibling of the test above, and the one that reached a
        // user: a 4xx message is shown VERBATIM by userFacingApiError, on the
        // assumption that a 4xx says something actionable. The old
        // status-labelled fallback was not that — it put "Account not deleted
        // / API error: 409" on screen. A body with no detail is a malformed
        // error response and says the malformed-response sentence.
        fetchMock.mockResolvedValue(
            jsonResponse({ detail: { nested: true } }, { status: 404 }),
        );

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 404,
            code: null,
            message: "The request could not be completed. Please try again.",
        });
    });

    it("uses the same wording whether the body is empty JSON or not JSON", async () => {
        // A 409 with `{}` (the shape that produced "API error: 409") and a
        // 409 with no JSON at all are the same failure to the reader.
        fetchMock.mockResolvedValue(jsonResponse({}, { status: 409 }));
        await expect(getUserProfile()).rejects.toMatchObject({
            status: 409,
            message: "The request could not be completed. Please try again.",
        });

        fetchMock.mockResolvedValue(
            new Response("<html>gateway</html>", { status: 409 }),
        );
        await expect(getUserProfile()).rejects.toMatchObject({
            status: 409,
            message: "The request could not be completed. Please try again.",
        });
    });

    it("reports a 413 that is not the backend's own as a limit in front of the API", async () => {
        // A host or proxy size cap answers before the backend: no JSON, no code.
        reportGatewayLimit.mockClear();
        fetchMock.mockResolvedValue(
            new Response("Request Entity Too Large", {
                status: 413,
                headers: { "x-request-id": "req-413" },
            }),
        );
        await expect(getUserProfile()).rejects.toMatchObject({ status: 413 });
        expect(reportGatewayLimit).toHaveBeenCalledExactlyOnceWith("payload-too-large", {
            path: "/user/profile",
            method: "GET",
            status: 413,
            requestId: "req-413",
        });

        // The same cap answering with JSON but none of our codes.
        reportGatewayLimit.mockClear();
        fetchMock.mockResolvedValue(jsonResponse({ error: "too large" }, { status: 413 }));
        await expect(getUserProfile()).rejects.toMatchObject({ status: 413 });
        expect(reportGatewayLimit).toHaveBeenCalledTimes(1);

        // The backend's own limit is an intended answer and is not reported.
        reportGatewayLimit.mockClear();
        fetchMock.mockResolvedValue(
            jsonResponse(
                { code: "request_too_large", detail: "The request is too large." },
                { status: 413 },
            ),
        );
        await expect(getUserProfile()).rejects.toMatchObject({ status: 413, code: "request_too_large" });
        expect(reportGatewayLimit).not.toHaveBeenCalled();
        expect(reportApiFailure).not.toHaveBeenCalledWith(expect.objectContaining({ status: 413 }));
    });

    it("discards raw JSON details from 5xx responses and keeps the request ID", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                {
                    code: "internal_error",
                    detail: "schema cache exposed an internal function name",
                    request_id: "req-public-123",
                },
                { status: 500 },
            ),
        );

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 500,
            code: "internal_error",
            requestId: "req-public-123",
            message: "Something went wrong. Please try again.",
        });
        expect(reportApiFailure).toHaveBeenCalledWith({
            path: "/user/profile",
            operation: "settings.profile",
            method: "GET",
            status: 500,
            code: "internal_error",
            requestId: "req-public-123",
            // The thrown error itself travels along so a later
            // console.error(..., error) is not reported twice.
            error: expect.any(MikeApiError),
        });
    });

    // MIKE-BACKEND-H / MIKE-FRONTEND-F: a missing migration used to reach
    // the screen as "Something went wrong" and be filed twice (backend and
    // browser). An unreachable backend made the gateway answer 502 and the
    // browser file one issue PER ENDPOINT. The server side now answers 503
    // with a code and reports it once itself; the browser shows the
    // intentional message and only marks the error.
    it.each([
        ["schema_out_of_date", SCHEMA_OUT_OF_DATE_MESSAGE, "The server's database needs an update before this can load. Please contact your administrator."],
        ["upstream_unavailable", UPSTREAM_UNAVAILABLE_MESSAGE, "The server is temporarily unreachable. Please try again shortly."],
    ])("shows the %s message and leaves the report to the server side", async (code, message, sentence) => {
        fetchMock.mockResolvedValue(
            jsonResponse(
                {
                    code,
                    detail: "raw server text that must not be trusted",
                    request_id: "req-503-1",
                },
                { status: 503 },
            ),
        );

        const error = await getUserProfile().catch((caught: unknown) => caught);
        expect(error).toMatchObject({ status: 503, code, requestId: "req-503-1", message });
        expect(userFacingApiError(error, "Fallback")).toBe(sentence);
        // reportApiFailure owns the "already reported upstream" rule (one
        // rule for web and add-in; errorReporting.test.ts): it only marks
        // these codes.
        expect(reportApiFailure).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ status: 503, code, error }),
        );
    });

    it("reports a 5xx without a code and never reports a 4xx", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ detail: { nested: true } }, { status: 500 }),
        );
        await expect(getUserProfile()).rejects.toMatchObject({ status: 500 });
        expect(reportApiFailure).toHaveBeenCalledWith(
            expect.objectContaining({ status: 500, code: null }),
        );

        reportApiFailure.mockClear();
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ detail: "nope" }, { status: 403 }),
        );
        await expect(getUserProfile()).rejects.toMatchObject({ status: 403 });
        expect(reportApiFailure).not.toHaveBeenCalled();
    });

    it("does not expose non-JSON server error responses", async () => {
        fetchMock.mockResolvedValue(
            new Response("upstream exploded", { status: 502 }),
        );

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 502,
            message: "Something went wrong. Please try again.",
        });
        expect(reportApiFailure).toHaveBeenCalledWith({
            path: "/user/profile",
            method: "GET",
            status: 502,
            requestId: null,
            error: expect.any(MikeApiError),
        });
    });

    // MIKE-FRONTEND-5/8: the browser-side "API 502" event must carry the id
    // the Next gateway generated for its own api-gateway event, so the two
    // halves of one outage can be joined with `request_id:<id>`.
    it("correlates a gateway 502 with the gateway's own event by request id", async () => {
        const gatewayId = "0b7c6a52-3a4e-4f59-9d0c-6f1e2a3b4c5d";
        fetchMock.mockResolvedValue(
            new Response(
                JSON.stringify({
                    detail: "The API is temporarily unavailable.",
                    request_id: gatewayId,
                }),
                {
                    status: 502,
                    headers: {
                        "content-type": "application/json",
                        "x-request-id": gatewayId,
                    },
                },
            ),
        );

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 502,
            requestId: gatewayId,
            message: "Something went wrong. Please try again.",
        });
        expect(reportApiFailure).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ status: 502, requestId: gatewayId }),
        );
        expect(reportNetworkFailure).not.toHaveBeenCalled();
    });

    it("reports the real HTTP method of a failed mutation", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ code: "internal_error", detail: "x" }, { status: 500 }),
        );
        await expect(createProject("Acme")).rejects.toMatchObject({ status: 500 });
        expect(reportApiFailure).toHaveBeenCalledWith(
            expect.objectContaining({ method: "POST", status: 500 }),
        );
    });

    it("reports a transport failure once with the endpoint, then rethrows it unchanged", async () => {
        const failure = new TypeError("Failed to fetch");
        fetchMock.mockRejectedValueOnce(failure);

        await expect(createProject("Acme")).rejects.toBe(failure);

        expect(reportNetworkFailure).toHaveBeenCalledOnce();
        expect(reportNetworkFailure).toHaveBeenCalledWith(failure, {
            method: "POST",
            url: "/api/projects",
            operation: "projects.manage",
        });
        expect(reportApiFailure).not.toHaveBeenCalled();
    });

    it("does not report a non-JSON 4xx", async () => {
        fetchMock.mockResolvedValue(new Response("nope", { status: 404 }));
        await expect(getUserProfile()).rejects.toMatchObject({ status: 404 });
        expect(reportApiFailure).not.toHaveBeenCalled();
    });

    it("synthesizes a message when the error body is empty", async () => {
        fetchMock.mockResolvedValue(new Response("", { status: 503 }));

        await expect(getUserProfile()).rejects.toMatchObject({
            status: 503,
            message: "Something went wrong. Please try again.",
        });
    });

    it("encodes query parameters (lookupUserByEmail, listChats)", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ exists: false }));
        await lookupUserByEmail("a+b@example.com");
        expect(lastFetchCall().url).toBe(
            "/api/user/lookup?email=a%2Bb%40example.com",
        );

        fetchMock.mockResolvedValue(jsonResponse([]));
        await listChats({
            limit: 5,
            offset: 10,
            beforeUpdatedAt: "2026-09-21T12:00:00.000Z",
            beforeId: "chat-5",
        });
        expect(lastFetchCall().url).toBe(
            "/api/chat?limit=5&offset=10&before_updated_at=2026-09-21T12%3A00%3A00.000Z&before_id=chat-5",
        );
    });
});

describe("blob requests (downloadUserExport)", () => {
    it("returns the blob and the filename from content-disposition", async () => {
        fetchMock.mockResolvedValue(
            new Response("zip-bytes", {
                status: 200,
                headers: {
                    "content-disposition": 'attachment; filename="export.zip"',
                },
            }),
        );

        const { blob, filename } = await downloadUserExport("e1");

        expect(filename).toBe("export.zip");
        expect(await blob.text()).toBe("zip-bytes");
    });

    it("parses unquoted filenames and returns null when absent", async () => {
        fetchMock.mockResolvedValue(
            new Response("x", {
                status: 200,
                headers: {
                    "content-disposition": "attachment; filename=data.zip",
                },
            }),
        );
        expect((await downloadUserExport("e1")).filename).toBe("data.zip");

        fetchMock.mockResolvedValue(new Response("x", { status: 200 }));
        expect((await downloadUserExport("e1")).filename).toBeNull();
    });

    it("throws a MikeApiError on failure", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ detail: "not allowed" }, { status: 403 }),
        );

        await expect(downloadUserExport("e1")).rejects.toMatchObject({
            status: 403,
            message: "not allowed",
        });
    });
});

describe("audit history", () => {
    it("encodes audit actor search, pagination and exact person filters", async () => {
        const result = { users: [], nextOffset: null };
        fetchMock.mockResolvedValueOnce(jsonResponse(result));
        expect(await getAuditActors({ orgId: "org-1", search: "Alex & Pat", offset: 20 })).toEqual(result);
        expect(lastFetchCall().url).toBe("/api/audit/actors?org_id=org-1&q=Alex+%26+Pat&offset=20");
        fetchMock.mockResolvedValueOnce(jsonResponse(result));
        expect(await getAuditActors({ orgId: "org-1" })).toEqual(result);
        expect(lastFetchCall().url).toBe("/api/audit/actors?org_id=org-1");
        fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }));
        await getAuditHistory({ orgId: "org-1", actorUserId: "actor-1" });
        expect(lastFetchCall().url).toBe("/api/audit?org_id=org-1&actor_user_id=actor-1");
    });

    it("asks for API key usage by organization and range, and reads the answer into the page's shape", async () => {
        const totals = {
            key: "total",
            label: "Total",
            requests: 3,
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 5,
            cache_write_tokens: 1,
            cost_micros: 400,
            cost_partial: false,
        };
        const wire = {
            org_id: "org-1",
            own_only: true,
            from: "2026-12-01T00:00:00.000Z",
            to: "2026-12-08T00:00:00.000Z",
            totals,
            by_day: [],
            by_model: [],
            by_provider: [],
            by_key_source: [],
            by_feature: [],
            by_member: [],
        };
        const controller = new AbortController();
        fetchMock.mockResolvedValueOnce(jsonResponse(wire));
        const usage = await getApiKeyUsage(
            {
                orgId: "org-1",
                from: "2026-12-01T00:00:00.000Z",
                to: "2026-12-08T00:00:00.000Z",
            },
            controller.signal,
        );
        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/usage?org_id=org-1&from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-08T00%3A00%3A00.000Z",
        );
        expect(init.signal).toBe(controller.signal);
        expect(usage).toMatchObject({
            orgId: "org-1",
            ownOnly: true,
            totals: {
                requests: 3,
                inputTokens: 100,
                outputTokens: 20,
                cacheReadTokens: 5,
                cacheWriteTokens: 1,
                costMicros: 400,
            },
        });
    });

    it("asks for Personal API key usage in the current period with no query", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({
                org_id: null,
                own_only: false,
                from: "2026-12-01T00:00:00.000Z",
                to: "2027-01-01T00:00:00.000Z",
                totals: { key: "total", label: "Total", requests: 0 },
                by_day: [],
                by_model: [],
                by_provider: [],
                by_key_source: [],
                by_feature: [],
                by_member: [],
            }),
        );
        const usage = await getApiKeyUsage({ orgId: null });
        expect(lastFetchCall().url).toBe("/api/usage");
        expect(usage.orgId).toBeNull();
        expect(usage.totals.requests).toBe(0);
    });

    it("encodes the organization username filter", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }));
        await getAuditHistory({ orgId: "org-1", username: "Alex & Pat" });
        expect(lastFetchCall().url).toBe("/api/audit?org_id=org-1&username=Alex+%26+Pat");
    });
    it("says which time zone a range of days is in", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }));
        await getAuditHistory({ from: "2026-12-01", to: "2026-12-28" });
        const url = new URL(lastFetchCall().url, "http://localhost");
        expect(url.searchParams.get("from")).toBe("2026-12-01");
        expect(url.searchParams.get("to")).toBe("2026-12-28");
        expect(url.searchParams.get("time_zone")).toBe(
            Intl.DateTimeFormat().resolvedOptions().timeZone,
        );
    });
    it("narrows personal activity to one workspace", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }));
        await getAuditHistory({ workspace: "personal" });
        expect(lastFetchCall().url).toBe("/api/audit?workspace=personal");
    });
    it("includes the organization scope in audit requests", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }));
        await getAuditHistory({ orgId: "org-1" });
        expect(lastFetchCall().url).toBe("/api/audit?org_id=org-1");
    });
    it("serializes server-side filters, sorting, pagination, and the abort signal", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ events: [], total: 0, page: 3, pageSize: 50 }),
        );
        const controller = new AbortController();

        await getAuditHistory(
            {
                q: "agreement",
                action: "document.edited",
                status: "completed",
                surface: "project",
                from: "2026-08-01",
                to: "2026-08-12",
                sortBy: "title",
                sortDirection: "asc",
                page: 3,
            },
            controller.signal,
        );

        const { url, init } = lastFetchCall();
        const timeZone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
        expect(url).toBe(
            `/api/audit?q=agreement&action=document.edited&status=completed&surface=project&from=2026-08-01&to=2026-08-12&time_zone=${timeZone}&sort_by=title&sort_dir=asc&page=3`,
        );
        expect(init.signal).toBe(controller.signal);
    });

    it("omits every optional audit parameter when no filters are active", async () => {
        fetchMock.mockResolvedValueOnce(
            jsonResponse({ events: [], total: 0, page: 1, pageSize: 50 }),
        );

        await getAuditHistory({});
        expect(lastFetchCall().url).toBe("/api/audit?");
    });
});

describe("downloadDocumentsZip", () => {
    it("POSTs the document ids and returns the blob", async () => {
        fetchMock.mockResolvedValue(new Response("zip", { status: 200 }));

        const blob = await downloadDocumentsZip(["d1", "d2"]);

        expect(await blob.text()).toBe("zip");
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/single-documents/download-zip");
        expect(JSON.parse(init.body as string)).toEqual({
            document_ids: ["d1", "d2"],
            folder_ids: [],
        });
    });

    it("POSTs folder ids for recursive downloads", async () => {
        fetchMock.mockResolvedValue(new Response("zip", { status: 200 }));

        await downloadDocumentsZip(["d1"], ["folder-1"]);

        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            document_ids: ["d1"],
            folder_ids: ["folder-1"],
        });
    });

    it("does not expose a non-JSON error response", async () => {
        fetchMock.mockResolvedValue(new Response("bad ids", { status: 400 }));

        await expect(downloadDocumentsZip(["x"])).rejects.toThrow(
            "The request could not be completed. Please try again.",
        );
    });
});

describe("getChat message mapping", () => {
    const chat: Chat = {
        id: "c1",
        project_id: null,
        user_id: "u1",
        title: "T",
        created_at: "2026-01-01",
    };

    it("maps user messages, keeping files and skill", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                chat,
                messages: [
                    {
                        id: "m1",
                        chat_id: "c1",
                        role: "user",
                        content: "hello",
                        files: [
                            {
                                filename: "a.pdf",
                                document_id: "d1",
                                version_id: "v2",
                                version_number: 2,
                            },
                        ],
                        skill: { id: "w1", title: "NDA review" },
                        created_at: "2026-01-01",
                    },
                    {
                        id: "m2",
                        chat_id: "c1",
                        role: "user",
                        content: null,
                        created_at: "2026-01-01",
                    },
                ],
            }),
        );

        const { messages } = await getChat("c1");

        expect(messages[0]).toEqual({
            id: "m1",
            role: "user",
            content: "hello",
            files: [
                {
                    filename: "a.pdf",
                    document_id: "d1",
                    version_id: "v2",
                    version_number: 2,
                },
            ],
            skill: { id: "w1", title: "NDA review" },
        });
        // Non-string user content degrades to an empty string.
        expect(messages[1].content).toBe("");
    });

    it("joins assistant content events into content and preserves events", async () => {
        const events: AssistantEvent[] = [
            { type: "reasoning", text: "thinking" },
            { type: "content", text: "Part one. " },
            { type: "doc_read", filename: "a.pdf" },
            { type: "content", text: "Part two." },
        ];
        fetchMock.mockResolvedValue(
            jsonResponse({
                chat,
                messages: [
                    {
                        id: "m1",
                        chat_id: "c1",
                        role: "assistant",
                        content: events,
                        citations: [{ ref: 1 }],
                        created_at: "2026-01-01",
                    },
                ],
            }),
        );

        const { messages } = await getChat("c1");

        expect(messages[0].content).toBe("Part one. Part two.");
        expect(messages[0].events).toEqual(events);
        expect(messages[0].citations).toEqual([{ ref: 1 }]);
    });

    it("maps a legacy string assistant body to empty content without events", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                chat,
                messages: [
                    {
                        id: "m1",
                        chat_id: "c1",
                        role: "assistant",
                        content: "plain string",
                        created_at: "2026-01-01",
                    },
                ],
            }),
        );

        const { messages } = await getChat("c1");

        expect(messages[0].content).toBe("");
        expect(messages[0].events).toBeUndefined();
    });
});

describe("getChat active turn", () => {
    const chat: Chat = {
        id: "c1",
        project_id: null,
        user_id: "u1",
        title: "T",
        created_at: "2026-01-01",
    };

    it("passes through the turn the server is still generating", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                chat,
                messages: [],
                active_turn: { id: "t1", seq: 4, assistant_message_id: "m9" },
            }),
        );
        const detail = await getChat("c1");
        expect(detail.active_turn).toEqual({ id: "t1", seq: 4, assistant_message_id: "m9" });
    });

    it("is null when the server reports none, or predates the field", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ chat, messages: [] }));
        expect((await getChat("c1")).active_turn).toBeNull();
        fetchMock.mockResolvedValue(jsonResponse({ chat, messages: [], active_turn: null }));
        expect((await getChat("c1")).active_turn).toBeNull();
    });
});

describe("mapTRMessages", () => {
    it("maps user and assistant rows including annotations", () => {
        const events: AssistantEvent[] = [{ type: "content", text: "Answer" }];
        const mapped = mapTRMessages([
            {
                id: "m1",
                chat_id: "c1",
                role: "user",
                content: "question",
                created_at: "2026-01-01",
            },
            {
                id: "m2",
                chat_id: "c1",
                role: "assistant",
                content: events,
                annotations: [
                    {
                        type: "tabular_citation",
                        ref: 1,
                        col_index: 0,
                        row_index: 2,
                        col_name: "Term",
                        doc_name: "a.pdf",
                        quote: "12 months",
                    },
                ],
                created_at: "2026-01-01",
            },
        ]);

        expect(mapped).toEqual([
            { role: "user", content: "question" },
            {
                role: "assistant",
                content: "Answer",
                events,
                annotations: [
                    {
                        type: "tabular_citation",
                        ref: 1,
                        col_index: 0,
                        row_index: 2,
                        col_name: "Term",
                        doc_name: "a.pdf",
                        quote: "12 months",
                    },
                ],
            },
        ]);
    });

    it("degrades non-array assistant content to an empty string", () => {
        const mapped = mapTRMessages([
            {
                id: "m1",
                chat_id: "c1",
                role: "assistant",
                content: "legacy",
                created_at: "2026-01-01",
            },
        ]);
        expect(mapped[0]).toEqual({
            role: "assistant",
            content: "",
            events: undefined,
            annotations: undefined,
        });
    });
});

// ---------------------------------------------------------------------------
// Streaming endpoints. These are the frontend half of the SSE contract: the
// backend answers these POSTs with `data: <json>\n\n` server-sent-event lines,
// and these functions must hand the raw streaming Response through untouched
// so the consumer (useAssistantChat and the tabular loops) can parse it
// incrementally. Parsing itself is covered in
// src/app/hooks/useAssistantChat.sse.test.ts.
// ---------------------------------------------------------------------------

describe("API transport cancellation", () => {
    it("reports an unexpected AbortError when no caller cancelled", async () => {
        const error = new DOMException("The operation was aborted", "AbortError");
        fetchMock.mockRejectedValueOnce(error);

        await expect(streamChat({ messages: [] })).rejects.toBe(error);

        expect(reportNetworkFailure).toHaveBeenCalledWith(error, expect.objectContaining({ operation: "chat.turn" }));
    });

    it.each([new Error("User stopped the response"), "navigation", null])(
        "preserves a custom signal cancellation reason: %s",
        async (reason) => {
            const controller = new AbortController();
            fetchMock.mockImplementationOnce(async () => {
                controller.abort(reason);
                throw controller.signal.reason;
            });

            await expect(streamChat({
                messages: [],
                signal: controller.signal,
            })).rejects.toBe(reason);

            expect(reportNetworkFailure).not.toHaveBeenCalled();
        },
    );

    it("still reports a network failure when the signal is active", async () => {
        const controller = new AbortController();
        const error = new TypeError("Failed to fetch");
        fetchMock.mockRejectedValueOnce(error);

        await expect(streamChat({
            messages: [],
            signal: controller.signal,
        })).rejects.toBe(error);

        expect(reportNetworkFailure).toHaveBeenCalledExactlyOnceWith(error, {
            method: "POST",
            url: "/api/chat",
            operation: "chat.turn",
        });
    });
});

describe("streamChat", () => {
    it.each(["unavailable", "empty"])("still sends the chat when the browser time zone is %s", async (mode) => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const formatter = Intl.DateTimeFormat();
        const options = formatter.resolvedOptions();
        const spy = vi.spyOn(Intl, "DateTimeFormat");
        if (mode === "unavailable") {
            spy.mockImplementation(() => { throw new Error("Intl unavailable"); });
        } else {
            vi.spyOn(formatter, "resolvedOptions").mockReturnValue({ ...options, timeZone: "" });
            spy.mockReturnValue(formatter);
        }
        try {
            await streamChat({ messages: [{ role: "user", content: "Hello" }] });
            expect(JSON.parse(lastFetchCall().init.body as string)).not.toHaveProperty("time_zone");
            expect(JSON.parse(lastFetchCall().init.body as string).messages).toEqual([{ role: "user", content: "Hello" }]);
        } finally {
            vi.restoreAllMocks();
        }
    });
    it("POSTs with the SSE accept header and forwards the signal outside the body", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();

        await streamChat({
            messages: [{ role: "user", content: "hi" }],
            chat_id: "c1",
            model: "gemini-3-flash-preview",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/chat");
        expect(init.method).toBe("POST");
        expect(init.headers).toMatchObject({
            "Content-Type": "application/json",
            Accept: "text/event-stream",
        });
        expect(init.signal).toBe(controller.signal);
        // The abort signal must not leak into the JSON payload.
        expect(JSON.parse(init.body as string)).toEqual({
            messages: [{ role: "user", content: "hi" }],
            chat_id: "c1",
            model: "gemini-3-flash-preview",
            time_zone: BROWSER_TIME_ZONE,
        });
    });

    it("returns the streaming Response body unconsumed", async () => {
        const chunks = [
            'data: {"type":"content_delta","text":"Hel',
            'lo"}\n\n',
        ];
        fetchMock.mockResolvedValue(streamResponse(chunks));

        const response = await streamChat({
            messages: [{ role: "user", content: "hi" }],
        });

        expect(response.bodyUsed).toBe(false);
        expect(await readAll(response)).toBe(chunks.join(""));
    });
});

describe("streamChatTurn / stopChatTurn (server-owned turns)", () => {
    it("GETs the turn's stream from a sequence number with the SSE accept header", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();
        await streamChatTurn({
            chatId: "c1",
            turnId: "t1",
            from: 7,
            signal: controller.signal,
        });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/chat/c1/turn/t1/stream?from=7");
        expect(init.method ?? "GET").toBe("GET");
        expect(init.headers).toMatchObject({ Accept: "text/event-stream" });
        expect(init.signal).toBe(controller.signal);
    });

    it("defaults to replaying the whole turn", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        await streamChatTurn({ chatId: "c1", turnId: "t1" });
        expect(lastFetchCall().url).toBe("/api/chat/c1/turn/t1/stream?from=1");
    });

    it("POSTs the stop and returns the server's verdict", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ stopped: true, finished: false }),
        );
        await expect(stopChatTurn("c1", "t1")).resolves.toEqual({
            stopped: true,
            finished: false,
        });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/chat/c1/turn/t1/stop");
        expect(init.method).toBe("POST");
    });
});

describe("streamProjectChat", () => {
    it("targets the project chat route and strips projectId/signal from the body", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();

        await streamProjectChat({
            projectId: "p1",
            messages: [{ role: "user", content: "hi" }],
            displayed_doc: { filename: "a.pdf", document_id: "d1" },
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/projects/p1/chat");
        expect(init.signal).toBe(controller.signal);
        expect(JSON.parse(init.body as string)).toEqual({
            messages: [{ role: "user", content: "hi" }],
            displayed_doc: { filename: "a.pdf", document_id: "d1" },
            time_zone: BROWSER_TIME_ZONE,
        });
    });
});

describe("streamTabularChat", () => {
    it("maps independent chat settings and context into the payload", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));

        await streamTabularChat(
            "r1",
            [{ role: "user", content: "summarize" }],
            null,
            undefined,
            { reviewTitle: "Leases", projectName: null },
            "openai-gpt-5.2",
            "low",
        );

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/chat");
        expect(JSON.parse(init.body as string)).toEqual({
            messages: [{ role: "user", content: "summarize" }],
            review_title: "Leases",
            model: "openai-gpt-5.2",
            reasoning: "low",
            time_zone: BROWSER_TIME_ZONE,
        });
    });
});

describe("streamTabularGeneration", () => {
    it("POSTs to the generate route with auth and an abort signal", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();

        await streamTabularGeneration(
            "r1",
            "2026-08-22T10:00:00.000Z",
            controller.signal,
        );

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/generate");
        expect(init.method).toBe("POST");
        expect(init.headers).toEqual({
            "Content-Type": "application/json",
        });
        expect(JSON.parse(init.body as string)).toEqual({
            expected_updated_at: "2026-08-22T10:00:00.000Z",
        });
        expect(init.signal).toBe(controller.signal);
    });

    it("tells the app's other tabs once the run is accepted, not when it is refused", async () => {
        // A second channel of the same name stands in for another tab.
        const otherTab = new BroadcastChannel("mike:changes");
        const heard: unknown[] = [];
        otherTab.onmessage = (event) => heard.push(event.data);
        const delivered = () => new Promise((resolve) => setTimeout(resolve, 50));
        try {
            fetchMock.mockResolvedValue(
                jsonResponse({ code: "generation_running" }, { status: 409 }),
            );
            await streamTabularGeneration("r1", "2026-08-22T10:00:00.000Z");
            await delivered();
            expect(heard).toEqual([]);

            fetchMock.mockResolvedValue(streamResponse([]));
            await streamTabularGeneration("r1", "2026-08-22T10:00:00.000Z");
            await delivered();
            expect(heard).toEqual([{ topic: "tabular-review" }]);
        } finally {
            otherTab.close();
        }
    });
});

describe("streamTabularGenerationResume", () => {
    it("GETs the resumable stream view (no body, no lease taken)", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();

        await streamTabularGenerationResume("r1", controller.signal);

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/generate/stream");
        // A GET with no expected_updated_at: resuming observes a run, it never
        // starts one, so it cannot 409 review_running/review_stale.
        expect(init.method).toBeUndefined();
        expect(init.body).toBeUndefined();
        expect(init.signal).toBe(controller.signal);
    });

    it("passes no signal when the caller has none to forward", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));

        await streamTabularGenerationResume("r1");

        expect(lastFetchCall().init.signal).toBeUndefined();
    });

    it("resumes from a sequence number when the client has already seen frames", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));

        await streamTabularGenerationResume("r1", undefined, 12);

        expect(lastFetchCall().url).toBe(
            "/api/tabular-review/r1/generate/stream?from=12",
        );
    });
});

describe("streamTabularChatTurn / stopTabularChatTurn (server-owned review chat)", () => {
    it("GETs the turn's stream from a sequence number with the SSE accept header", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));
        const controller = new AbortController();

        await streamTabularChatTurn({
            reviewId: "r1",
            chatId: "c1",
            turnId: "t1",
            from: 7,
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/tabular-review/r1/chats/c1/turn/t1/stream?from=7",
        );
        expect(init.method ?? "GET").toBe("GET");
        expect(init.headers).toMatchObject({ Accept: "text/event-stream" });
        expect(init.signal).toBe(controller.signal);
    });

    it("defaults to replaying the whole turn", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));

        await streamTabularChatTurn({
            reviewId: "r1",
            chatId: "c1",
            turnId: "t1",
        });

        expect(lastFetchCall().url).toBe(
            "/api/tabular-review/r1/chats/c1/turn/t1/stream?from=1",
        );
    });

    it("POSTs the stop and returns the server's verdict", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ stopped: true, finished: false }),
        );

        await expect(stopTabularChatTurn("r1", "c1", "t1")).resolves.toEqual({
            stopped: true,
            finished: false,
        });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/chats/c1/turn/t1/stop");
        expect(init.method).toBe("POST");
    });
});

describe("stopTabularGeneration", () => {
    it("POSTs the stop and returns the server's verdict", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ stopped: true, finished: false }),
        );

        await expect(stopTabularGeneration("r1")).resolves.toEqual({
            stopped: true,
            finished: false,
        });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/generate/stop");
        expect(init.method).toBe("POST");
    });
});

// ---------------------------------------------------------------------------
// Tabular review listing. This is the query-building half of the paginated
// review list (PR #263 db-pagination + PR #274 folder grouping): the backend
// scopes, sorts, and pages entirely off these params, so a silently dropped
// or misnamed param means the UI shows the wrong rows, not an error.
// ---------------------------------------------------------------------------

describe("listTabularReviews", () => {
    it("requests the bare collection when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listTabularReviews();

        const { url, init } = lastFetchCall();
        // No stray "?" — the backend treats /tabular-review and
        // /tabular-review? the same, but the cache key would differ.
        expect(url).toBe("/api/tabular-review");
        expect(init.signal).toBeUndefined();
    });

    it("serializes every pagination knob and forwards the abort signal", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));
        const controller = new AbortController();

        await listTabularReviews("p1", {
            limit: 25,
            offset: 50,
            search: "lease agreements",
            sortKey: "updated_at",
            sortDirection: "desc",
            scope: "standalone",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/tabular-review" +
                "?project_id=p1&limit=25&offset=50&search=lease+agreements" +
                "&sort_key=updated_at&sort_direction=desc&scope=standalone",
        );
        // The signal lets the list screen cancel a stale page when the user
        // types a new search before the previous one resolves.
        expect(init.signal).toBe(controller.signal);
    });

    it('omits the scope param for "all" — the backend default', async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listTabularReviews(undefined, { scope: "all", limit: 10 });

        expect(lastFetchCall().url).toBe("/api/tabular-review?limit=10");
    });

    it("filters a list and its select-all ids by creator", async () => {
        fetchMock.mockImplementation(async () => jsonResponse([]));

        await listTabularReviews("p1", { ownerUserId: "u2" });
        expect(lastFetchCall().url).toBe(
            "/api/tabular-review?project_id=p1&owner_user_id=u2",
        );
        await listTabularReviewIds("p1", { ownerUserId: "u2" });
        expect(lastFetchCall().url).toBe(
            "/api/tabular-review/ids?project_id=p1&owner_user_id=u2",
        );
        await listProjectReviewCreators("p1");
        expect(lastFetchCall().url).toBe(
            "/api/tabular-review/creators?project_id=p1",
        );
    });
});

describe("listTabularReviewIds", () => {
    it("requests the bare id list when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listTabularReviewIds();

        expect(lastFetchCall().url).toBe("/api/tabular-review/ids");
    });

    it("scopes ids by project, search, and scope so select-all matches the visible filter", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse([{ id: "r1", user_id: "u1" }]),
        );
        const controller = new AbortController();

        const ids = await listTabularReviewIds("p1", {
            search: "nda",
            scope: "in-project",
            signal: controller.signal,
        });

        expect(ids).toEqual([{ id: "r1", user_id: "u1" }]);
        const { url, init } = lastFetchCall();
        // Select-all-then-delete deletes whatever this returns; if the query
        // here is broader than the list query, users delete unseen reviews.
        expect(url).toBe(
            "/api/tabular-review/ids?project_id=p1&search=nda&scope=in-project",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it('omits the scope param for "all"', async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listTabularReviewIds(undefined, { scope: "all" });

        expect(lastFetchCall().url).toBe("/api/tabular-review/ids");
    });
});

describe("listProjectsPage", () => {
    it("requests the bare collection when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectsPage();

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/projects");
        expect(init.signal).toBeUndefined();
    });

    it("serializes every pagination knob and forwards the abort signal", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));
        const controller = new AbortController();

        await listProjectsPage({
            limit: 30,
            offset: 60,
            search: "acquisitions",
            sortKey: "files",
            sortDirection: "desc",
            scope: "mine",
            practice: "Litigation",
            ownerUserId: "user-2",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/projects" +
                "?limit=30&offset=60&search=acquisitions" +
                "&sort_key=files&sort_direction=desc&scope=mine" +
                "&practice=Litigation&owner_user_id=user-2",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it('omits the scope param for "all" — the backend default', async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectsPage({ scope: "all", limit: 10 });

        expect(lastFetchCall().url).toBe("/api/projects?limit=10");
    });

    it("serializes the project visibility scopes", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectsPage({ scope: "collaborative", limit: 10 });
        expect(lastFetchCall().url).toBe(
            "/api/projects?limit=10&scope=collaborative",
        );

        fetchMock.mockResolvedValue(jsonResponse([]));
        await listProjectsPage({ scope: "private", limit: 10 });
        expect(lastFetchCall().url).toBe(
            "/api/projects?limit=10&scope=private",
        );
    });
});

describe("listProjectSummaries", () => {
    it("uses the projects collection with the summary view", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectSummaries({ limit: 11, offset: 10 });

        expect(lastFetchCall().url).toBe(
            "/api/projects?limit=11&offset=10&view=summary",
        );
    });

    it("omits pagination parameters when they are not requested", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectSummaries();

        expect(lastFetchCall().url).toBe("/api/projects?view=summary");
    });
});

describe("searchProjectDirectory", () => {
    it("uses the projects collection directory-search view", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));
        const controller = new AbortController();

        await searchProjectDirectory({
            search: "agreement",
            limit: 51,
            offset: 10,
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/projects?view=directory-search&search=agreement&limit=51&offset=10",
        );
        expect(init.signal).toBe(controller.signal);
    });
});

describe("getProjectDirectoryLevel", () => {
    it("serializes a folder level, pagination, and abort signal", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                documents: [],
                folders: [],
                documentsHasMore: false,
            }),
        );
        const controller = new AbortController();

        await getProjectDirectoryLevel("p1", {
            parentFolderId: "folder-1",
            limit: 50,
            offset: 100,
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/projects/p1/directory?parent_folder_id=folder-1&limit=50&offset=100",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it("requests the root level without optional query parameters", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                documents: [],
                folders: [],
                documentsHasMore: false,
            }),
        );

        await getProjectDirectoryLevel("p1");

        expect(lastFetchCall().url).toBe("/api/projects/p1/directory");
    });
});

describe("listProjectIds", () => {
    it("requests the bare id list when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectIds();

        expect(lastFetchCall().url).toBe("/api/projects/ids");
    });

    it("scopes ids by search, scope, practice, and owner so select-all matches the visible filter", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse([{ id: "p1", user_id: "u1" }]),
        );
        const controller = new AbortController();

        const ids = await listProjectIds({
            search: "nda",
            scope: "mine",
            practice: "Litigation",
            ownerUserId: "user-2",
            signal: controller.signal,
        });

        expect(ids).toEqual([{ id: "p1", user_id: "u1" }]);
        const { url, init } = lastFetchCall();
        // Select-all-then-delete deletes whatever this returns; if the query
        // here is broader than the list query, users delete unseen projects.
        expect(url).toBe(
            "/api/projects/ids?search=nda&scope=mine" +
                "&practice=Litigation&owner_user_id=user-2",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it('omits the scope param for "all"', async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listProjectIds({ scope: "all" });

        expect(lastFetchCall().url).toBe("/api/projects/ids");
    });
});

describe("getProjectFilterOptions", () => {
    it("loads lightweight project facets and forwards cancellation", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ practices: ["Litigation"], owners: [] }),
        );
        const controller = new AbortController();

        await getProjectFilterOptions(controller.signal);

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/projects/filter-options");
        expect(init.signal).toBe(controller.signal);
    });
});

describe("listSkills", () => {
    it("sends only the type param, never a pagination knob", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkills("assistant");

        expect(lastFetchCall().url).toBe("/api/skills?type=assistant");
    });

    it("requests the unfiltered collection when type is omitted", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkills();

        expect(lastFetchCall().url).toBe("/api/skills");
    });
});

describe("listSkillsPage", () => {
    it("requests the bare collection when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkillsPage();

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/skills");
        expect(init.signal).toBeUndefined();
    });

    it("serializes every pagination knob and forwards the abort signal", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));
        const controller = new AbortController();

        await listSkillsPage({
            limit: 30,
            offset: 60,
            search: "nda",
            sortKey: "name",
            sortDirection: "desc",
            scope: "owned",
            type: "assistant",
            practice: "Litigation",
            language: "English",
            jurisdiction: "NSW",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/skills" +
                "?type=assistant&limit=30&offset=60&search=nda" +
                "&sort_key=name&sort_direction=desc&scope=owned" +
                "&practice=Litigation&language=English&jurisdiction=NSW",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it('omits the scope param for "all" — the backend default', async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkillsPage({ scope: "all", limit: 10 });

        expect(lastFetchCall().url).toBe("/api/skills?limit=10");
    });
});

describe("listSkillIds", () => {
    it("requests the bare id list when no filters are given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkillIds();

        expect(lastFetchCall().url).toBe("/api/skills/ids");
    });

    it("scopes ids by every active filter so select-all matches the visible list", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse([{ id: "w1", user_id: "u1" }]),
        );

        const ids = await listSkillIds({
            search: "nda",
            scope: "owned",
            type: "tabular",
            practice: "Litigation",
            language: "English",
            jurisdiction: "NSW",
        });

        expect(ids).toEqual([{ id: "w1", user_id: "u1" }]);
        expect(lastFetchCall().url).toBe(
            "/api/skills/ids?type=tabular&search=nda" +
                "&scope=owned&practice=Litigation&language=English&jurisdiction=NSW",
        );
    });
});

describe("listSystemSkills", () => {
    it("requests the unfiltered system list when no type is given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSystemSkills();

        expect(lastFetchCall().url).toBe("/api/skills/system");
    });

    it("appends the type filter when given", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSystemSkills("tabular");

        expect(lastFetchCall().url).toBe("/api/skills/system?type=tabular");
    });
});

describe("getSkillFilterOptions", () => {
    it("scopes skill facets by type and ownership", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ practices: [], languages: [], jurisdictions: [] }),
        );
        const controller = new AbortController();

        await getSkillFilterOptions({
            type: "assistant",
            scope: "shared",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/skills/filter-options?type=assistant&scope=shared",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it("requests unfiltered facets when options are omitted", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ practices: [], languages: [], jurisdictions: [] }),
        );

        await getSkillFilterOptions();

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/skills/filter-options");
        expect(init.signal).toBeUndefined();
    });
});

describe("Library search", () => {
    it("sends every server-side query option and returns flat results", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ documents: [{ id: "d1" }], documentsHasMore: true }),
        );
        const controller = new AbortController();

        const result = await searchLibraryDocuments("templates", {
            limit: 50,
            offset: 100,
            search: "agreement",
            fileType: "docx",
            sortKey: "updated",
            sortDirection: "desc",
            signal: controller.signal,
        });

        expect(result.documentsHasMore).toBe(true);
        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/library/templates?view=search&limit=50&offset=100" +
                "&search=agreement&file_type=docx&sort_key=updated&sort_direction=desc",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it("supports a search view with no optional filters", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ documents: [], documentsHasMore: false }),
        );

        await searchLibraryDocuments("files", {});

        expect(lastFetchCall().url).toBe("/api/library/files?view=search");
    });

    it("loads multiple open directory levels in one request", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ levels: [] }));

        await getLibraryLevels("templates", [
            { parentId: null, limit: 50 },
            { parentId: "folder-1", limit: 100 },
        ]);

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/library/templates/levels");
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body as string)).toEqual({
            levels: [
                { parentId: null, limit: 50 },
                { parentId: "folder-1", limit: 100 },
            ],
        });
    });

    it("loads another page of one Library folder", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({
                documents: [],
                folders: [],
                documentsHasMore: false,
            }),
        );

        await getLibraryFolderChildren("files", "folder-1", { offset: 50 });

        expect(lastFetchCall().url).toBe(
            "/api/library/files?parent_folder_id=folder-1&offset=50",
        );
    });

    it("loads filtered Library IDs and forwards the abort signal", async () => {
        fetchMock.mockResolvedValue(jsonResponse(["d1"]));
        const controller = new AbortController();

        await listLibraryDocumentIds("templates", {
            search: "agreement",
            fileType: "docx",
            signal: controller.signal,
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe(
            "/api/library/templates/ids?search=agreement&file_type=docx",
        );
        expect(init.signal).toBe(controller.signal);
    });

    it("loads all Library IDs without optional filters", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listLibraryDocumentIds("files");

        expect(lastFetchCall().url).toBe("/api/library/files/ids");
    });

    it("bulk deletes Library documents", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ deletedIds: ["d1", "d2"] }));

        const result = await bulkDeleteLibraryDocuments("files", ["d1", "d2"]);

        const { url, init } = lastFetchCall();
        expect(result).toEqual({ deletedIds: ["d1", "d2"] });
        expect(url).toBe("/api/library/files/documents/bulk-delete");
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body as string)).toEqual({ ids: ["d1", "d2"] });
    });

    it("loads the complete file-type facet list", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ fileTypes: ["docx", "pdf"] }),
        );

        await getLibraryFilterOptions("files");

        expect(lastFetchCall().url).toBe("/api/library/files/filter-options");
    });

    // The library is per workspace: a call that names one carries it on the
    // query string, after whatever else the call asks for.
    it("names the workspace on every library call that is given one", async () => {
        const scope = { kind: "files" as const, workspace: "org-1" };
        fetchMock.mockImplementation(async () =>
            jsonResponse({ fileTypes: [], documents: [], folders: [] }),
        );

        await getLibraryFilterOptions(scope);
        expect(lastFetchCall().url).toBe(
            "/api/library/files/filter-options?workspace=org-1",
        );
        await getLibrary(scope, { limit: 50 });
        expect(lastFetchCall().url).toBe(
            "/api/library/files?limit=50&workspace=org-1",
        );
        await searchLibraryDocuments(scope, { search: "nda" });
        expect(lastFetchCall().url).toBe(
            "/api/library/files?view=search&search=nda&workspace=org-1",
        );
        await getLibrary({ kind: "templates", workspace: "personal" });
        expect(lastFetchCall().url).toBe(
            "/api/library/templates?workspace=personal",
        );
    });

    it("names no workspace for a bare kind, or a scope without one", async () => {
        fetchMock.mockImplementation(async () =>
            jsonResponse({ documents: [], folders: [] }),
        );
        await getLibrary("files");
        expect(lastFetchCall().url).toBe("/api/library/files");
        await getLibrary({ kind: "files" });
        expect(lastFetchCall().url).toBe("/api/library/files");
    });
});

describe("tabular review CRUD", () => {
    it("requests the sidebar's status fields and polls only the named reviews", async () => {
        fetchMock.mockImplementation(async () => jsonResponse([]));
        await listTabularReviews(undefined, { workspace: "personal", sortKey: "updated", sortDirection: "desc", includeStatus: true });
        const url = new URL(lastFetchCall().url, "http://localhost");
        expect(url.searchParams.get("include")).toBe("status");
        expect(url.searchParams.get("workspace")).toBe("personal");
        expect(url.searchParams.get("sort_key")).toBe("updated");
        const controller = new AbortController();
        await getTabularReviewHistoryStatuses(["r1", "r2"], controller.signal);
        expect(lastFetchCall().url).toBe("/api/tabular-review/history-status?ids=r1%2Cr2");
        expect(lastFetchCall().init.signal).toBe(controller.signal);
    });

    it("refreshes review history after successful writes, but not a refused write", async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeTabularReviewChanges(listener);
        try {
            fetchMock.mockImplementation(async () => jsonResponse({ id: "r1" }));
            await createTabularReview({ document_ids: [], columns_config: [], model: "test-model" });
            await updateTabularReview("r1", { title: "Renamed" });
            await deleteTabularReview("r1");
            await clearTabularCells("r1", ["row-1"]);
            await regenerateTabularCell("r1", "row-1", 0);
            expect(listener).toHaveBeenCalledTimes(5);
            fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "Forbidden" }, { status: 403 }));
            await expect(updateTabularReview("r1", { title: "Refused" })).rejects.toThrow();
            expect(listener).toHaveBeenCalledTimes(5);
        } finally { unsubscribe(); }
    });

    it("refreshes project lists after successful project writes, but not a refused one", async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeProjectChanges(listener);
        try {
            fetchMock.mockImplementation(async () => jsonResponse({ id: "p1" }));
            await createProject("Matter");
            await updateProject("p1", { name: "Renamed" });
            await deleteProject("p1");
            await deleteAllProjects();
            expect(listener).toHaveBeenCalledTimes(4);
            fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "Forbidden" }, { status: 403 }));
            await expect(updateProject("p1", { name: "Refused" })).rejects.toThrow();
            expect(listener).toHaveBeenCalledTimes(4);
        } finally { unsubscribe(); }
    });

    it("createTabularReview posts the folder grouping mode through unchanged", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ id: "r1" }));

        await createTabularReview({
            title: "Leases",
            document_ids: ["d1", "d2"],
            columns_config: [{ index: 0, name: "Term", prompt: "Find term" }],
            project_id: "p1",
            document_grouping: "folder",
            model: "gpt-5.6-terra",
        });

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review");
        expect(init.method).toBe("POST");
        expect(JSON.parse(init.body as string)).toEqual({
            title: "Leases",
            document_ids: ["d1", "d2"],
            columns_config: [{ index: 0, name: "Term", prompt: "Find term" }],
            project_id: "p1",
            document_grouping: "folder",
            model: "gpt-5.6-terra",
        });
    });

    it("updateTabularReview PATCHes partial payloads without inventing fields", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ id: "r1" }));

        await updateTabularReview("r1", { document_grouping: "document" });

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1");
        expect(init.method).toBe("PATCH");
        expect(JSON.parse(init.body as string)).toEqual({
            document_grouping: "document",
        });
    });

    it("deleteTabularReview issues DELETE on the review resource", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await deleteTabularReview("r1");

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1");
        expect(init.method).toBe("DELETE");
    });

    it("generateTabularColumnPrompt forwards title and optional hints", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ prompt: "p", source: "preset" }),
        );

        const result = await generateTabularColumnPrompt("Termination", {
            format: "date",
            documentName: "lease.pdf",
            tags: ["real-estate"],
            workspace: "org-1",
        });

        expect(result.source).toBe("preset");
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/prompt");
        expect(JSON.parse(init.body as string)).toEqual({
            title: "Termination",
            format: "date",
            documentName: "lease.pdf",
            tags: ["real-estate"],
            workspace: "org-1",
        });
    });
});

describe("tabular review chats", () => {
    it("round-trips tabular chat selection keys", () => {
        const key = tabularChatSelectionKey("r1", "c1");
        expect(parseTabularChatSelectionKey(key)).toEqual({
            reviewId: "r1",
            chatId: "c1",
        });
        expect(parseTabularChatSelectionKey("ordinary-chat-id")).toBeNull();
        expect(
            parseTabularChatSelectionKey("tabular-review-chat:r1:"),
        ).toBeNull();
    });

    it("rejects prefixed keys missing either half", () => {
        // A prefixed key must carry both a review id and a chat id: an empty
        // review id puts the separator first, an empty chat id puts it last,
        // and both must parse to null rather than a half-empty selection.
        expect(
            parseTabularChatSelectionKey(tabularChatSelectionKey("", "c1")),
        ).toBeNull();
        expect(
            parseTabularChatSelectionKey(tabularChatSelectionKey("r1", "")),
        ).toBeNull();
    });

    it("lists chats and fetches messages from the nested routes", async () => {
        fetchMock.mockImplementation(() => Promise.resolve(jsonResponse([])));

        await getTabularChats("r1");
        expect(lastFetchCall().url).toBe("/api/tabular-review/r1/chats");

        await getTabularChatMessages("r1", "c1");
        expect(lastFetchCall().url).toBe(
            "/api/tabular-review/r1/chats/c1/messages",
        );
    });

    it("renames via PATCH and deletes via DELETE on the chat resource", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await renameTabularChat("r1", "c1", "New title");
        let { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/chats/c1");
        expect(init.method).toBe("PATCH");
        expect(JSON.parse(init.body as string)).toEqual({ title: "New title" });

        await deleteTabularChat("r1", "c1");
        ({ url, init } = lastFetchCall());
        expect(url).toBe("/api/tabular-review/r1/chats/c1");
        expect(init.method).toBe("DELETE");
    });

    it("persists tabular chat model and reasoning selections", async () => {
        fetchMock.mockImplementation(() =>
            Promise.resolve(
                jsonResponse({
                    id: "c1",
                    title: null,
                    model: "openai-gpt-5.2",
                    reasoning_level: "medium",
                }),
            ),
        );

        await updateTabularChatModel("r1", "c1", "openai-gpt-5.2");
        let { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/chats/c1");
        expect(init.keepalive).toBe(true);
        expect(JSON.parse(init.body as string)).toEqual({
            model: "openai-gpt-5.2",
        });

        await updateTabularChatReasoningLevel("r1", "c1", "medium");
        ({ url, init } = lastFetchCall());
        expect(url).toBe("/api/tabular-review/r1/chats/c1");
        expect(init.keepalive).toBe(true);
        expect(JSON.parse(init.body as string)).toEqual({
            reasoningLevel: "medium",
        });
    });

    it("includes chat_id but omits absent context in streamTabularChat", async () => {
        fetchMock.mockResolvedValue(streamResponse([]));

        await streamTabularChat("r1", [{ role: "user", content: "q" }], "c9");

        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            messages: [{ role: "user", content: "q" }],
            chat_id: "c9",
            time_zone: BROWSER_TIME_ZONE,
        });
    });
});

describe("tabular cell operations", () => {
    it("regenerateTabularCell posts the row/column address with snake_case keys", async () => {
        fetchMock.mockResolvedValue(
            jsonResponse({ summary: "s", flag: "green", reasoning: "r" }),
        );

        const cell = await regenerateTabularCell("r1", "row-1", 2);

        expect(cell).toEqual({ summary: "s", flag: "green", reasoning: "r" });
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/regenerate-cell");
        expect(JSON.parse(init.body as string)).toEqual({
            row_id: "row-1",
            column_index: 2,
        });
    });

    it("clearTabularCells posts the row ids to clear", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await clearTabularCells("r1", ["row-1", "row-2"]);

        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/tabular-review/r1/clear-cells");
        expect(JSON.parse(init.body as string)).toEqual({
            row_ids: ["row-1", "row-2"],
        });
    });
});

describe("query and payload defaults", () => {
    it("getDocumentFile appends version_id only when a version is requested", async () => {
        expect(getDocumentFileUrl("d 1")).toBe(
            "/api/single-documents/d%201/file",
        );
        expect(getDocumentFileUrl("d 1", "v 1")).toBe(
            "/api/single-documents/d%201/file?version_id=v%201",
        );

        fetchMock
            .mockResolvedValueOnce(
                new Response("current", {
                    status: 200,
                    headers: {
                        "content-disposition":
                            'attachment; filename="current.docx"',
                    },
                }),
            )
            .mockResolvedValueOnce(
                new Response("selected", { status: 200 }),
            );

        const current = await getDocumentFile("d1");
        expect(lastFetchCall().url).toBe("/api/single-documents/d1/file");
        expect(current.filename).toBe("current.docx");
        expect(await current.blob.text()).toBe("current");

        const selected = await getDocumentFile("d 1", "v 1");
        expect(lastFetchCall().url).toBe(
            "/api/single-documents/d%201/file?version_id=v%201",
        );
        expect(selected.filename).toBeNull();
        expect(await selected.blob.text()).toBe("selected");
    });

    it("getDocumentUrl appends version_id only when a version is requested", async () => {
        fetchMock.mockImplementation(() =>
            Promise.resolve(
                jsonResponse({ url: "u", filename: "f", version_id: null }),
            ),
        );

        await getDocumentUrl("d1");
        expect(lastFetchCall().url).toBe("/api/single-documents/d1/url");

        await getDocumentUrl("d1", "v 1");
        expect(lastFetchCall().url).toBe(
            "/api/single-documents/d1/url?version_id=v%201",
        );
    });

    it("createChat defaults to an empty JSON object body", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ id: "c1" }));

        await createChat();
        expect(lastFetchCall().init.body).toBe("{}");
        fetchMock.mockResolvedValue(jsonResponse({ id: "c2" }));

        await createChat({ project_id: "p1" });
        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            project_id: "p1",
        });
    });

    it("listChats without options hits the bare /chat route", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listChats();

        expect(lastFetchCall().url).toBe("/api/chat");
    });

    it("folder creation defaults parent_folder_id to null, not undefined", async () => {
        fetchMock.mockImplementation(() =>
            Promise.resolve(jsonResponse({ id: "f1" })),
        );

        await createProjectFolder("p1", "Discovery");
        // null must survive JSON.stringify (undefined would drop the key and
        // the backend would reject the payload).
        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            name: "Discovery",
            parent_folder_id: null,
        });

        await createLibraryFolder("files", "Precedents", "parent-1");
        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            name: "Precedents",
            parent_folder_id: "parent-1",
        });

        await createLibraryFolder("files", "Root folder");
        expect(JSON.parse(lastFetchCall().init.body as string)).toEqual({
            name: "Root folder",
            parent_folder_id: null,
        });
    });

    it("resolves project and library upload paths with conflict choices", async () => {
        fetchMock.mockImplementation(() =>
            Promise.resolve(
                jsonResponse({
                    conflict: false,
                    folder_id: "f1",
                    resolved_name: "NDAs (2)",
                    folders: [],
                }),
            ),
        );

        await resolveProjectFolderPath("p1", ["NDAs"], null, "rename");
        let call = lastFetchCall();
        expect(call.url).toBe("/api/projects/p1/folder-paths/resolve");
        expect(JSON.parse(call.init.body as string)).toEqual({
            segments: ["NDAs"],
            base_folder_id: null,
            conflict_resolution: "rename",
        });

        await resolveLibraryFolderPath(
            "templates",
            ["Executed", "2026"],
            "parent-1",
            "reuse",
        );
        call = lastFetchCall();
        expect(call.url).toBe("/api/library/templates/folder-paths/resolve");
        expect(JSON.parse(call.init.body as string)).toEqual({
            segments: ["Executed", "2026"],
            base_folder_id: "parent-1",
            conflict_resolution: "reuse",
        });
    });

    it("downloadDocumentsZip synthesizes a message when the error body is empty", async () => {
        fetchMock.mockResolvedValue(new Response("", { status: 500 }));

        await expect(downloadDocumentsZip(["d1"])).rejects.toThrow(
            "Something went wrong. Please try again.",
        );
    });

    it("mapTRMessages degrades a null user body to an empty string", () => {
        const mapped = mapTRMessages([
            {
                id: "m1",
                chat_id: "c1",
                role: "user",
                content: null,
                created_at: "2026-01-01",
            },
        ]);
        expect(mapped).toEqual([{ role: "user", content: "" }]);
    });
});

// ---------------------------------------------------------------------------
// Skills. The slash-command menu (PR #280) is fed by listSkills, and
// hide/unhide controls which ones it offers — a wrong route here silently
// empties the menu rather than erroring.
// ---------------------------------------------------------------------------

describe("skill endpoints", () => {
    it("listSkills filters by type via the query string", async () => {
        fetchMock.mockResolvedValue(jsonResponse([]));

        await listSkills("assistant");

        expect(lastFetchCall().url).toBe("/api/skills?type=assistant");
    });

});

// ---------------------------------------------------------------------------
// Thin endpoint wrappers. Each is a one-liner over apiRequest, so the only
// things that can break are the route, the HTTP method, and the payload
// shape — a wrong route or a camelCase key that should be snake_case fails
// silently in TypeScript and only surfaces as a runtime 404/422. Assert
// exactly those three things for every wrapper.
// ---------------------------------------------------------------------------

describe("thin endpoint wrappers", () => {
    type WrapperCase = {
        name: string;
        call: () => Promise<unknown>;
        url: string;
        method?: string; // defaults to GET (fetch's default when unset)
        body?: unknown; // absent means the request must not carry a body
    };

    const cases: WrapperCase[] = [
        // Account & profile
        {
            name: "createProject",
            call: () =>
                createProject("Acme v. Zenith", "CM-42", "litigation"),
            url: "/projects",
            method: "POST",
            body: {
                name: "Acme v. Zenith",
                cm_number: "CM-42",
                practice: "litigation",
            },
        },
        {
            name: "createProject (with project memory disabled)",
            call: () =>
                createProject(
                    "No-memory matter",
                    undefined,
                    undefined,
                    undefined,
                    false,
                ),
            url: "/projects",
            method: "POST",
            body: { name: "No-memory matter", memory_enabled: false },
        },
        {
            name: "deleteAccount",
            call: () => deleteAccount(),
            url: "/user/account",
            method: "DELETE",
        },
        {
            name: "deleteAllProjects",
            call: () => deleteAllProjects(),
            url: "/user/projects",
            method: "DELETE",
        },
        {
            name: "deleteAllTabularReviews",
            call: () => deleteAllTabularReviews(),
            url: "/user/tabular-reviews",
            method: "DELETE",
        },
        {
            name: "deleteAllMemories",
            call: () => deleteAllMemories(),
            url: "/user/memories",
            method: "DELETE",
        },
        {
            name: "deleteAllChats in an organization workspace",
            call: () => deleteAllChats("org-1"),
            url: "/user/chats?workspace=org-1",
            method: "DELETE",
        },
        {
            name: "deleteAllProjects in Personal",
            call: () => deleteAllProjects("personal"),
            url: "/user/projects?workspace=personal",
            method: "DELETE",
        },
        {
            name: "deleteAllTabularReviews in an organization workspace",
            call: () => deleteAllTabularReviews("org-1"),
            url: "/user/tabular-reviews?workspace=org-1",
            method: "DELETE",
        },
        {
            name: "deleteAllMemories in an organization workspace",
            call: () => deleteAllMemories("org-1"),
            url: "/user/memories?workspace=org-1",
            method: "DELETE",
        },
        {
            name: "deleteAllLibrary",
            call: () => deleteAllLibrary(),
            url: "/user/library",
            method: "DELETE",
        },
        {
            name: "deleteAllPlaybooks in an organization workspace",
            call: () => deleteAllPlaybooks("org-1"),
            url: "/user/playbooks?workspace=org-1",
            method: "DELETE",
        },
        {
            name: "deleteAllSkills in Personal",
            call: () => deleteAllSkills("personal"),
            url: "/user/skills?workspace=personal",
            method: "DELETE",
        },
        {
            name: "deleteAllData in an organization workspace",
            call: () => deleteAllData("org-1"),
            url: "/user/data?workspace=org-1",
            method: "DELETE",
        },
        {
            name: "setOrgMemberDataPolicy",
            call: () =>
                setOrgMemberDataPolicy("org-1", {
                    allow_member_exports: true,
                    allow_member_deletes: false,
                }),
            url: "/orgs/org-1/member-data-policy",
            method: "PUT",
            body: { allow_member_exports: true, allow_member_deletes: false },
        },
        {
            name: "getUserMemory",
            call: () => getUserMemory(),
            url: "/user/memory",
        },
        {
            name: "updateUserMemory",
            call: () => updateUserMemory("# Preferences", 3),
            url: "/user/memory",
            method: "PUT",
            body: { content: "# Preferences", expected_revision: 3 },
        },
        {
            name: "getCustomInstructions",
            call: () => getCustomInstructions(),
            url: "/user/custom-instructions",
        },
        {
            name: "updateCustomInstructions",
            call: () => updateCustomInstructions("Use British spelling."),
            url: "/user/custom-instructions",
            method: "PUT",
            body: { content: "Use British spelling." },
        },
        {
            name: "getResponseStyle",
            call: () => getResponseStyle(),
            url: "/user/response-style",
        },
        {
            name: "updateResponseStyle",
            call: () => updateResponseStyle({ verbosity: "concise" }),
            url: "/user/response-style",
            method: "PUT",
            body: { verbosity: "concise" },
        },
        {
            name: "getWebSearchSettings",
            call: () => getWebSearchSettings(),
            url: "/user/web-search",
        },
        {
            name: "updateWebSearchSettings",
            call: () => updateWebSearchSettings({ enabled: true }),
            url: "/user/web-search",
            method: "PUT",
            body: { enabled: true },
        },
        {
            name: "setUserMemoryEnabled",
            call: () => setUserMemoryEnabled(false),
            url: "/user/memory/settings",
            method: "PATCH",
            body: { enabled: false },
        },
        {
            name: "getProjectMemory",
            call: () => getProjectMemory("project/1"),
            url: "/projects/project%2F1/memory",
        },
        {
            name: "updateProjectMemory",
            call: () => updateProjectMemory("project/1", "# Matter", 7),
            url: "/projects/project%2F1/memory",
            method: "PUT",
            body: { content: "# Matter", expected_revision: 7 },
        },
        {
            name: "setProjectMemoryEnabled",
            call: () => setProjectMemoryEnabled("project/1", false),
            url: "/projects/project%2F1/memory/settings",
            method: "PATCH",
            body: { enabled: false },
        },
        {
            name: "updateUserProfile",
            call: () =>
                updateUserProfile({ displayName: "Amal", titleModel: "m1" }),
            url: "/user/profile",
            method: "PATCH",
            body: { displayName: "Amal", titleModel: "m1" },
        },
        {
            name: "completeUserOnboarding (defaults)",
            call: () => completeUserOnboarding(),
            url: "/user/onboarding",
            method: "POST",
            body: {},
        },
        {
            name: "completeUserOnboarding (personalisation)",
            call: () =>
                completeUserOnboarding({
                    jurisdiction: "Singapore",
                    practiceAreas: ["Litigation"],
                }),
            url: "/user/onboarding",
            method: "POST",
            body: {
                jurisdiction: "Singapore",
                practiceAreas: ["Litigation"],
            },
        },
        {
            name: "syncUserPasswordSet",
            call: () => syncUserPasswordSet(),
            url: "/user/security/password-set",
            method: "POST",
        },
        {
            name: "updateUserMfaOnLogin",
            call: () => updateUserMfaOnLogin(true),
            url: "/user/security/mfa-login",
            method: "PATCH",
            body: { enabled: true },
        },
        {
            name: "saveApiKey",
            call: () => saveApiKey("claude", "sk-ant-1"),
            url: "/user/api-keys/claude",
            method: "PUT",
            body: { api_key: "sk-ant-1" },
        },
        {
            // null is the delete-my-key signal and must survive
            // JSON.stringify rather than dropping the field.
            name: "saveApiKey (clear)",
            call: () => saveApiKey("openai", null),
            url: "/user/api-keys/openai",
            method: "PUT",
            body: { api_key: null },
        },
        {
            // A cloud key travels with its region/endpoint in one request.
            name: "saveApiKey (with settings)",
            call: () =>
                saveApiKey("bedrock", "bedrock-key", { region: "us-east-1" }),
            url: "/user/api-keys/bedrock",
            method: "PUT",
            body: { api_key: "bedrock-key", settings: { region: "us-east-1" } },
        },
        {
            name: "setApiKeyEnabled (off)",
            call: () => setApiKeyEnabled("openai", false),
            url: "/user/api-keys/openai",
            method: "PATCH",
            body: { enabled: false },
        },
        {
            name: "setApiKeyEnabled (on)",
            call: () => setApiKeyEnabled("bedrock", true),
            url: "/user/api-keys/bedrock",
            method: "PATCH",
            body: { enabled: true },
        },
        // MCP connectors
        {
            name: "listMcpConnectors",
            call: () => listMcpConnectors(),
            url: "/user/mcp-connectors",
        },
        {
            name: "getMcpConnector",
            call: () => getMcpConnector("m1"),
            url: "/user/mcp-connectors/m1",
        },
        {
            name: "createMcpConnector",
            call: () =>
                createMcpConnector({
                    name: "Drive",
                    serverUrl: "https://mcp.example/mcp/v1",
                    bearerToken: "tok",
                }),
            url: "/user/mcp-connectors",
            method: "POST",
            body: {
                name: "Drive",
                serverUrl: "https://mcp.example/mcp/v1",
                bearerToken: "tok",
            },
        },
        {
            name: "updateMcpConnector",
            call: () => updateMcpConnector("m1", { enabled: false }),
            url: "/user/mcp-connectors/m1",
            method: "PATCH",
            body: { enabled: false },
        },
        {
            name: "deleteMcpConnector",
            call: () => deleteMcpConnector("m1"),
            url: "/user/mcp-connectors/m1",
            method: "DELETE",
        },
        {
            name: "refreshMcpConnectorTools",
            call: () => refreshMcpConnectorTools("m1"),
            url: "/user/mcp-connectors/m1/refresh-tools",
            method: "POST",
        },
        {
            name: "startMcpConnectorOAuth",
            call: () => startMcpConnectorOAuth("m1"),
            url: "/user/mcp-connectors/m1/oauth/start",
            method: "POST",
        },
        {
            name: "setMcpToolEnabled",
            call: () => setMcpToolEnabled("m1", "t1", true),
            url: "/user/mcp-connectors/m1/tools/t1",
            method: "PATCH",
            body: { enabled: true },
        },
        // Native Google Drive. Unlike the MCP connectors above these are
        // first-party endpoints under /user/integrations, and the three verbs
        // share one path — so the route/method pairing is what keeps
        // "check status" from accidentally becoming "revoke my tokens".
        {
            name: "getGoogleDriveStatus",
            call: () => getGoogleDriveStatus(),
            url: "/user/integrations/google-drive",
        },
        {
            name: "startGoogleDriveOAuth",
            call: () => startGoogleDriveOAuth(),
            url: "/user/integrations/google-drive/oauth/start",
            method: "POST",
        },
        {
            name: "cancelGoogleDriveOAuth",
            call: () => cancelGoogleDriveOAuth("state-token"),
            url: "/user/integrations/google-drive/oauth/cancel",
            method: "POST",
            body: { state: "state-token" },
        },
        {
            name: "disconnectGoogleDrive",
            call: () => disconnectGoogleDrive(),
            url: "/user/integrations/google-drive",
            method: "DELETE",
        },
        { name: "getGoogleWorkspaceStatus", call: () => getGoogleWorkspaceStatus("gmail"), url: "/user/integrations/gmail" },
        { name: "startGoogleWorkspaceOAuth", call: () => startGoogleWorkspaceOAuth("gmail"), url: "/user/integrations/gmail/oauth/start", method: "POST" },
        { name: "cancelGoogleWorkspaceOAuth", call: () => cancelGoogleWorkspaceOAuth("gmail", "state"), url: "/user/integrations/gmail/oauth/cancel", method: "POST", body: { state: "state" } },
        { name: "disconnectGoogleWorkspace", call: () => disconnectGoogleWorkspace("gmail"), url: "/user/integrations/gmail", method: "DELETE" },
        { name: "updateGoogleWorkspaceSettings", call: () => updateGoogleWorkspaceSettings("gmail", { requireWriteApproval: true }), url: "/user/integrations/gmail", method: "PATCH", body: { requireWriteApproval: true } },
        { name: "setGoogleWorkspaceToolEnabled", call: () => setGoogleWorkspaceToolEnabled("google-calendar", "google_calendar_create_event", false), url: "/user/integrations/google-calendar/tools/google_calendar_create_event", method: "PATCH", body: { enabled: false } },
        { name: "updateGoogleDriveSettings", call: () => updateGoogleDriveSettings({ enabled: false }), url: "/user/integrations/google-drive", method: "PATCH", body: { enabled: false } },
        { name: "setGoogleDriveToolEnabled", call: () => setGoogleDriveToolEnabled("google_drive_read_file", true), url: "/user/integrations/google-drive/tools/google_drive_read_file", method: "PATCH", body: { enabled: true } },
        { name: "createGoogleDrivePickerSession", call: () => createGoogleDrivePickerSession(), url: "/user/integrations/google-drive/picker-session", method: "POST" },
        // Connections are per workspace: each call names the one it is in.
        { name: "listMcpConnectors (workspace)", call: () => listMcpConnectors("org-1"), url: "/user/mcp-connectors?workspace=org-1" },
        {
            name: "createMcpConnector (workspace)",
            call: () => createMcpConnector({ name: "Slack", serverUrl: "https://mcp.slack.com/mcp" }, "org-1"),
            url: "/user/mcp-connectors?workspace=org-1",
            method: "POST",
            body: { name: "Slack", serverUrl: "https://mcp.slack.com/mcp" },
        },
        { name: "getGoogleDriveStatus (workspace)", call: () => getGoogleDriveStatus("org-1"), url: "/user/integrations/google-drive?workspace=org-1" },
        { name: "startGoogleDriveOAuth (workspace)", call: () => startGoogleDriveOAuth("personal"), url: "/user/integrations/google-drive/oauth/start?workspace=personal", method: "POST" },
        { name: "cancelGoogleDriveOAuth (workspace)", call: () => cancelGoogleDriveOAuth("state", "org-1"), url: "/user/integrations/google-drive/oauth/cancel?workspace=org-1", method: "POST", body: { state: "state" } },
        { name: "disconnectGoogleDrive (workspace)", call: () => disconnectGoogleDrive("org-1"), url: "/user/integrations/google-drive?workspace=org-1", method: "DELETE" },
        { name: "updateGoogleDriveSettings (workspace)", call: () => updateGoogleDriveSettings({ readOnly: true }, "org-1"), url: "/user/integrations/google-drive?workspace=org-1", method: "PATCH", body: { readOnly: true } },
        { name: "setGoogleDriveToolEnabled (workspace)", call: () => setGoogleDriveToolEnabled("google_drive_read_file", false, "org-1"), url: "/user/integrations/google-drive/tools/google_drive_read_file?workspace=org-1", method: "PATCH", body: { enabled: false } },
        { name: "createGoogleDrivePickerSession (workspace)", call: () => createGoogleDrivePickerSession("org-1"), url: "/user/integrations/google-drive/picker-session?workspace=org-1", method: "POST" },
        { name: "getGoogleWorkspaceStatus (workspace)", call: () => getGoogleWorkspaceStatus("gmail", "org-1"), url: "/user/integrations/gmail?workspace=org-1" },
        { name: "startGoogleWorkspaceOAuth (workspace)", call: () => startGoogleWorkspaceOAuth("google-calendar", "org-1"), url: "/user/integrations/google-calendar/oauth/start?workspace=org-1", method: "POST" },
        { name: "cancelGoogleWorkspaceOAuth (workspace)", call: () => cancelGoogleWorkspaceOAuth("gmail", "state", "org-1"), url: "/user/integrations/gmail/oauth/cancel?workspace=org-1", method: "POST", body: { state: "state" } },
        { name: "disconnectGoogleWorkspace (workspace)", call: () => disconnectGoogleWorkspace("gmail", "org-1"), url: "/user/integrations/gmail?workspace=org-1", method: "DELETE" },
        { name: "updateGoogleWorkspaceSettings (workspace)", call: () => updateGoogleWorkspaceSettings("gmail", { enabled: false }, "org-1"), url: "/user/integrations/gmail?workspace=org-1", method: "PATCH", body: { enabled: false } },
        { name: "setGoogleWorkspaceToolEnabled (workspace)", call: () => setGoogleWorkspaceToolEnabled("gmail", "gmail_send", true, "org-1"), url: "/user/integrations/gmail/tools/gmail_send?workspace=org-1", method: "PATCH", body: { enabled: true } },
        // CourtListener: a per-workspace switch and own token.
        { name: "getCourtListenerConnector", call: () => getCourtListenerConnector(), url: "/user/integrations/courtlistener" },
        { name: "getCourtListenerConnector (workspace)", call: () => getCourtListenerConnector("org-1"), url: "/user/integrations/courtlistener?workspace=org-1" },
        { name: "setCourtListenerConnectorEnabled", call: () => setCourtListenerConnectorEnabled(false, "org-1"), url: "/user/integrations/courtlistener?workspace=org-1", method: "PATCH", body: { enabled: false } },
        { name: "saveCourtListenerConnectorToken", call: () => saveCourtListenerConnectorToken("tok", "personal"), url: "/user/integrations/courtlistener/token?workspace=personal", method: "PUT", body: { token: "tok" } },
        { name: "deleteCourtListenerConnectorToken", call: () => deleteCourtListenerConnectorToken("org-1"), url: "/user/integrations/courtlistener/token?workspace=org-1", method: "DELETE" },
        // Projects
        {
            name: "getProject",
            call: () => getProject("p1"),
            url: "/projects/p1",
        },
        {
            name: "updateProject",
            call: () =>
                updateProject("p1", { name: "Renamed", practice: null }),
            url: "/projects/p1",
            method: "PATCH",
            body: { name: "Renamed", practice: null },
        },
        {
            name: "deleteProject",
            call: () => deleteProject("p1"),
            url: "/projects/p1",
            method: "DELETE",
        },
        {
            name: "getProjectPeople",
            call: () => getProjectPeople("p1"),
            url: "/projects/p1/people",
        },
        {
            name: "listProjectChats",
            call: () => listProjectChats("p1"),
            url: "/projects/p1/chats",
        },
        // Project folders & documents
        {
            name: "renameProjectFolder",
            call: () => renameProjectFolder("p1", "f1", "Discovery"),
            url: "/projects/p1/folders/f1",
            method: "PATCH",
            body: { name: "Discovery" },
        },
        {
            name: "deleteProjectFolder",
            call: () => deleteProjectFolder("p1", "f1"),
            url: "/projects/p1/folders/f1",
            method: "DELETE",
        },
        {
            // Moving to the root sends an explicit null parent, on the same
            // PATCH route as rename — only the body distinguishes them.
            name: "moveSubfolderToFolder",
            call: () => moveSubfolderToFolder("p1", "f1", null),
            url: "/projects/p1/folders/f1",
            method: "PATCH",
            body: { parent_folder_id: null },
        },
        {
            name: "moveDocumentToFolder",
            call: () => moveDocumentToFolder("p1", "d1", "f2"),
            url: "/projects/p1/documents/d1/folder",
            method: "PATCH",
            body: { folder_id: "f2" },
        },
        {
            name: "renameProjectDocument",
            call: () => renameProjectDocument("p1", "d1", "renamed.pdf"),
            url: "/projects/p1/documents/d1",
            method: "PATCH",
            body: { filename: "renamed.pdf" },
        },
        {
            name: "addDocumentToProject",
            call: () => addDocumentToProject("p1", "d1"),
            url: "/projects/p1/documents/d1",
            method: "POST",
        },
        // Library
        {
            name: "getLibrary",
            call: () => getLibrary("templates"),
            url: "/library/templates",
        },
        {
            name: "getLibraryFolderChildren",
            call: () => getLibraryFolderChildren("files", "f1"),
            url: "/library/files?parent_folder_id=f1",
        },
        {
            name: "getLibraryFolderPath",
            call: () => getLibraryFolderPath("templates", "f2"),
            url: "/library/templates/folders/f2",
        },
        {
            name: "getLibrary with pagination",
            call: () => getLibrary("files", { limit: 50, offset: 100 }),
            url: "/library/files?limit=50&offset=100",
        },
        {
            name: "getLibraryFolderChildren with pagination",
            call: () => getLibraryFolderChildren("files", "f1", { limit: 50 }),
            url: "/library/files?parent_folder_id=f1&limit=50",
        },
        {
            name: "renameLibraryFolder",
            call: () => renameLibraryFolder("files", "f1", "Precedents"),
            url: "/library/files/folders/f1",
            method: "PATCH",
            body: { name: "Precedents" },
        },
        {
            name: "deleteLibraryFolder",
            call: () => deleteLibraryFolder("files", "f1"),
            url: "/library/files/folders/f1",
            method: "DELETE",
        },
        {
            name: "moveLibraryFolder",
            call: () => moveLibraryFolder("templates", "f1", "parent-1"),
            url: "/library/templates/folders/f1",
            method: "PATCH",
            body: { parent_folder_id: "parent-1" },
        },
        {
            name: "moveLibraryDocument",
            call: () => moveLibraryDocument("files", "d1", null),
            url: "/library/files/documents/d1/folder",
            method: "PATCH",
            body: { folder_id: null },
        },
        {
            name: "renameLibraryDocument",
            call: () => renameLibraryDocument("files", "d1", "renamed.docx"),
            url: "/library/files/documents/d1",
            method: "PATCH",
            body: { filename: "renamed.docx" },
        },
        // Async (durable) exports. `params` is optional: the filtered exports
        // send it, the whole-account ones must omit the key entirely so the
        // backend's discriminated payload stays valid.
        {
            name: "startUserExport (with params)",
            call: () =>
                startUserExport("audit-csv", {
                    q: "agreement",
                    sort_dir: "desc",
                }),
            url: "/user/exports",
            method: "POST",
            body: {
                type: "audit-csv",
                params: { q: "agreement", sort_dir: "desc" },
            },
        },
        {
            name: "startUserExport (params omitted)",
            call: () => startUserExport("account"),
            url: "/user/exports",
            method: "POST",
            body: { type: "account" },
        },
        {
            // Export ids come back from the API, so encode them the same way
            // every other path segment is encoded.
            name: "getUserExportStatus",
            call: () => getUserExportStatus("exp/1"),
            url: "/user/exports/exp%2F1",
        },
        // Standalone documents & versions
        {
            name: "getDocument",
            call: () => getDocument("d1"),
            url: "/single-documents/d1",
        },
        {
            name: "getDocumentStatuses",
            call: () => getDocumentStatuses(["d1", "d2"]),
            url: "/single-documents/status",
            method: "POST",
            body: { document_ids: ["d1", "d2"] },
        },
        {
            name: "deleteDocument",
            call: () => deleteDocument("d1"),
            url: "/single-documents/d1",
            method: "DELETE",
        },
        {
            name: "resolveDocumentEdit",
            call: () => resolveDocumentEdit("doc/1", "edit/1", "accept"),
            url: "/single-documents/doc%2F1/edits/edit%2F1/accept",
            method: "POST",
        },
        {
            name: "listDocumentVersions",
            call: () => listDocumentVersions("d1"),
            url: "/single-documents/d1/versions",
        },
        {
            name: "copyDocumentVersionFromDocument",
            call: () =>
                copyDocumentVersionFromDocument("d1", "src-1", "copy.pdf"),
            url: "/single-documents/d1/versions/from-document",
            method: "POST",
            body: { source_document_id: "src-1", filename: "copy.pdf" },
        },
        {
            // null clears the per-version name so the document name shows.
            name: "renameDocumentVersion",
            call: () => renameDocumentVersion("d1", "v1", null),
            url: "/single-documents/d1/versions/v1",
            method: "PATCH",
            body: { filename: null },
        },
        {
            name: "deleteDocumentVersion",
            call: () => deleteDocumentVersion("d1", "v1"),
            url: "/single-documents/d1/versions/v1",
            method: "DELETE",
        },
        // Chat
        {
            name: "renameChat",
            call: () => renameChat("c1", "New title"),
            url: "/chat/c1",
            method: "PATCH",
            body: { title: "New title" },
        },
        {
            name: "updateChatModel",
            call: () => updateChatModel("c1", "gpt-5.6-sol"),
            url: "/chat/c1",
            method: "PATCH",
            body: { model: "gpt-5.6-sol" },
        },
        {
            name: "updateChatReasoningLevel",
            call: () => updateChatReasoningLevel("c1", "xhigh"),
            url: "/chat/c1",
            method: "PATCH",
            body: { reasoningLevel: "xhigh" },
        },
        {
            name: "updateLastSelectedChatSettings",
            call: () =>
                updateLastSelectedChatSettings({
                    lastSelectedChatModel: "gpt-5.6-sol",
                    lastSelectedReasoningLevel: "high",
                }),
            url: "/user/profile",
            method: "PATCH",
            body: {
                lastSelectedChatModel: "gpt-5.6-sol",
                lastSelectedReasoningLevel: "high",
            },
        },
        {
            name: "leaveChat",
            call: () => leaveChat("c1"),
            url: "/chat/c1/leave",
            method: "POST",
        },
        {
            name: "deleteChat",
            call: () => deleteChat("c1"),
            url: "/chat/c1",
            method: "DELETE",
        },
        {
            name: "getChatPeople",
            call: () => getChatPeople("c1"),
            url: "/chat/c1/people",
        },
        {
            name: "getChatAccess",
            call: () => getChatAccess("c1"),
            url: "/chat/c1/access",
        },
        {
            name: "grantChatAccess",
            call: () => grantChatAccess("c1", "reader@example.com", "viewer"),
            url: "/chat/c1/access",
            method: "POST",
            body: { email: "reader@example.com", role: "viewer" },
        },
        {
            name: "revokeChatAccess",
            call: () => revokeChatAccess("c1", "a+b@example.com"),
            url: "/chat/c1/access/a%2Bb%40example.com",
            method: "DELETE",
        },
        // Tabular review
        {
            name: "getTabularReview",
            call: () => getTabularReview("r1"),
            url: "/tabular-review/r1",
        },
        {
            name: "getTabularReviewPeople",
            call: () => getTabularReviewPeople("r1"),
            url: "/tabular-review/r1/people",
        },
        {
            name: "getTabularReviewAccess",
            call: () => getTabularReviewAccess("r1"),
            url: "/tabular-review/r1/access",
        },
        {
            name: "grantTabularReviewAccess",
            call: () =>
                grantTabularReviewAccess("r1", "reviewer@example.com", "viewer"),
            url: "/tabular-review/r1/access",
            method: "POST",
            body: { email: "reviewer@example.com", role: "viewer" },
        },
        {
            name: "revokeTabularReviewAccess",
            call: () => revokeTabularReviewAccess("r1", "a+b@example.com"),
            url: "/tabular-review/r1/access/a%2Bb%40example.com",
            method: "DELETE",
        },
        // Skills
        {
            name: "getSkill",
            call: () => getSkill("w1"),
            url: "/skills/w1",
        },
        {
            name: "createSkill",
            call: () =>
                createSkill({
                    metadata: { title: "NDA review", type: "assistant" },
                    skill_md: "# Steps",
                }),
            url: "/skills",
            method: "POST",
            body: {
                metadata: { title: "NDA review", type: "assistant" },
                skill_md: "# Steps",
            },
        },
        {
            name: "updateSkill",
            call: () =>
                updateSkill("w1", { metadata: { title: "Renamed" } }),
            url: "/skills/w1",
            method: "PATCH",
            body: { metadata: { title: "Renamed" } },
        },
        {
            name: "deleteSkill",
            call: () => deleteSkill("w1"),
            url: "/skills/w1",
            method: "DELETE",
        },
        {
            name: "openSourceSkill",
            call: () =>
                openSourceSkill("w1", {
                    contributor_mode: "named",
                    contributor: {
                        name: "Amal",
                        organisation: null,
                        role: null,
                        linkedin: null,
                    },
                }),
            url: "/skills/w1/open-source",
            method: "POST",
            body: {
                contributor_mode: "named",
                contributor: {
                    name: "Amal",
                    organisation: null,
                    role: null,
                    linkedin: null,
                },
            },
        },
        {
            name: "shareSkill",
            call: () =>
                shareSkill("w1", { emails: ["a@b.c"], role: "viewer" }),
            url: "/skills/w1/share",
            method: "POST",
            body: { emails: ["a@b.c"], role: "viewer" },
        },
        {
            name: "listSkillShares",
            call: () => listSkillShares("w1"),
            url: "/skills/w1/shares",
        },
        {
            name: "getSkillPeople",
            call: () => getSkillPeople("w1"),
            url: "/skills/w1/people",
        },
        {
            name: "deleteSkillShare",
            call: () => deleteSkillShare("w1", "s1"),
            url: "/skills/w1/shares/s1",
            method: "DELETE",
        },
        {
            name: "listQuickActions",
            call: () => listQuickActions(),
            url: "/quick-actions?surface=app",
        },
        {
            name: "createQuickAction",
            call: () =>
                createQuickAction({
                    skill_id: "w1",
                    name: "Review agreement",
                    prompt: "Review this",
                    document_upload: true,
                    surface: "app",
                    enabled: true,
                    sort_order: 4,
                }),
            url: "/quick-actions",
            method: "POST",
            body: {
                skill_id: "w1",
                name: "Review agreement",
                prompt: "Review this",
                document_upload: true,
                surface: "app",
                enabled: true,
                sort_order: 4,
            },
        },
        {
            name: "updateQuickAction",
            call: () =>
                updateQuickAction("qa1", {
                    skill_id: "w2",
                    name: "Proofread agreement",
                    prompt: "Proofread this",
                    document_upload: true,
                    enabled: false,
                    sort_order: 3,
                }),
            url: "/quick-actions/qa1",
            method: "PATCH",
            body: {
                skill_id: "w2",
                name: "Proofread agreement",
                prompt: "Proofread this",
                document_upload: true,
                enabled: false,
                sort_order: 3,
            },
        },
        {
            name: "listSkillAddons",
            call: () => listSkillAddons(),
            url: "/skill-addons",
        },
        {
            name: "getSkillAddon",
            call: () => getSkillAddon("addon-1"),
            url: "/skill-addons/addon-1",
        },
        {
            name: "importSkillAddon",
            call: () => importSkillAddon("addon-1"),
            url: "/skill-addons/addon-1/import",
            method: "POST",
        },
        {
            name: "listSkillAssets",
            call: () => listSkillAssets("w1"),
            url: "/skills/w1/assets",
        },
        {
            name: "copyDocumentsToSkillAssets",
            call: () =>
                copyDocumentsToSkillAssets("w1", ["document-1", "document-2"]),
            url: "/skills/w1/assets/from-documents",
            method: "POST",
            body: { document_ids: ["document-1", "document-2"] },
        },
        {
            name: "deleteSkillAsset",
            call: () => deleteSkillAsset("w1", "asset-1"),
            url: "/skills/w1/assets/asset-1",
            method: "DELETE",
        },
        // Organizations (multi-tenant RBAC)
        {
            // The org-scoped variant of project creation: org_id must survive
            // serialization so the server can stamp the tenant.
            name: "createProject (into an org)",
            call: () =>
                createProject("Firm matter", undefined, undefined, "org-1"),
            url: "/projects",
            method: "POST",
            body: { name: "Firm matter", org_id: "org-1" },
        },
        { name: "listDeletedOrganizations", call: () => listDeletedOrganizations(), url: "/orgs/deleted" },
        { name: "restoreOrganization", call: () => restoreOrganization("org-1"), url: "/orgs/org-1/restore", method: "POST" },
        {
            name: "listOrgs",
            call: () => listOrgs(),
            url: "/orgs",
        },
        {
            name: "createOrg",
            call: () => createOrg("Smith & Jones LLP"),
            url: "/orgs",
            method: "POST",
            body: { name: "Smith & Jones LLP" },
        },
        {
            name: "getOrg",
            call: () => getOrg("org-1"),
            url: "/orgs/org-1",
        },
        {
            name: "updateOrg",
            call: () => updateOrg("org-1", "Renamed LLP"),
            url: "/orgs/org-1",
            method: "PATCH",
            body: { name: "Renamed LLP" },
        },
        {
            name: "deleteOrg",
            call: () => deleteOrg("org-1"),
            url: "/orgs/org-1",
            method: "DELETE",
        },
        {
            name: "listOrgMembers",
            call: () => listOrgMembers("org-1"),
            url: "/orgs/org-1/members",
        },
        {
            name: "updateOrgMember",
            call: () => updateOrgMember("org-1", "user-2", "admin"),
            url: "/orgs/org-1/members/user-2",
            method: "PATCH",
            body: { role: "admin" },
        },
        {
            name: "removeOrgMember",
            call: () => removeOrgMember("org-1", "user-2"),
            url: "/orgs/org-1/members/user-2",
            method: "DELETE",
        },
        // Invitations — the only way a membership row is ever created.
        {
            name: "createOrgInvitation",
            call: () =>
                createOrgInvitation("org-1", "counsel@firm.example", "member"),
            url: "/orgs/org-1/invitations",
            method: "POST",
            body: { email: "counsel@firm.example", role: "member" },
        },
        {
            name: "listOrgInvitations",
            call: () => listOrgInvitations("org-1"),
            url: "/orgs/org-1/invitations",
        },
        {
            name: "cancelOrgInvitation",
            call: () => cancelOrgInvitation("org-1", "inv-1"),
            url: "/orgs/org-1/invitations/inv-1",
            method: "DELETE",
        },
        {
            name: "resendOrgInvitation",
            call: () => resendOrgInvitation("org-1", "inv-1"),
            url: "/orgs/org-1/invitations/inv-1/resend",
            method: "POST",
        },
        {
            // The recipient's side hangs off /user: they are not a member of
            // the organization yet, so no org-scoped route could authorize
            // them.
            name: "listMyOrgInvitations",
            call: () => listMyOrgInvitations(),
            url: "/user/invitations",
        },
        {
            name: "acceptOrgInvitation",
            call: () => acceptOrgInvitation("inv-1"),
            url: "/user/invitations/inv-1/accept",
            method: "POST",
        },
        {
            name: "declineOrgInvitation",
            call: () => declineOrgInvitation("inv-1"),
            url: "/user/invitations/inv-1/decline",
            method: "POST",
        },
        {
            name: "deleteOrgData", call: () => deleteOrgData("org-1", "projects"),
            url: "/orgs/org-1/data/projects", method: "DELETE",
        },
        {
            name: "saveOrgLogo", call: () => saveOrgLogo("org-1", "data:image/png;base64,test"),
            url: "/orgs/org-1/logo", method: "PUT", body: { data_url: "data:image/png;base64,test" },
        },
        {
            name: "deleteOrgLogo", call: () => deleteOrgLogo("org-1"),
            url: "/orgs/org-1/logo", method: "DELETE",
        },
        {
            name: "getOrgApiKeys", call: () => getOrgApiKeys("org-1"), url: "/orgs/org-1/api-keys",
        },
        {
            name: "getOrgPreferences", call: () => getOrgPreferences("org-1"), url: "/orgs/org-1/preferences",
        },
        {
            name: "updateOrgPreferences",
            call: () => updateOrgPreferences("org-1", { tabular_model: "gpt-6-luna", web_search: { enabled: true } }),
            url: "/orgs/org-1/preferences", method: "PATCH",
            body: { tabular_model: "gpt-6-luna", web_search: { enabled: true } },
        },
        {
            name: "saveOrgApiKey (clear)", call: () => saveOrgApiKey("org-1", "openai", null),
            url: "/orgs/org-1/api-keys/openai", method: "PUT", body: { api_key: null },
        },
        {
            name: "saveOrgApiKey (provider settings)", call: () => saveOrgApiKey("org-1", "bedrock", "synthetic-key", { region: "us-east-1" }),
            url: "/orgs/org-1/api-keys/bedrock", method: "PUT", body: { api_key: "synthetic-key", settings: { region: "us-east-1" } },
        },
        {
            name: "saveOrgRouterModels", call: () => saveOrgRouterModels("org-1", "openrouter", ["provider/model"]),
            url: "/orgs/org-1/api-keys/openrouter/models", method: "PUT", body: { model_ids: ["provider/model"] },
        },
        {
            name: "setOrgApiKeyEnabled", call: () => setOrgApiKeyEnabled("org-1", "openai", false),
            url: "/orgs/org-1/api-keys/openai", method: "PATCH", body: { enabled: false },
        },
        {
            name: "getOrgMemberHandover", call: () => getOrgMemberHandover("org-1", "user-2"),
            url: "/orgs/org-1/members/user-2/handover",
        },
        {
            name: "getOrgMemberHandover (bulk)", call: () => getOrgMemberHandover("org-1", "user-2", ["user-2", "user-3"]),
            url: "/orgs/org-1/members/user-2/handover?departing_user_ids=user-2%2Cuser-3",
        },
        {
            name: "removeOrgMember (successor)", call: () => removeOrgMember("org-1", "user-2", "user-3"),
            url: "/orgs/org-1/members/user-2?assign_to=user-3", method: "DELETE",
        },
        {
            name: "getUserMemory (workspace)", call: () => getUserMemory(undefined, "org-1"),
            url: "/user/memory?workspace=org-1",
        },
        {
            name: "updateUserMemory (workspace)", call: () => updateUserMemory("# Preferences", 3, "org-1"),
            url: "/user/memory?workspace=org-1", method: "PUT", body: { content: "# Preferences", expected_revision: 3 },
        },
        {
            name: "setUserMemoryEnabled (workspace)", call: () => setUserMemoryEnabled(false, "org-1"),
            url: "/user/memory/settings?workspace=org-1", method: "PATCH", body: { enabled: false },
        },
        {
            name: "getOpenRouterModels (workspace)", call: () => getOpenRouterModels("org-1"),
            url: "/models/openrouter?workspace=org-1",
        },
        // Per-recipient project access grants.
        {
            name: "getProjectAccess",
            call: () => getProjectAccess("p1"),
            url: "/projects/p1/access",
        },
        {
            name: "grantProjectAccess",
            call: () =>
                grantProjectAccess("p1", "counsel@outside.example", "viewer"),
            url: "/projects/p1/access",
            method: "POST",
            body: { email: "counsel@outside.example", role: "viewer" },
        },
        {
            // The email is a path segment, so it has to survive encoding.
            name: "revokeProjectAccess",
            call: () => revokeProjectAccess("p1", "counsel+eu@outside.example"),
            url: "/projects/p1/access/counsel%2Beu%40outside.example",
            method: "DELETE",
        },
    ];

    it.each(cases)(
        "$name → $method $url",
        async ({ call, url, method, body }) => {
            fetchMock.mockResolvedValue(jsonResponse({}));

            await call();

            const { url: actualUrl, init } = lastFetchCall();
            expect(actualUrl).toBe(`/api${url}`);
            expect(init.method ?? "GET").toBe(method ?? "GET");
            if (body !== undefined) {
                expect(JSON.parse(init.body as string)).toEqual(body);
                expect(init.headers).toMatchObject({
                    "Content-Type": "application/json",
                });
            } else {
                expect(init.body).toBeUndefined();
            }
            expect(init.credentials).toBe("include");
        },
    );
});

// ---------------------------------------------------------------------------
// Wrappers with response mapping — the ones the table above can't cover
// because they unwrap an envelope or hit the blob path.
// ---------------------------------------------------------------------------

describe("unwrapping and blob wrappers", () => {
    it("builds an encoded skill add-on asset display URL", () => {
        expect(skillAddonAssetDisplayUrl("skill/1", "asset 1")).toBe(
            "/api/skill-addons/skill%2F1/assets/asset%201/display",
        );
    });

    it("getOllamaModels unwraps the models envelope", async () => {
        const models = [
            { id: "ollama/llama3.2", label: "Llama 3.2", group: "Local" },
        ];
        fetchMock.mockResolvedValue(jsonResponse({ models }));

        await expect(getOllamaModels()).resolves.toEqual(models);
        expect(lastFetchCall().url).toBe("/api/models/ollama");
    });

    it("getConfiguredModels unwraps the authenticated catalog", async () => {
        const models = [
            {
                id: "local-qwen",
                label: "Local Qwen",
                group: "Configured",
                location: "local",
                source: "Configured",
            },
        ];
        fetchMock.mockResolvedValue(jsonResponse({ models }));

        await expect(getConfiguredModels()).resolves.toEqual(models);
        expect(lastFetchCall().url).toBe("/api/models/configured");
    });

    it.each([
        ["OpenRouter", getOpenRouterModels, "/models/openrouter"],
        ["Vercel AI Gateway", getVercelModels, "/models/vercel"],
        ["OpenCode Go", getOpenCodeGoModels, "/models/opencode-go"],
        ["Amazon Bedrock", getBedrockModels, "/models/bedrock"],
        ["xAI", getXaiModels, "/models/xai"],
        ["custom endpoint", getCustomEndpointModels, "/models/custom"],
    ])("loads the %s model catalog", async (_label, load, path) => {
        const models = [{ id: "openai/gpt-5.4", label: "GPT-5.4" }];
        fetchMock.mockResolvedValue(jsonResponse({ models }));

        await expect(load()).resolves.toEqual(models);
        expect(lastFetchCall().url).toBe(`/api${path}`);
    });

    it("getPanelDocument fetches a normalized document by opaque ID", async () => {
        const document = {
            document_id: "case:123",
            title: "Example v Example, 123 U.S. 456",
            type: "case",
            metadata: [],
        };
        fetchMock.mockResolvedValue(jsonResponse(document));

        await expect(getPanelDocument("case:123")).resolves.toEqual(document);
        const { url, init } = lastFetchCall();
        expect(url).toBe("/api/documents/case%3A123");
        expect(init.method).toBeUndefined();
    });

    it("coalesces concurrent panel-document hydration requests", async () => {
        const document = {
            document_id: "case:456",
            title: "Concurrent case",
            type: "case",
            metadata: [],
        };
        let resolveResponse: ((response: Response) => void) | undefined;
        fetchMock.mockImplementation(
            () =>
                new Promise<Response>((resolve) => {
                    resolveResponse = resolve;
                }),
        );

        const first = getPanelDocument("case:456");
        const second = getPanelDocument("case:456");
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        resolveResponse?.(jsonResponse(document));
        await expect(Promise.all([first, second])).resolves.toEqual([
            document,
            document,
        ]);
    });

    it("reads a panel document in the workspace it is given, and never shares the request with another", async () => {
        const document = {
            document_id: "case:789",
            title: "Workspace case",
            type: "case",
            metadata: [],
        };
        fetchMock.mockImplementation(async () => jsonResponse(document));

        await Promise.all([
            getPanelDocument("case:789", "org-1"),
            getPanelDocument("case:789", "personal"),
        ]);
        const urls = fetchMock.mock.calls.map((call) => call[0]);
        expect(urls).toEqual([
            "/api/documents/case%3A789?workspace=org-1",
            "/api/documents/case%3A789?workspace=personal",
        ]);
    });

    it("rejects invalid panel documents and permits a later retry", async () => {
        fetchMock
            .mockResolvedValueOnce(
                jsonResponse({ document_id: "case:invalid", title: "Broken" }),
            )
            .mockResolvedValueOnce(
                jsonResponse({
                    document_id: "case:invalid",
                    title: "Recovered",
                    type: "case",
                    metadata: [],
                }),
            );

        await expect(getPanelDocument("case:invalid")).rejects.toThrow(
            "Invalid source document response",
        );
        await expect(getPanelDocument("case:invalid")).resolves.toMatchObject({
            title: "Recovered",
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("downloadUserExport streams the finished artifact by encoded id", async () => {
        fetchMock.mockResolvedValue(
            new Response("csv-bytes", {
                status: 200,
                headers: {
                    "content-disposition":
                        'attachment; filename="history.csv"',
                },
            }),
        );

        const { blob, filename } = await downloadUserExport("exp/1");

        expect(lastFetchCall().url).toBe("/api/user/exports/exp%2F1/download");
        expect(filename).toBe("history.csv");
        expect(await blob.text()).toBe("csv-bytes");
    });
});

// ---------------------------------------------------------------------------
// Active workspace: every scoped list can be narrowed, and none is narrowed
// unless a workspace is named — the route treats the parameter's absence as
// "every workspace", which is what callers outside the app shell rely on.
// ---------------------------------------------------------------------------
describe("workspace parameter on list requests", () => {
    const ORG = "7b1d9d0e-3c5a-4f6e-9a51-0c2f7d3e8a11";
    const requests: [string, (workspace?: string) => Promise<unknown>, string][] = [
        ["searchProjectDirectory", (workspace) => searchProjectDirectory({ search: "matter", workspace }), "/api/projects"],
        ["listProjects (IDE)", (workspace) => listProjects({ participatingOnly: true, workspace }), "/api/projects"],
        ["listProjectsPage", (workspace) => listProjectsPage({ workspace }), "/api/projects"],
        [
            "listProjectSummaries",
            (workspace) => listProjectSummaries({ workspace }),
            "/api/projects",
        ],
        ["listProjectIds", (workspace) => listProjectIds({ workspace }), "/api/projects/ids"],
        [
            "getProjectFilterOptions",
            (workspace) => getProjectFilterOptions(undefined, workspace),
            "/api/projects/filter-options",
        ],
        ["listChats", (workspace) => listChats({ workspace }), "/api/chat"],
        [
            "listTabularReviews",
            (workspace) => listTabularReviews(undefined, { workspace }),
            "/api/tabular-review",
        ],
        [
            "listTabularReviewIds",
            (workspace) => listTabularReviewIds(undefined, { workspace }),
            "/api/tabular-review/ids",
        ],
        ["listSkills", (workspace) => listSkills("assistant", workspace), "/api/skills"],
        ["listQuickActions", (workspace) => listQuickActions("app", workspace), "/api/quick-actions"],
        ["listSkillsPage", (workspace) => listSkillsPage({ workspace }), "/api/skills"],
        ["listSkillIds", (workspace) => listSkillIds({ workspace }), "/api/skills/ids"],
        [
            "getSkillFilterOptions",
            (workspace) => getSkillFilterOptions({ workspace }),
            "/api/skills/filter-options",
        ],
    ];

    const workspaceOf = (url: string) =>
        new URL(url, "http://localhost").searchParams.get("workspace");
    const pathOf = (url: string) => new URL(url, "http://localhost").pathname;

    it.each(requests)("%s sends the workspace it is given", async (_name, request, path) => {
        // A fresh response per call: a Response body can only be read once.
        fetchMock.mockImplementation(async () => jsonResponse([]));

        await request(ORG);
        expect(pathOf(lastFetchCall().url)).toBe(path);
        expect(workspaceOf(lastFetchCall().url)).toBe(ORG);

        await request("personal");
        expect(workspaceOf(lastFetchCall().url)).toBe("personal");
    });

    it.each(requests)("%s sends no workspace when none is given", async (_name, request, path) => {
        // A fresh response per call: a Response body can only be read once.
        fetchMock.mockImplementation(async () => jsonResponse([]));

        await request();
        expect(pathOf(lastFetchCall().url)).toBe(path);
        expect(workspaceOf(lastFetchCall().url)).toBeNull();
    });
});


describe("organization archives", () => {
    it("lists the archive by departure", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ departures: [], truncated: false }));
        expect(await listOrgDepartures("org")).toEqual({ departures: [], truncated: false });
        expect(lastFetchCall().url).toBe("/api/orgs/org/departures");
    });
    it("sends the new owner and permanent deletion for several items at once", async () => {
        fetchMock.mockImplementation(async () => jsonResponse({ resolved: 2, unresolved: 0 }));
        expect(await reassignOrgDepartureArchives("org", ["a", "b"], "member")).toEqual({ resolved: 2, unresolved: 0 });
        expect(lastFetchCall()).toMatchObject({ url: "/api/orgs/org/archives/recover", init: { method: "POST", body: JSON.stringify({ archive_ids: ["a", "b"], assign_to: "member" }) } });
        await deleteOrgDepartureArchives("org", ["a", "b"]);
        expect(lastFetchCall()).toMatchObject({ url: "/api/orgs/org/archives/delete", init: { method: "POST", body: JSON.stringify({ archive_ids: ["a", "b"] }) } });
    });
});


describe("organization logos", () => {
    it.each(["data:image/png;base64,test", ""])("reads the saved logo or an empty logo (%s)", async (dataUrl) => {
        fetchMock.mockResolvedValue(jsonResponse({ data_url: dataUrl }));
        expect(await getOrgLogo("org-1")).toBe(dataUrl || null);
        expect(lastFetchCall().url).toBe("/api/orgs/org-1/logo");
    });

    it("treats a missing logo as empty without hiding server or network errors", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "Not found" }, { status: 404 }));
        expect(await getOrgLogo("org-1")).toBeNull();
        fetchMock.mockResolvedValueOnce(jsonResponse({ detail: "Unavailable" }, { status: 503 }));
        await expect(getOrgLogo("org-1")).rejects.toMatchObject({ status: 503 });
        const error = new TypeError("Network unavailable");
        fetchMock.mockRejectedValueOnce(error);
        await expect(getOrgLogo("org-1")).rejects.toBe(error);
    });
});


describe("profile photos", () => {
    it("saves a raster data URL through the authenticated gateway", async () => {
        const photo = "data:image/png;base64,iVBORw0KGgo=";
        fetchMock.mockResolvedValue(jsonResponse({ profilePhoto: photo }));
        expect(await setUserProfilePhoto(photo)).toEqual({ profilePhoto: photo });
        const { url, init } = lastFetchCall();
        expect(url).toContain("/user/profile/photo");
        expect(init.method).toBe("PUT");
        expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
        expect(JSON.parse(init.body as string)).toEqual({ data_url: photo });
    });
    it("removes a photo without sending image data", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ profilePhoto: null }));
        await setUserProfilePhoto(null);
        const { url, init } = lastFetchCall();
        expect(url).toContain("/user/profile/photo");
        expect(init.method).toBe("DELETE");
        expect(init.body).toBeUndefined();
    });
});


describe("organization private content", () => {
    it("paginates and encodes private-content search", async () => {
        const page = { items: [], total: 0 };
        fetchMock.mockImplementation(async () => jsonResponse(page));
        expect(await listOrgPrivateContent("org-1")).toEqual(page);
        expect(lastFetchCall().url).toBe("/api/orgs/org-1/private-content?limit=50&offset=0&search=");
        await listOrgPrivateContent("org-1", 50, "Alex & Pat");
        expect(lastFetchCall().url).toBe("/api/orgs/org-1/private-content?limit=50&offset=50&search=Alex+%26+Pat");
    });
    it.each([true, false])("sets private-content permission to %s", async (enabled) => {
        fetchMock.mockResolvedValue(jsonResponse({}));
        await setOrgPrivateContentPermission("org-1", "member-1", enabled);
        expect(lastFetchCall()).toMatchObject({ url: "/api/orgs/org-1/members/member-1/private-content-permission", init: {
            method: "PUT", body: JSON.stringify({ enabled }),
        } });
    });
    it("opens and closes explicit read access to the requested item", async () => {
        fetchMock.mockImplementation(async () => jsonResponse({}));
        await openOrgPrivateContent("org-1", "document", "doc-1");
        expect(lastFetchCall()).toMatchObject({ url: "/api/orgs/org-1/private-content/document/doc-1/open", init: { method: "POST" } });
        await closeOrgPrivateContent("org-1", "document", "doc-1");
        expect(lastFetchCall()).toMatchObject({ url: "/api/orgs/org-1/private-content/document/doc-1", init: { method: "DELETE" } });
    });
});

it("cache regression: merges a revision delta against the confirmed grid and accepts full fallback", async () => {
    const first = { review: { id: "r" }, cells: [{ id: "keep" }, { id: "remove" }], cell_revision: "one" };
    fetchMock.mockResolvedValueOnce(jsonResponse(first));
    const previous = await getTabularReview("r");
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...first, cells: [{ id: "add" }], removed_cell_ids: ["remove"], cell_revision: "two" }));
    const next = await getTabularReview("r", previous);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toContain("cell_revision=one");
    expect(next.cells).toEqual([{ id: "keep" }, { id: "add" }]);
    expect(previous.cells).toEqual(first.cells);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...first, cells: [] }));
    expect((await getTabularReview("r", next)).cells).toEqual([]);
});

describe("organization preferences", () => {
    it("passes the caller's abort signal to the read", async () => {
        fetchMock.mockResolvedValue(jsonResponse({ tabular_model: null }));
        const controller = new AbortController();
        await getOrgPreferences("org-1", controller.signal);
        expect(lastFetchCall().init.signal).toBe(controller.signal);
    });
});
