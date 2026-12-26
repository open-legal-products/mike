import { GoogleWorkspaceError, GoogleWorkspaceUnavailableError, assertWorkspaceProviderAvailable, startWorkspaceOAuth, completeWorkspaceOAuth, cancelWorkspaceOAuth, disconnectWorkspace, updateWorkspaceSettings, setWorkspaceToolEnabled } from "../../lib/integrations/googleWorkspaceAuth";
import { workspaceConnectorStatus, workspaceToolList } from "../../lib/integrations/googleWorkspace";
// HTTP layer for the user module. Handlers parse params/query/body, call the
// service functions behind user.service.ts, and map their typed results onto
// status codes, headers, and JSON bodies. The MFA step-up guard
// (requireMfaIfEnrolled) is applied here, per route, so the service layer
// never has to know about MFA. It covers the login-MFA setting, exports, and
// deleting the account or its data; keys and connectors do not carry it.

import { safeError } from "../../lib/safeError";
import { AppError, withKind, type ErrorKind } from "../../lib/appError";
import { reportError, setOperation } from "../../lib/observability/sentry";
import {
    cancelGoogleDriveOAuth,
    completeGoogleDriveOAuth,
    createGoogleDrivePickerSession,
    disconnectGoogleDrive,
    GoogleDrivePickerUnavailableError,
    GoogleDriveUnavailableError,
    getGoogleDriveStatus,
    setGoogleDriveToolEnabled,
    startGoogleDriveOAuth,
    updateGoogleDriveSettings,
} from "../../lib/integrations/googleDrive";
import { GoogleDriveUserError } from "../../lib/integrations/googleDriveHttp";
import { ConnectorSetupError } from "../../lib/mcp/errors";

import crypto from "crypto";
import { Router, type Request, type Response } from "express";
import { requireAuth, requireMfaIfEnrolled } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase, type Db } from "../../lib/supabase";
import { sendInternalError } from "../../lib/httpError";
import { sendServiceFailure } from "../../lib/serviceResult";
import { dbJobsEnabled } from "../../lib/dbq/runner";
import { sendObjectDownload } from "../../lib/objectDownload";
import { normalizeApiKeyProvider } from "../../lib/providerCredentials/index";
import { McpOAuthCatalogueError } from "../../lib/mcp/errors";
import { completeUserMcpConnectorOAuth } from "../../lib/mcpConnectors";
import { conciseMcpErrorMessage } from "../../lib/mcp/errors";
import {
    acceptInvitation,
    declineInvitation,
    listMyInvitations,
} from "../../lib/orgs";
import { sendOrgFailure } from "../../lib/orgFailure";
import { configuredApiPublicUrl } from "../../lib/runtimeConfig";
import {
    isWebSearchBackend,
    webSearchSettingsResponse,
} from "../../lib/webSearch";
import type { ConnectorOwner } from "../../lib/connectorOwner";
import {
    PERSONAL_WORKSPACE,
    resolveWorkspaceFilter,
    sendWorkspaceFailure,
} from "../../lib/workspace";
import {
    memberDataActionAllowed,
    type MemberDataAction,
} from "../orgs/orgs.service";
import {
    setUserProfilePhoto,
    bootstrapUserProfile,
    completeUserOnboarding,
    createMcpConnector,
    deleteMcpConnector,
    getCustomInstructions,
    getResponseStyle,
    getMcpConnector,
    getUserProfile,
    lookupUserByEmail,
    listMcpConnectors,
    readBooleanBodyField,
    recordPasswordSet,
    refreshMcpConnectorTools,
    setMcpToolEnabled,
    setMfaOnLogin,
    startMcpConnectorOAuth,
    updateMcpConnector,
    updateUserProfile,
    validateOnboardingPayload,
    validateProfilePayload,
    validateCustomInstructionsPayload,
    saveCustomInstructions,
    validateResponseStylePayload,
    saveResponseStyle,
    getWebSearchSettings,
    validateWebSearchPayload,
    saveWebSearchSettings,
    courtListenerConnectorStatus,
    setCourtListenerEnabled,
    setCourtListenerToken,
} from "./user.service";
import {
    deletePrivateMemories,
    deleteUserChats,
    deleteUserLibrary,
    deleteUserPlaybooks,
    deleteUserProjectsData,
    deleteUserSkills,
    deleteUserTabularReviews,
    deleteUserWorkspaceData,
} from "../../application/accounts/clearAccountData";
import { deleteUserAccount, describeAccountDeletionBlockers } from "../../application/accounts/deleteAccount";
import {
    getUserExportStatus,
    loadUserExportArtifact,
    startUserExport,
    validateExportRequest,
} from "../../application/exports/requestExport";
import { isWorkspaceExportType } from "../../application/exports/exportContracts";
import { getApiKeyStatus, saveApiKey, setApiKeyEnabled } from "./user.service";
import { log } from "../../lib/log";

export const userRouter = Router();

// Connectors are per workspace. `?workspace=` names the one a connector
// request reads or changes — "personal", or a team organization the caller
// belongs to — and its absence means Personal, as before each workspace had
// its own. Sends the failure and answers null when the workspace is not the
// caller's.
async function connectorOwner(
    req: Request,
    res: Response,
): Promise<ConnectorOwner | null> {
    const userId = res.locals.userId as string;
    const resolved = await resolveWorkspaceFilter(
        createServerSupabase(),
        userId,
        req.query.workspace,
    );
    if (!resolved.ok) {
        sendWorkspaceFailure(res, resolved);
        return null;
    }
    return {
        userId,
        orgId:
            resolved.workspace && resolved.workspace !== PERSONAL_WORKSPACE
                ? resolved.workspace
                : null,
    };
}

function backendPublicUrl(req: {
    protocol: string;
    get(name: string): string | undefined;
}) {
    const configured = configuredApiPublicUrl();
    if (configured) return configured;
    if (process.env.NODE_ENV === "production") {
        throw new Error("API_PUBLIC_URL is required for connector OAuth");
    }
    const host = req.get("host");
    if (!host) throw new Error("Request host is required for connector OAuth");
    return new URL(`${req.protocol}://${host}`).origin;
}

function frontendUrl(path = "/settings/connectors") {
    const base = (process.env.FRONTEND_URL ?? "http://localhost:3000").replace(
        /\/+$/,
        "",
    );
    return `${base}${path}`;
}

function shortHash(value: string) {
    return value
        ? crypto.createHash("sha256").update(value).digest("hex").slice(0, 12)
        : null;
}

