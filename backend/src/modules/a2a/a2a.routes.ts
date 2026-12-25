// HTTP layer for A2A.
//
//   GET  /a2a/.well-known/agent-card.json   Mike's agent card (public)
//   POST /a2a                               the JSON-RPC endpoint (A2A 1.0);
//                                           the caller authenticates with an
//                                           A2A token
//   POST /a2a/push/:rowId                   a remote agent tells Mike that a
//                                           task Mike handed it changed; the
//                                           task's own secret authenticates
//   /a2a/clients, /a2a/agents               the signed-in person's tokens and
//                                           remote agents, per `?workspace=`
//   POST|DELETE /a2a/agents/:id/sign-in     start or end the person's OAuth
//                                           sign-in to a remote agent
//   GET  /a2a/oauth/callback, /finish       where the sign-in comes back
import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import { ringRemoteTask } from "../../lib/a2a/remoteTasks";
import {
    A2A_ERRORS,
    A2A_METHODS,
    A2A_VERSION_HEADER,
    isSupportedA2aVersion,
    type JsonRpcId,
} from "../../lib/a2a/protocol";
import { AppError } from "../../lib/appError";
import { asReportableError } from "../../lib/httpError";
import { backendPublicUrl, frontendUrl, oauthPopupHeaders, oauthPopupHtml } from "../../lib/oauthPopupPage";
import { log } from "../../lib/log";
import { reportError } from "../../lib/observability/sentry";
import { configuredApiPublicUrl } from "../../lib/runtimeConfig";
import { sendServiceFailure } from "../../lib/serviceResult";
import { createServerSupabase } from "../../lib/supabase";
import { PERSONAL_WORKSPACE, resolveWorkspaceFilter, sendWorkspaceFailure } from "../../lib/workspace";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import {
    A2aRpcError,
    authenticateA2aClient,
    completeA2aAgentSignIn,
    createA2aAgent,
    createA2aClient,
    deleteA2aAgent,
    deleteA2aClient,
    handleA2aRpc,
    listA2aAgents,
    listA2aClients,
    mikeAgentCard,
    refreshA2aAgent,
    signOutOfA2aAgentFor,
    startA2aAgentSignIn,
    updateA2aAgent,
} from "./a2a.service";

export const a2aRouter = Router();

const KNOWN_METHODS: ReadonlySet<string> = new Set(Object.values(A2A_METHODS));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function apiPublicUrl(req: Request): string {
    try {
        return configuredApiPublicUrl();
    } catch {
        return `${req.protocol}://${req.get("host")}`;
    }
}

/** Mike's agent card; also served at /.well-known/agent-card.json (app.ts). */
export function sendAgentCard(req: Request, res: Response): void {
    res.json(mikeAgentCard(apiPublicUrl(req)));
}

a2aRouter.get("/.well-known/agent-card.json", sendAgentCard);

function rpcError(res: Response, id: JsonRpcId, code: number, message: string, status = 200) {
    res.status(status).json({ jsonrpc: "2.0", id, error: { code, message } });
}

a2aRouter.post("/", asyncRoute(async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    const id: JsonRpcId =
        typeof body?.id === "string" || typeof body?.id === "number" ? body.id : null;
    const db = createServerSupabase();
    const client = await authenticateA2aClient(db, req.headers.authorization);
    if (!client) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="mike-a2a"');
        return rpcError(res, id, A2A_ERRORS.invalidRequest, "A valid Mike A2A token is required.", 401);
    }
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string")
        return rpcError(res, id, A2A_ERRORS.invalidRequest, "Not a JSON-RPC 2.0 request.");
    const version = req.get(A2A_VERSION_HEADER);
    if (version !== undefined && !isSupportedA2aVersion(version.trim()))
        return rpcError(res, id, A2A_ERRORS.versionNotSupported, "Mike speaks A2A 1.0.");
    const params =
        body.params && typeof body.params === "object" && !Array.isArray(body.params)
            ? (body.params as Record<string, unknown>)
            : {};
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
        const result = await handleA2aRpc(db, client, body.method, params, controller.signal);
        res.json({ jsonrpc: "2.0", id, result });
    } catch (thrown) {
        if (thrown instanceof A2aRpcError) return rpcError(res, id, thrown.code, thrown.message);
        const error = asReportableError(thrown);
        reportError(error, { tags: { component: "a2a-server", stage: "rpc" } });
        // The method is the caller's text: only a known one is logged.
        log.warn("a2a", "rpc failed", { method: KNOWN_METHODS.has(body.method) ? body.method : "other" });
        rpcError(res, id, A2A_ERRORS.internal, "Internal error.");
    }
}));

// Anonymous: the row's own secret, as a bearer token or the legacy token
// header, is the only credential, and the body is never read. An unknown
// row is accepted and changes nothing: an agent may push before Mike has
// stored the task its send answer named, and may stop pushing to a webhook
// that refuses.
a2aRouter.post("/push/:rowId", asyncRoute(async (req, res) => {
    const rowId = String(req.params.rowId);
    if (!UUID.test(rowId)) return void res.status(202).end();
    const authorization = req.get("authorization") ?? "";
    const secret = /^bearer /i.test(authorization)
        ? authorization.slice(7).trim()
        : (req.get("x-a2a-notification-token") ?? "").trim();
    const outcome = await ringRemoteTask(createServerSupabase(), rowId, secret);
    res.status(outcome === "refused" ? 401 : outcome === "rung" ? 200 : 202).end();
}));