function mcpOAuthPopupHtml(payload: {
    success: boolean;
    authorizationSaved?: boolean;
    catalogueRefreshed?: boolean;
    connectorId?: string;
    detail?: string;
}, nonce: string) {
    const targetOrigin = new URL(frontendUrl()).origin;
    const targetUrl = frontendUrl();
    const saved = payload.authorizationSaved && payload.catalogueRefreshed === false;
    const heading = saved ? "Authorization saved" : payload.success ? "Authorization complete" : "Authorization failed";
    const instruction = saved
        ? "Return to Mike and refresh the connector from Installed. You’re already authorized."
        : payload.success ? "You can return to Mike." : "Return to Mike and try connecting again.";
    // `detail` carries the attacker-controllable ?error= query value into this
    // inline script. JSON.stringify does not escape "<", so a payload of
    // "</script><script>…" would break out of the script element; escaping
    // "<" as its \u003c form keeps the string inside the JS literal. The CSP
    // nonce is the primary defense, but the popup now keeps a live
    // window.opener (COOP is relaxed on this route), so this is the belt to
    // that suspenders.
    const message = JSON.stringify({
        type: "mcp_oauth_result",
        ...payload,
    }).replace(/</g, "\\u003c");
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>MCP authorization</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #111827; background: #f9fafb; }
      main { max-width: 360px; padding: 24px; text-align: center; }
      p { color: #6b7280; }
    </style>
  </head>
  <body>
    <main>
      <h1>${heading}</h1>
      <p>${instruction}</p>
    </main>
    <script nonce="${nonce}">
      const message = ${message};
      const targetUrl = ${JSON.stringify(targetUrl)};
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage(message, ${JSON.stringify(targetOrigin)});
      }
      setTimeout(() => window.close(), ${payload.success ? 600 : 2500});
      ${
          payload.success
              ? "setTimeout(() => window.location.assign(targetUrl), 1000);"
              : ""
      }
    </script>
  </body>
</html>`;
}

function mcpOAuthPopupHeaders(nonce: string) {
    return {
        "Content-Security-Policy": [
            "default-src 'none'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'unsafe-inline'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ].join("; "),
        // The whole popup hand-off hinges on window.opener surviving until
        // this page has posted its result back to the app. Helmet's default
        // Cross-Origin-Opener-Policy of same-origin would move this document
        // into a fresh browsing-context group the moment the popup arrives
        // here from the (cross-origin) consent page — severing window.opener
        // and silently breaking the flow in every browser. This route opts
        // out; the strict CSP above still leaves the page unable to do
        // anything beyond its inline postMessage script.
        "Cross-Origin-Opener-Policy": "unsafe-none",
    };
}

/**
 * A Google route that answers 4xx with fixed text for a failure that may
 * still be ours (a query or crypto failure behind "try again"): reported as
 * a warning unless it is one of the integration's own user-facing answers.
 * These calls carry credentials, so the log keeps the redacted category
 * only; console.warn, because the event (when there is one) is already sent.
 */
function warnGoogleRoute(
    label: string,
    error: unknown,
    kind: ErrorKind,
    context: Record<string, unknown> = {},
): void {
    if (
        !(error instanceof GoogleDriveUserError) &&
        !(error instanceof GoogleWorkspaceError)
    ) {
        reportError(withKind(error, kind, label), {
            level: "warning",
            tags: { component: "http" },
        });
    }
    console.warn(label, { ...context, error: safeError(error) });
}

// POST /user/profile
userRouter.post("/profile", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const db = createServerSupabase();
    const result = await bootstrapUserProfile(db, userId);
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json({ ok: true });
}));

// Profile photos have the same account ownership boundary as other settings.
userRouter.put("/profile/photo", requireAuth, asyncRoute(async (req, res) => {
    const result = await setUserProfilePhoto(
        createServerSupabase(), res.locals.userId as string, req.body?.data_url,
    );
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

userRouter.delete("/profile/photo", requireAuth, asyncRoute(async (_req, res) => {
    const result = await setUserProfilePhoto(
        createServerSupabase(), res.locals.userId as string, null,
    );
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

// GET /user/lookup?email=person@example.com
userRouter.get("/lookup", requireAuth, asyncRoute(async (req, res) => {
    const email = typeof req.query.email === "string" ? req.query.email : "";
    if (!email.trim()) {
        return void res.status(400).json({ detail: "email is required" });
    }

    const db = createServerSupabase();
    res.json(await lookupUserByEmail(db, email));
}));

// ---------------------------------------------------------------------------
// Organization invitations — the recipient's side
// ---------------------------------------------------------------------------
//
// These live on /user rather than /orgs because the caller is not (yet) a
// member of the organization: an /orgs/:orgId route would have to answer
// "which org?" before it could answer "are you allowed to know?". Matching is
// by the authenticated account's email, which is what lets an invitation sent
// before signup be claimed the moment the account exists.

// GET /user/invitations — live invitations addressed to the caller's email.
userRouter.get("/invitations", requireAuth, asyncRoute(async (_req, res) => {
    const userEmail = res.locals.userEmail as string | undefined;
    const db = createServerSupabase();
    const result = await listMyInvitations(db, { userEmail });
    if (!result.ok) return sendOrgFailure(res, result);
    res.json(result.invitations);
}));

// POST /user/invitations/:invitationId/accept — join the organization.
userRouter.post(
    "/invitations/:invitationId/accept",
    requireAuth,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const db = createServerSupabase();
        const result = await acceptInvitation(db, {
            userId,
            userEmail,
            invitationId: req.params.invitationId,
        });
        if (!result.ok) return sendOrgFailure(res, result);
        res.json({ org_id: result.org_id, role: result.role });
    }),
);

// POST /user/invitations/:invitationId/decline
userRouter.post(
    "/invitations/:invitationId/decline",
    requireAuth,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const db = createServerSupabase();
        const result = await declineInvitation(db, {
            userId,
            userEmail,
            invitationId: req.params.invitationId,
        });
        if (!result.ok) return sendOrgFailure(res, result);
        res.status(204).send();
    }),
);

// GET /user/profile
userRouter.get("/profile", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const db = createServerSupabase();
    const result = await getUserProfile(db, userId);
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json(result.body);
}));

// PATCH /user/profile
userRouter.patch("/profile", requireAuth, asyncRoute(async (req, res) => {
    const userId = res.locals.userId as string;
    const parsed = validateProfilePayload(req.body);
    if (!parsed.ok) return void res.status(400).json({ detail: parsed.detail });

    const db = createServerSupabase();
    const result = await updateUserProfile(
        db,
        userId,
        parsed.update,
        parsed.routerModels,
    );
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json(result.body);
}));

// GET /user/custom-instructions
userRouter.get("/custom-instructions", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const result = await getCustomInstructions(createServerSupabase(), userId);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

// PUT /user/custom-instructions
userRouter.put("/custom-instructions", requireAuth, asyncRoute(async (req, res) => {
    const parsed = validateCustomInstructionsPayload(req.body);
    if (!parsed.ok) return void res.status(400).json({ detail: parsed.detail });

    const userId = res.locals.userId as string;
    const result = await saveCustomInstructions(
        createServerSupabase(),
        userId,
        parsed.content,
    );
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

// GET /user/response-style
userRouter.get("/response-style", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const result = await getResponseStyle(createServerSupabase(), userId);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

// PUT /user/response-style
userRouter.put("/response-style", requireAuth, asyncRoute(async (req, res) => {
    const parsed = validateResponseStylePayload(req.body);
    if (!parsed.ok) return void res.status(400).json({ detail: parsed.detail });

    const userId = res.locals.userId as string;
    const result = await saveResponseStyle(
        createServerSupabase(),
        userId,
        parsed.update,
    );
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(result.data);
}));

// GET /user/web-search
userRouter.get("/web-search", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const result = await getWebSearchSettings(createServerSupabase(), userId);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(webSearchSettingsResponse(result.data));
}));

// PUT /user/web-search
userRouter.put("/web-search", requireAuth, asyncRoute(async (req, res) => {
    const parsed = validateWebSearchPayload(req.body);
    if (!parsed.ok) return void res.status(400).json({ detail: parsed.detail });

    const userId = res.locals.userId as string;
    const result = await saveWebSearchSettings(
        createServerSupabase(),
        userId,
        parsed.update,
    );
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "private, no-store");
    res.json(webSearchSettingsResponse(result.data));
}));

// POST /user/onboarding
userRouter.post("/onboarding", requireAuth, asyncRoute(async (req, res) => {
    const parsed = validateOnboardingPayload(req.body);
    if (!parsed.ok) return void res.status(400).json({ detail: parsed.detail });

    const userId = res.locals.userId as string;
    const db = createServerSupabase();
    const result = await completeUserOnboarding(db, userId, parsed.update);
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json(result.body);
}));

// POST /user/security/password-set
// Record password capability only after verifying Supabase's auth.users row.
userRouter.post("/security/password-set", requireAuth, asyncRoute(async (_req, res) => {
    const userId = res.locals.userId as string;
    const db = createServerSupabase();
    const result = await recordPasswordSet(db, userId);
    if (!result.ok) {
        if (result.kind === "not_recorded")
            return void res.status(409).json({ detail: result.detail });
        return void sendInternalError(res, result.error);
    }
    res.json(result.body);
}));

// PATCH /user/security/mfa-login
userRouter.patch(
    "/security/mfa-login",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const parsed = readBooleanBodyField(req.body, "enabled");
        if (!parsed.ok)
            return void res.status(400).json({ detail: parsed.detail });

        const db = createServerSupabase();
        const result = await setMfaOnLogin(db, userId, parsed.value);
        if (!result.ok) {
            if (result.kind === "no_factor")
                return void res.status(400).json({ detail: result.detail });
            return void sendInternalError(res, result.error);
        }
        res.json(result.body);
    }),
);

// GET /user/api-keys
userRouter.get("/api-keys", requireAuth, asyncRoute(async (_req, res) => {
    setOperation("settings.keys");
    const userId = res.locals.userId as string;
    const db = createServerSupabase();
    const status = await getApiKeyStatus(db, userId);
    res.json(status);
}));

// PUT /user/api-keys/:provider
userRouter.put(
    "/api-keys/:provider",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.keys");
        const userId = res.locals.userId as string;
        const provider = normalizeApiKeyProvider(req.params.provider);
        if (!provider)
            return void res
                .status(400)
                .json({ detail: "Unsupported provider" });
        // A connector, with a token per workspace: see /integrations/courtlistener.
        if (provider === "courtlistener")
            return void res.status(400).json({
                detail: "Manage CourtListener in Settings → Connectors.",
            });

        const apiKey =
            typeof req.body?.api_key === "string" ? req.body.api_key : null;
        const settings =
            req.body && typeof req.body === "object"
                ? (req.body as { settings?: unknown }).settings
                : undefined;
        const db = createServerSupabase();
        const result = await saveApiKey(db, {
            userId,
            provider,
            apiKey,
            settings,
        });
        if (!result.ok) {
            if (result.kind === "save_failed") {
                return void sendInternalError(res, result.error);
            }
            return void res.status(400).json({ detail: result.detail });
        }
        res.json(result.status);
    }),
);

// PATCH /user/api-keys/:provider — retain the key while disabling its provider.
userRouter.patch(
    "/api-keys/:provider",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.keys");
        const provider = normalizeApiKeyProvider(req.params.provider);
        if (
            !provider ||
            provider === "courtlistener" ||
            isWebSearchBackend(provider) ||
            typeof req.body?.enabled !== "boolean"
        ) {
            return void res.status(400).json({ detail: "A supported provider and boolean enabled value are required." });
        }
        const result = await setApiKeyEnabled(
            createServerSupabase(),
            res.locals.userId as string,
            provider,
            req.body.enabled,
        );
        if (!result.ok) return sendServiceFailure(res, result);
        res.json(result.data);
    }),
);

// GET /user/mcp-connectors
userRouter.get("/mcp-connectors", requireAuth, asyncRoute(async (req, res) => {
    setOperation("settings.connectors");
    const owner = await connectorOwner(req, res);
    if (!owner) return;
    const db = createServerSupabase();
    const result = await listMcpConnectors(db, owner);
    if (!result.ok) return void sendInternalError(res, result.error);
    res.json(result.connectors);
}));

// GET /user/mcp-connectors/:connectorId
userRouter.get(
    "/mcp-connectors/:connectorId",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.connectors");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const result = await getMcpConnector(
            db,
            userId,
            req.params.connectorId,
        );
        if (!result.ok)
            return void res
                .status(404)
                .json({ detail: "Connector not found" });
        res.json(result.connector);
    }),
);

// POST /user/mcp-connectors
userRouter.post(
    "/mcp-connectors",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("mcp.connect");
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        const name = typeof req.body?.name === "string" ? req.body.name : "";
        const serverUrl =
            typeof req.body?.serverUrl === "string" ? req.body.serverUrl : "";
        const bearerToken =
            typeof req.body?.bearerToken === "string"
                ? req.body.bearerToken
                : null;
        const headers =
            req.body?.headers &&
            typeof req.body.headers === "object" &&
            !Array.isArray(req.body.headers)
                ? (req.body.headers as Record<string, unknown>)
                : undefined;
        const db = createServerSupabase();
        const result = await createMcpConnector(db, owner, {
            name,
            serverUrl,
            bearerToken,
            headers,
        });
        if (!result.ok) {
            if (result.kind === "setup")
                return void res
                    .status(400)
                    .json({ code: result.code, detail: result.detail });
            if (result.kind === "superseded") return void res.status(409).json({
                code: "mcp_refresh_superseded", connectorId: result.connectorId,
                detail: "Another connector refresh or configuration change superseded this attempt.",
            });
            if (result.kind === "cleanup")
                return void res.status(409).json({
                    code: "connector_cleanup_failed",
                    connectorId: result.connectorId,
                    detail:
                        "Connector validation failed, and the incomplete connector could not be removed. Remove it from Installed before trying again.",
                });
            return void res.status(400).json({
                detail: "Connector settings are invalid or the server could not be reached.",
            });
        }
        res.status(201).json({
            connector: result.connector,
            oauthRequired: result.oauthRequired,
        });
    }),
);

// PATCH /user/mcp-connectors/:connectorId
userRouter.patch(
    "/mcp-connectors/:connectorId",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.connectors");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const body = req.body ?? {};
        if (body.readOnly !== undefined && typeof body.readOnly !== "boolean")
            return void res.status(400).json({ detail: "readOnly must be a boolean." });
        const result = await updateMcpConnector(
            db,
            userId,
            req.params.connectorId,
            {
                ...(typeof body.name === "string" ? { name: body.name } : {}),
                ...(typeof body.serverUrl === "string"
                    ? { serverUrl: body.serverUrl }
                    : {}),
                ...(typeof body.enabled === "boolean"
                    ? { enabled: body.enabled }
                    : {}),
                ...(typeof body.readOnly === "boolean" ? { readOnly: body.readOnly } : {}),
                ...(typeof body.requireWriteApproval === "boolean"
                    ? { requireWriteApproval: body.requireWriteApproval }
                    : {}),
                ...("bearerToken" in body
                    ? {
                          bearerToken:
                              typeof body.bearerToken === "string"
                                  ? body.bearerToken
                                  : null,
                      }
                    : {}),
                ...("headers" in body
                    ? {
                          headers:
                              body.headers &&
                              typeof body.headers === "object" &&
                              !Array.isArray(body.headers)
                                  ? (body.headers as Record<string, unknown>)
                                  : {},
                      }
                    : {}),
            },
        );
        if (!result.ok)
            return void res.status(400).json({
                detail: "Connector settings are invalid or the server could not be reached.",
            });
        res.json(result.connector);
    }),
);

// DELETE /user/mcp-connectors/:connectorId
userRouter.delete(
    "/mcp-connectors/:connectorId",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.connectors");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const result = await deleteMcpConnector(
            db,
            userId,
            req.params.connectorId,
        );
        if (!result.ok) return void sendInternalError(res, result.error);
        res.status(204).send();
    }),
);

// POST /user/mcp-connectors/:connectorId/oauth/start
userRouter.post(
    "/mcp-connectors/:connectorId/oauth/start",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("mcp.connect");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const redirectUri = `${backendPublicUrl(req)}/user/mcp-connectors/oauth/callback`;
        const result = await startMcpConnectorOAuth(
            db,
            userId,
            req.params.connectorId,
            redirectUri,
        );
        if (!result.ok) {
            if (result.kind === "setup")
                return void res
                    .status(400)
                    .json({ code: result.code, detail: result.detail });
            return void res.status(400).json({
                detail: "Connector authorization could not be started.",
            });
        }
        // The result page is served by the web app's /api gateway (see the
        // callback below), so its message comes from the web app's origin.
        res.json({
            ...result.result,
            callbackOrigin: new URL(frontendUrl()).origin,
        });
    }),
);

// The provider may return to an API origin that cannot see the web session
// cookie. Relay only the OAuth parameters to the fixed frontend gateway;
// completion there requires the signed-in user who started the flow.
// GET /user/mcp-connectors/oauth/callback
userRouter.get("/mcp-connectors/oauth/callback", (req, res) => {
    const finish = new URL(
        frontendUrl("/api/user/mcp-connectors/oauth/finish"),
    );
    for (const key of ["state", "code", "error", "iss", "scope"]) {
        if (typeof req.query[key] === "string")
            finish.searchParams.set(key, req.query[key]);
    }
    // COOP applies to redirects too: the default same-origin here would
    // sever window.opener before the finish page can post its result.
    res.set("Cache-Control", "no-store")
        .set("Referrer-Policy", "no-referrer")
        .set("Cross-Origin-Opener-Policy", "unsafe-none")
        .redirect(303, finish.toString());
});

// GET /user/mcp-connectors/oauth/finish
userRouter.get("/mcp-connectors/oauth/finish", requireAuth, asyncRoute(async (req, res) => {
    setOperation("mcp.connect");
    res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer");
    const nonce = crypto.randomBytes(16).toString("base64");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const error =
        typeof req.query.error === "string" ? req.query.error : undefined;
    const db = createServerSupabase();
    try {
        if (error) throw new Error(error);
        if (!state || !code)
            throw new Error("OAuth callback is missing state or code.");
        const result = await completeUserMcpConnectorOAuth(
            res.locals.userId as string,
            state,
            code,
            db,
        );
        res.set(mcpOAuthPopupHeaders(nonce))
            .type("html")
            .send(
                mcpOAuthPopupHtml(
                    {
                        success: true,
                        connectorId: result.connectorId,
                    },
                    nonce,
                ),
            );
    } catch (err) {
        if (err instanceof McpOAuthCatalogueError) {
            res.set(mcpOAuthPopupHeaders(nonce)).type("html").send(mcpOAuthPopupHtml({
                success: false, authorizationSaved: true, catalogueRefreshed: false,
                connectorId: err.connectorId,
                detail: "Authorization was saved, but tools were not refreshed. Refresh the connector from Installed; do not repeat authorization.",
            }, nonce));
            return;
        }
        // The popup only ever shows a fixed, sanitized string. The operator
        // gets both the raw message and the concise diagnostic — the SDK
        // embeds entire server response bodies, including HTML error pages,
        // in its messages, so the concise form is what is actually readable.
        // A consent the user denied (`error` in the query) is theirs, not an
        // event; everything else is reported once, under its kind, and the
        // console bridge knows the logged object is already sent.
        const failure = new AppError(
            "mcp.setup_failed",
            "connector OAuth callback failed",
            { cause: err },
        );
        if (!error) reportError(failure, { level: "warning", tags: { component: "http" } });
        (error ? console.warn : console.error)("[user/mcp-connectors] oauth callback failed", {
            error: failure,
            diagnostic: conciseMcpErrorMessage(err),
            stateHash: shortHash(state),
            hasCode: !!code,
            hasError: !!error,
            issuer:
                typeof req.query.iss === "string" ? req.query.iss : undefined,
            scope:
                typeof req.query.scope === "string"
                    ? req.query.scope
                    : undefined,
        });
        res.status(400)
            .set(mcpOAuthPopupHeaders(nonce))
            .type("html")
            .send(
                mcpOAuthPopupHtml(
                    {
                        success: false,
                        detail: "Connector authorization could not be completed.",
                    },
                    nonce,
                ),
            );
    }
}));

// ---------------------------------------------------------------------------
// Native Google Drive integration (first-party, GA Drive REST API — no MCP
// preview program required). One connection per user; the popup pages reuse
// the MCP OAuth popup renderer.
// ---------------------------------------------------------------------------

// GET /user/integrations/google-drive
userRouter.get("/integrations/google-drive", requireAuth, async (req, res) => {
    setOperation("google.drive");
    const owner = await connectorOwner(req, res);
    if (!owner) return;
    try {
        // The card shows the exact redirect URI to register while the client
        // is not configured yet, so the operator never has to guess it. In
        // production backendPublicUrl throws without API_PUBLIC_URL; that is
        // a deployment error to report as "unknown", not a status failure.
        let redirectUri: string | null = null;
        try {
            redirectUri = `${backendPublicUrl(req)}/user/integrations/google-drive/oauth/callback`;
        } catch {
            redirectUri = null;
        }
        res.json({
            ...(await getGoogleDriveStatus(owner, createServerSupabase())),
            redirectUri,
        });
    } catch (err) {
        sendInternalError(
            res,
            withKind(err, "db.query_failed", "Google Drive status could not be loaded"),
        );
    }
});

// POST /user/integrations/google-drive/oauth/start
userRouter.post(
    "/integrations/google-drive/oauth/start",
    requireAuth,
    async (req, res) => {
        setOperation("google.drive");
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        try {
            const redirectUri = `${backendPublicUrl(req)}/user/integrations/google-drive/oauth/callback`;
            const result = await startGoogleDriveOAuth(
                owner,
                redirectUri,
                createServerSupabase(),
            );
            res.json(result);
        } catch (err) {
            // A service the operator switched off is not a setup problem
            // the user can fix: say so, with no consent URL to open.
            if (err instanceof GoogleDriveUnavailableError)
                return void res
                    .status(404)
                    .json({ code: err.code, detail: err.message });
            // Same allowlist as the MCP start route: only the repo-authored
            // setup instructions reach the browser verbatim. A DB or crypto
            // failure here must not echo its message to the client.
            if (err instanceof ConnectorSetupError) {
                return void res
                    .status(400)
                    .json({ code: err.code, detail: err.message });
            }
            warnGoogleRoute("[google-drive] oauth start failed", err, "google.auth_failed", { userId: owner.userId });
            res.status(400).json({
                detail: "Google Drive authorization could not be started.",
            });
        }
    },
);

// Google may return to a separate API origin that cannot receive the web
// session cookie. Relay only OAuth parameters to our fixed frontend gateway;
// completion there requires the same authenticated Mike user who started it.
for (const provider of ["google-drive", "gmail", "google-calendar"]) {
    userRouter.get(`/integrations/${provider}/oauth/callback`, (req, res) => {
        const finish = new URL(
            frontendUrl(`/api/user/integrations/${provider}/oauth/finish`),
        );
        for (const key of ["state", "code", "error"]) {
            if (typeof req.query[key] === "string")
                finish.searchParams.set(key, req.query[key]);
        }
        res.set("Cache-Control", "no-store")
            .set("Referrer-Policy", "no-referrer")
            .redirect(303, finish.toString());
    });
    userRouter.use(`/integrations/${provider}/oauth/finish`, (_req, res, next) => {
        res.set("Cache-Control", "no-store")
            .set("Referrer-Policy", "no-referrer");
        next();
    });
}

// GET /user/integrations/google-drive/oauth/finish
userRouter.get(
    "/integrations/google-drive/oauth/finish",
    requireAuth,
    async (req, res) => {
        setOperation("google.drive");
        const nonce = crypto.randomBytes(16).toString("base64");
        const state =
            typeof req.query.state === "string" ? req.query.state : "";
        const code = typeof req.query.code === "string" ? req.query.code : "";
        const error =
            typeof req.query.error === "string" ? req.query.error : undefined;
        try {
            if (error) throw new Error(error);
            if (!state || !code)
                throw new Error("OAuth callback is missing state or code.");
            await completeGoogleDriveOAuth(
                res.locals.userId, state, code, createServerSupabase(),
            );
            res.set(mcpOAuthPopupHeaders(nonce))
                .type("html")
                .send(
                    mcpOAuthPopupHtml(
                        { success: true, connectorId: "google-drive" },
                        nonce,
                    ),
                );
        } catch (err) {
            // A consent the user denied is theirs, not an event.
            if (!error)
                warnGoogleRoute("[google-drive] oauth callback failed", err, "google.auth_failed", {
                    hasCode: !!code,
                });
            else log.warn("google-drive", "oauth callback denied", { hasCode: !!code });
            res.status(400)
                .set(mcpOAuthPopupHeaders(nonce))
                .type("html")
                .send(
                    mcpOAuthPopupHtml(
                        {
                            success: false,
                            detail: "Google Drive authorization could not be completed. Return to Mike and try again.",
                        },
                        nonce,
                    ),
                );
        }
    },
);

// DELETE /user/integrations/google-drive
userRouter.delete(
    "/integrations/google-drive",
    requireAuth,
    async (req, res) => {
        setOperation("google.drive");
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        try {
            await disconnectGoogleDrive(owner, createServerSupabase());
            res.status(204).end();
        } catch (err) {
            sendInternalError(
                res,
                withKind(err, "db.query_failed", "Google Drive could not be disconnected"),
            );
        }
    },
);

// POST /user/integrations/google-drive/picker-session — a short-lived access
// token plus the Picker's browser key and app id. no-store: the token must not
// sit in any cache.
userRouter.post(
    "/integrations/google-drive/picker-session",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("google.drive");
        res.set("Cache-Control", "no-store");
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        try {
            res.json(
                await createGoogleDrivePickerSession(
                    owner,
                    createServerSupabase(),
                ),
            );
        } catch (err) {
            // Repo-authored messages: not set up or switched off by the
            // operator (404), or not connected, turned off or revoked (409).
            if (err instanceof GoogleDriveUserError) {
                return void res
                    .status(
                        err instanceof GoogleDrivePickerUnavailableError ||
                            err instanceof GoogleDriveUnavailableError
                            ? 404
                            : 409,
                    )
                    .json({
                        ...(err.code ? { code: err.code } : {}),
                        detail: err.message,
                    });
            }
            // Token refresh talks to Google with credentials: the event
            // carries the kind and Google's status, never the provider's
            // message.
            sendInternalError(
                res,
                withKind(err, "google.api_failed", "Google Drive Picker session failed"),
            );
        }
    }),
);

// PATCH /user/integrations/google-drive — { enabled?, requireWriteApproval? }
userRouter.patch(
    "/integrations/google-drive",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("google.drive");
        const userId = res.locals.userId as string;
        for (const key of ["enabled", "requireWriteApproval", "readOnly"]) {
            if (req.body?.[key] !== undefined && typeof req.body[key] !== "boolean")
                return void res.status(400).json({ detail: `${key} must be a boolean.` });
        }
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        const db = createServerSupabase();
        try {
            await updateGoogleDriveSettings(
                owner,
                { enabled: req.body?.enabled, requireWriteApproval: req.body?.requireWriteApproval, readOnly: req.body?.readOnly },
                db,
            );
            res.json(await getGoogleDriveStatus(owner, db));
        } catch (err) {
            warnGoogleRoute("[google-drive] settings update failed", err, "db.query_failed", { userId });
            res.status(409).json({
                detail: "Google Drive settings could not be saved. Reload and try again.",
            });
        }
    }),
);

// PATCH /user/integrations/google-drive/tools/:toolName — { enabled }
userRouter.patch(
    "/integrations/google-drive/tools/:toolName",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("google.drive");
        const userId = res.locals.userId as string;
        if (typeof req.body?.enabled !== "boolean")
            return void res
                .status(400)
                .json({ detail: "enabled must be a boolean." });
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        const db = createServerSupabase();
        try {
            await setGoogleDriveToolEnabled(
                owner,
                String(req.params.toolName),
                req.body.enabled,
                db,
            );
            res.json(await getGoogleDriveStatus(owner, db));
        } catch (err) {
            warnGoogleRoute("[google-drive] tool update failed", err, "db.query_failed", { userId });
            res.status(409).json({
                detail: "Google Drive tool settings could not be saved. Reload and try again.",
            });
        }
    }),
);

// Cancel only this user's pending attempt; never disconnect an existing grant.
userRouter.post(
    "/integrations/google-drive/oauth/cancel",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("google.drive");
        const state = req.body?.state;
        if (typeof state !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(state)) {
            return void res
                .status(400)
                .json({
                    detail: "Invalid Google Drive authorization attempt.",
                });
        }
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        try {
            await cancelGoogleDriveOAuth(
                owner,
                state,
                createServerSupabase(),
            );
            res.status(204).end();
        } catch (error) {
            sendInternalError(
                res,
                withKind(error, "db.query_failed", "Google Drive authorization could not be cancelled"),
            );
        }
    }),
);

// Gmail and Calendar are explicit integrations, independent of sign-in.
for (const provider of ["gmail", "google-calendar"] as const) {
    const path = `/integrations/${provider}`;
    const callback = (req: Parameters<typeof backendPublicUrl>[0]) =>
        `${backendPublicUrl(req)}/user${path}/oauth/callback`;
    const operation = provider === "gmail" ? "google.gmail" : "google.calendar";
    /** The user's answer: the integration's own fixed text, or a generic one. */
    const message = (error: unknown) =>
        error instanceof GoogleWorkspaceError
            ? error.message
            : "Google integration request failed. Please try again.";
    /** A 4xx answer whose cause may still be ours: reported as a warning. */
    const report = (error: unknown, kind: ErrorKind) => {
        warnGoogleRoute("[google-workspace] request failed", error, kind, { provider });
        return message(error);
    };
    userRouter.get(
        path,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            let redirectUri: string | null = null;
            try {
                redirectUri = callback(req);
            } catch {
                /* deployment config absent */
            }
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            try {
                res.json({
                    ...(await workspaceConnectorStatus(
                        createServerSupabase(),
                        owner,
                        provider,
                    )),
                    redirectUri,
                });
            } catch (error) {
                sendInternalError(
                    res,
                    withKind(error, "db.query_failed", "Google connector status could not be loaded"),
                );
            }
        }),
    );
    userRouter.post(
        `${path}/oauth/start`,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            try {
                assertWorkspaceProviderAvailable(provider);
                res.json(
                    await startWorkspaceOAuth(
                        createServerSupabase(),
                        owner,
                        provider,
                        callback(req),
                    ),
                );
            } catch (error) {
                // A service the operator switched off is not a setup problem
                // the user can fix: say so, with no consent URL to open.
                if (error instanceof GoogleWorkspaceUnavailableError)
                    return void res
                        .status(404)
                        .json({ code: "connector_unavailable", detail: error.message });
                // As for Slack and Drive: only repo-authored setup steps reach
                // the browser verbatim, under their machine-readable code.
                if (error instanceof ConnectorSetupError) {
                    // Operator setup, not a fault: a log line, never an event.
                    log.warn("google-workspace", "setup required", {
                        provider,
                    });
                    return void res
                        .status(400)
                        .json({ code: error.code, detail: error.message });
                }
                res.status(400).json({ detail: report(error, "google.auth_failed") });
            }
        }),
    );
    userRouter.get(
        `${path}/oauth/finish`,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            const nonce = crypto.randomBytes(16).toString("base64");
            res.set(mcpOAuthPopupHeaders(nonce)).type(
                "html",
            );
            try {
                if (
                    req.query.error ||
                    typeof req.query.state !== "string" ||
                    typeof req.query.code !== "string"
                )
                    throw new GoogleWorkspaceError(
                        "Google authorization was cancelled or incomplete.",
                    );
                await completeWorkspaceOAuth(
                    createServerSupabase(),
                    res.locals.userId,
                    provider,
                    req.query.state,
                    req.query.code,
                );
                res.send(
                    mcpOAuthPopupHtml(
                        { success: true, connectorId: provider },
                        nonce,
                    ),
                );
            } catch (error) {
                report(error, "google.auth_failed");
                res.status(400).send(
                    mcpOAuthPopupHtml(
                        {
                            success: false,
                            detail: "Google authorization could not be completed. Return to Mike and try again.",
                        },
                        nonce,
                    ),
                );
            }
        }),
    );
    userRouter.post(
        `${path}/oauth/cancel`,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            if (
                typeof req.body?.state !== "string" ||
                !/^[A-Za-z0-9_-]{32}$/.test(req.body.state)
            )
                return void res
                    .status(400)
                    .json({ detail: "Invalid authorization attempt." });
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            try {
                await cancelWorkspaceOAuth(
                    createServerSupabase(),
                    owner,
                    provider,
                    req.body.state,
                );
                res.status(204).end();
            } catch (error) {
                sendInternalError(
                    res,
                    withKind(error, "db.query_failed", "Google authorization could not be cancelled"),
                );
            }
        }),
    );
    // PATCH /user/integrations/:provider — { enabled?, requireWriteApproval? }
    userRouter.patch(
        path,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            const body = req.body ?? {};
            for (const key of ["enabled", "requireWriteApproval", "readOnly"]) {
                if (body[key] !== undefined && typeof body[key] !== "boolean")
                    return void res
                        .status(400)
                        .json({ detail: `${key} must be a boolean.` });
            }
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            const db = createServerSupabase();
            try {
                await updateWorkspaceSettings(db, owner, provider, {
                    enabled: body.enabled,
                    requireWriteApproval: body.requireWriteApproval,
                    readOnly: body.readOnly,
                });
                res.json(
                    await workspaceConnectorStatus(db, owner, provider),
                );
            } catch (error) {
                res.status(409).json({ detail: report(error, "db.query_failed") });
            }
        }),
    );
    // PATCH /user/integrations/:provider/tools/:toolName — { enabled }
    userRouter.patch(
        `${path}/tools/:toolName`,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            const toolName = String(req.params.toolName);
            if (typeof req.body?.enabled !== "boolean")
                return void res
                    .status(400)
                    .json({ detail: "enabled must be a boolean." });
            if (!workspaceToolList(provider, null).some((t) => t.name === toolName))
                return void res.status(404).json({ detail: "Unknown tool." });
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            const db = createServerSupabase();
            try {
                await setWorkspaceToolEnabled(
                    db,
                    owner,
                    provider,
                    toolName,
                    req.body.enabled,
                );
                res.json(
                    await workspaceConnectorStatus(db, owner, provider),
                );
            } catch (error) {
                res.status(409).json({ detail: report(error, "db.query_failed") });
            }
        }),
    );
    userRouter.delete(
        path,
        requireAuth,
        asyncRoute(async (req, res) => {
            setOperation(operation);
            const owner = await connectorOwner(req, res);
            if (!owner) return;
            try {
                await disconnectWorkspace(
                    createServerSupabase(),
                    owner,
                    provider,
                );
                res.status(204).end();
            } catch (error) {
                sendInternalError(
                    res,
                    withKind(error, "db.query_failed", "Google connector could not be disconnected"),
                );
            }
        }),
    );
}
// ---------------------------------------------------------------------------
// CourtListener: the switch and the user's own token for one workspace. An
// organization's token is managed by its admins with its other API keys.
// ---------------------------------------------------------------------------

// GET /user/integrations/courtlistener
userRouter.get(
    "/integrations/courtlistener",
    requireAuth,
    asyncRoute(async (req, res) => {
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        res.json(
            await courtListenerConnectorStatus(createServerSupabase(), owner),
        );
    }),
);

// PATCH /user/integrations/courtlistener — { enabled }
userRouter.patch(
    "/integrations/courtlistener",
    requireAuth,
    asyncRoute(async (req, res) => {
        const parsed = readBooleanBodyField(req.body, "enabled");
        if (!parsed.ok)
            return void res.status(400).json({ detail: parsed.detail });
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        res.json(
            await setCourtListenerEnabled(
                createServerSupabase(),
                owner,
                parsed.value,
            ),
        );
    }),
);

// PUT /user/integrations/courtlistener/token — { token }
userRouter.put(
    "/integrations/courtlistener/token",
    requireAuth,
    asyncRoute(async (req, res) => {
        const token =
            typeof req.body?.token === "string" ? req.body.token.trim() : "";
        if (!token || token.length > 512)
            return void res
                .status(400)
                .json({ detail: "A CourtListener API token is required." });
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        res.json(
            await setCourtListenerToken(createServerSupabase(), owner, token),
        );
    }),
);

// DELETE /user/integrations/courtlistener/token
userRouter.delete(
    "/integrations/courtlistener/token",
    requireAuth,
    asyncRoute(async (req, res) => {
        const owner = await connectorOwner(req, res);
        if (!owner) return;
        res.json(
            await setCourtListenerToken(createServerSupabase(), owner, null),
        );
    }),
);

// POST /user/mcp-connectors/:connectorId/refresh-tools
userRouter.post(
    "/mcp-connectors/:connectorId/refresh-tools",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("mcp.refresh");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const result = await refreshMcpConnectorTools(
            db,
            userId,
            req.params.connectorId,
        );
        if (!result.ok) {
            // NOT a 401: since authentication moved to HttpOnly cookies the
            // browser treats every 401 from this API as "your Mike session is
            // gone" and logs the user out (frontend authenticatedFetch). This
            // is the UPSTREAM server wanting authorization, and the Mike
            // session is fine — 409 says "the connector is not in a state
            // where tools can be listed"; the client keys on `code`.
            if (result.kind === "superseded") return void res.status(409).json({
                code: "mcp_refresh_superseded", detail: "Another connector refresh or configuration change superseded this attempt.",
            });
            if (result.kind === "oauth_required")
                return void res.status(409).json({
                    code: result.code,
                    detail: "This connector needs to be authorized again.",
                });
            return void res.status(400).json({
                detail: "Connector tools could not be refreshed.",
            });
        }
        res.json(result.connector);
    }),
);

// PATCH /user/mcp-connectors/:connectorId/tools/:toolId
userRouter.patch(
    "/mcp-connectors/:connectorId/tools/:toolId",
    requireAuth,
    asyncRoute(async (req, res) => {
        setOperation("settings.connectors");
        const userId = res.locals.userId as string;
        const parsed = readBooleanBodyField(req.body, "enabled");
        if (!parsed.ok)
            return void res.status(400).json({ detail: parsed.detail });

        const db = createServerSupabase();
        const result = await setMcpToolEnabled(
            db,
            userId,
            req.params.connectorId,
            req.params.toolId,
            parsed.value,
        );
        if (!result.ok)
            return void res.status(400).json({
                detail: "Connector tool settings could not be updated.",
            });
        res.json(result.connector);
    }),
);

// DELETE /user/account
userRouter.delete(
    "/account",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (_req, res) => {
        setOperation("account.delete");
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const token = res.locals.token as string | undefined;
        const db = createServerSupabase();
        const result = await deleteUserAccount(db, userId, userEmail, token);
        if (!result.ok) {
            if ("kind" in result && result.kind === "org_successor_required")
                return void res.status(409).json({
                    code: "org_successor_required",
                    detail: describeAccountDeletionBlockers(result.blockers),
                    organizations: result.blockers,
                });
            return void sendInternalError(res, result.error);
        }
        res.status(204).send();
    }),
);

// Settings' "Delete all" actions and exports work on one workspace:
// `workspace` names it, "personal" or an organization the caller belongs to.
// Absent means Personal, as for the caller's memory, so a client that
// predates the parameter never reaches beyond it. In an organization the
// action must also be one its owners allow members (owners always may).
// Answers for an unknown workspace or a refused action itself and returns
// null.
async function dataActionWorkspace(
    db: Db,
    userId: string,
    raw: unknown,
    action: MemberDataAction,
    res: Response,
): Promise<{ orgId: string | null } | null> {
    const resolved = await resolveWorkspaceFilter(db, userId, raw);
    if (!resolved.ok) {
        sendWorkspaceFailure(res, resolved);
        return null;
    }
    const orgId =
        resolved.workspace && resolved.workspace !== PERSONAL_WORKSPACE
            ? resolved.workspace
            : null;
    if (orgId && !(await memberDataActionAllowed(db, userId, orgId, action))) {
        res.status(403).json({
            detail:
                action === "export"
                    ? "This organization's owners have not allowed members to export their data."
                    : "This organization's owners have not allowed members to delete their data in bulk.",
            code: "member_data_action_disabled",
        });
        return null;
    }
    return { orgId };
}

// DELETE /user/chats?workspace=
// Deletes what the caller could delete one chat at a time and answers
// { deleted, kept }: a chat they started where they are now a Viewer stays.
userRouter.delete(
    "/chats",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deleteUserChats(db, userId, userEmail, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/projects?workspace=
// Answers { deleted, kept }, like the other bulk deletes; kept is always 0.
userRouter.delete(
    "/projects",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deleteUserProjectsData(db, userId, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/tabular-reviews?workspace=
// Deletes the caller's reviews they Own and answers { deleted, kept }: one
// in a project where they are an Editor or Viewer stays.
userRouter.delete(
    "/tabular-reviews",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deleteUserTabularReviews(db, userId, userEmail, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/library?workspace=
// Every library file and template the user keeps in the workspace, and its
// folders. Project documents and skill assets are not the library's.
// Answers { deleted, kept }, like the other bulk deletes; kept is always 0.
userRouter.delete(
    "/library",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deleteUserLibrary(db, userId, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/playbooks?workspace=
// The playbooks the user created in the workspace, the reviews they ran
// there and their finished imports. Deletes what the caller could delete
// one at a time and answers { deleted, kept }: a playbook they no longer
// own, or a review still running, stays.
userRouter.delete(
    "/playbooks",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const userEmail = res.locals.userEmail as string | undefined;
        const result = await deleteUserPlaybooks(db, userId, userEmail, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/skills?workspace=
// The skills the user created in the workspace, with their assets. Answers
// { deleted, kept }: a skill they are no longer an Owner of stays.
userRouter.delete(
    "/skills",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const userEmail = res.locals.userEmail as string | undefined;
        const result = await deleteUserSkills(db, userId, userEmail, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.json({ deleted: result.deleted, kept: result.kept });
    }),
);

// DELETE /user/data?workspace=
// Everything each DELETE route here reaches, in one request: the user's
// projects, chats, tabular reviews, library, playbooks, skills and memory
// in the workspace. The account itself stays. Answers what each kind
// deleted and kept, { projects, chats, tabular_reviews, library, playbooks,
// skills, exports }, each { deleted, kept }: an export still being built is
// canceled.
userRouter.delete(
    "/data",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deleteUserWorkspaceData(db, userId, userEmail, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        const { ok: _ok, ...outcome } = result;
        res.json(outcome);
    }),
);

// DELETE /user/memories?workspace=
// Wipes the user's own memory for the workspace and, in Personal, memories
// belonging to private projects they created. Organization and merely
// shared projects are intentionally outside this destructive action.
userRouter.delete(
    "/memories",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const workspace = await dataActionWorkspace(db, userId, req.query.workspace, "delete", res);
        if (!workspace) return;
        const result = await deletePrivateMemories(db, userId, workspace.orgId);
        if (!result.ok) return void sendInternalError(res, result.error);
        res.status(204).send();
    }),
);

// ---------------------------------------------------------------------------
// Async exports (durable): POST creates a DB-queue job that builds the
// export off the request thread; GET polls it; the download endpoint streams
// the finished artifact, so a large export can neither time out the request
// nor die with a dropped tab.
// Artifacts expire after 24 hours (the runner's retention sweep deletes the
// file and the job row).

// POST /user/exports  { type, params? }
userRouter.post(
    "/exports",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        setOperation("export.build");
        const userId = res.locals.userId as string;
        const userEmail = res.locals.userEmail as string | undefined;
        const body = (req.body ?? {}) as {
            type?: string;
            params?: Record<string, unknown>;
        };
        // Validated before the Supabase client is constructed, so a bad
        // request is a 400 rather than a connection-time failure.
        const parsed = validateExportRequest({ userId, userEmail, body });
        if (!parsed.ok)
            return void res.status(400).json({ detail: parsed.detail });

        // Nothing on this process will ever drain db_jobs, so a 202 would be
        // a receipt for work that cannot happen — and worse than useless: the
        // pending row holds the (user, type) dedupe key forever, so the user
        // could never successfully start that export again, even after an
        // operator turns the runner back on. Refuse instead: exports answer
        // 503 until the runner is enabled (production must keep it on; see
        // docs/memory.md).
        if (!dbJobsEnabled())
            return void res.status(503).json({
                detail: "Exports are temporarily unavailable. Please try again later.",
            });

        const db = createServerSupabase();
        // Settings' exports cover one workspace, `params.workspace`.
        let payload = parsed.payload;
        if (isWorkspaceExportType(parsed.type)) {
            const workspace = await dataActionWorkspace(
                db,
                userId,
                body.params?.workspace,
                "export",
                res,
            );
            if (!workspace) return;
            payload = { ...payload, orgId: workspace.orgId };
        }
        const result = await startUserExport(db, {
            userId,
            type: parsed.type,
            payload,
        });
        if (!result.ok) {
            if (result.forbidden)
                return void res.status(403).json({ detail: result.detail });
            return void sendInternalError(res, result.error);
        }
        res.status(202).json({ export_id: result.exportId });
    }),
);

// GET /user/exports/:exportId — poll until status is "done", then fetch
// GET /user/exports/:exportId/download.
userRouter.get(
    "/exports/:exportId",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        setOperation("export.build");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        const result = await getUserExportStatus(
            db,
            req.params.exportId,
            userId,
        );
        if (!result.ok)
            return void res.status(404).json({ detail: "Export not found" });
        res.json(result.body);
    }),
);

// GET /user/exports/:exportId/download — stream the finished artifact, whatever
// its size: a documents ZIP or an "Export all" part can be far past what Mike
// reads into memory.
// Authenticated + ownership-checked on every request (unlike /download/:token,
// which only serves paths backed by a document_versions row and would 404 on
// an export artifact); artifacts expire after 24h.
userRouter.get(
    "/exports/:exportId/download",
    requireAuth,
    requireMfaIfEnrolled,
    asyncRoute(async (req, res) => {
        setOperation("export.build");
        const userId = res.locals.userId as string;
        const db = createServerSupabase();
        // ?part=N picks one part of an archive split into parts.
        const rawPart = req.query.part;
        const part = rawPart === undefined ? 1 : Number(rawPart);
        if (!Number.isInteger(part) || part < 1)
            return void res.status(400).json({ detail: "part must be a positive whole number" });
        const result = await loadUserExportArtifact(
            db,
            req.params.exportId,
            userId,
            part,
        );
        if (!result.ok)
            return void res.status(404).json({
                detail:
                    result.kind === "expired"
                        ? "Export expired"
                        : "Export not found",
            });
        await sendObjectDownload(req, res, result.download);
    }),
);

userRouter.use(routerErrorHandler("[user]"));