type Owner = { userId: string; orgId: string | null; userEmail: string | undefined };

async function owner(req: Request, res: Response): Promise<Owner | null> {
    const userId = res.locals.userId as string;
    const resolved = await resolveWorkspaceFilter(createServerSupabase(), userId, req.query.workspace);
    if (!resolved.ok) {
        sendWorkspaceFailure(res, resolved);
        return null;
    }
    return {
        userId,
        userEmail: res.locals.userEmail as string | undefined,
        orgId: resolved.workspace && resolved.workspace !== PERSONAL_WORKSPACE ? resolved.workspace : null,
    };
}

a2aRouter.get("/clients", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await listA2aClients(createServerSupabase(), who);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ clients: result.data });
}));

a2aRouter.post("/clients", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await createA2aClient(createServerSupabase(), who, req.body ?? {});
    if (!result.ok) return void sendServiceFailure(res, result);
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(result.data);
}));

a2aRouter.delete("/clients/:clientId", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await deleteA2aClient(createServerSupabase(), who, String(req.params.clientId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
}));

a2aRouter.get("/agents", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await listA2aAgents(createServerSupabase(), who);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json({ agents: result.data });
}));

a2aRouter.post("/agents", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await createA2aAgent(createServerSupabase(), who, req.body ?? {});
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json(result.data);
}));

a2aRouter.patch("/agents/:agentId", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await updateA2aAgent(createServerSupabase(), who, String(req.params.agentId), req.body ?? {});
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

a2aRouter.post("/agents/:agentId/refresh", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await refreshA2aAgent(createServerSupabase(), who, String(req.params.agentId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

a2aRouter.delete("/agents/:agentId", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await deleteA2aAgent(createServerSupabase(), who, String(req.params.agentId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(204).end();
}));

a2aRouter.post("/agents/:agentId/sign-in", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const redirectUri = `${backendPublicUrl(req)}/a2a/oauth/callback`;
    const result = await startA2aAgentSignIn(createServerSupabase(), who, String(req.params.agentId), redirectUri);
    if (!result.ok) return void sendServiceFailure(res, result);
    // The result page is served through the web app's /api gateway, so its
    // message comes from the web app's origin.
    res.json({ ...result.data, callbackOrigin: new URL(frontendUrl()).origin });
}));

a2aRouter.delete("/agents/:agentId/sign-in", requireAuth, asyncRoute(async (req, res) => {
    const who = await owner(req, res);
    if (!who) return;
    const result = await signOutOfA2aAgentFor(createServerSupabase(), who, String(req.params.agentId));
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
}));

// The authorization server may return to an API origin that cannot see the
// web session cookie. Relay only the OAuth parameters to the web app's
// gateway; finishing there needs the signed-in person who started it.
a2aRouter.get("/oauth/callback", (req, res) => {
    const finish = new URL(frontendUrl("/api/a2a/oauth/finish"));
    for (const key of ["state", "code", "error", "iss"]) {
        if (typeof req.query[key] === "string") finish.searchParams.set(key, req.query[key]);
    }
    // COOP applies to redirects too: the default same-origin here would sever
    // window.opener before the finish page can post its result.
    res.set("Cache-Control", "no-store")
        .set("Referrer-Policy", "no-referrer")
        .set("Cross-Origin-Opener-Policy", "unsafe-none")
        .redirect(303, finish.toString());
});

a2aRouter.get("/oauth/finish", requireAuth, asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer");
    const nonce = crypto.randomBytes(16).toString("base64");
    const page = (success: boolean, agentId?: string) =>
        oauthPopupHtml(
            {
                messageType: "a2a_oauth_result",
                success,
                ids: agentId ? { agentId } : undefined,
                ...(success ? {} : { detail: "The sign-in could not be completed. Return to Mike and try again." }),
                returnPath: "/settings/automation",
                title: "Agent sign-in",
            },
            nonce,
        );
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const denied = typeof req.query.error === "string";
    if (denied || !state || !code) {
        // A sign-in the person declined is theirs, not an event.
        if (!denied) log.warn("a2a", "sign-in callback without state or code");
        return void res.status(400).set(oauthPopupHeaders(nonce)).type("html").send(page(false));
    }
    const result = await completeA2aAgentSignIn(createServerSupabase(), res.locals.userId as string, {
        state,
        code,
        ...(typeof req.query.iss === "string" ? { iss: req.query.iss } : {}),
    });
    if (!result.ok) {
        if (result.kind === "error")
            reportError(new AppError("a2a.sign_in_failed", "agent sign-in callback failed", { cause: result.error }), {
                level: "warning",
                tags: { component: "http" },
            });
        else log.warn("a2a", "sign-in not completed", { code: result.code });
        return void res.status(400).set(oauthPopupHeaders(nonce)).type("html").send(page(false));
    }
    res.set(oauthPopupHeaders(nonce)).type("html").send(page(true, result.data.agentId));
}));

a2aRouter.use(routerErrorHandler("[a2a]"));
