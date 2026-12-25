"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LogIn, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { GlassCardUI, PillButtonUI } from "@mike/ui";
import { PermissionSelect } from "@/app/components/settings/PermissionSelect";
import { Modal } from "@/app/components/modals/Modal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import { TABLE_CHECKBOX_CLASS } from "@/app/components/shared/TablePrimitive";
import {
  createA2aRemoteAgent,
  deleteA2aRemoteAgent,
  listA2aRemoteAgents,
  refreshA2aRemoteAgent,
  signOutA2aAgent,
  startA2aAgentSignIn,
  updateA2aRemoteAgent,
  type A2aRemoteAgent,
} from "@/app/lib/mikeApi";
import { signInWithPopup } from "@/app/lib/oauthPopup";
import { notifyError, reportFault } from "@/app/lib/userFacingError";
import { AgentRowSkeleton } from "./AgentRowSkeleton";
import { SectionLoadError } from "./SectionLoadError";
import { useAutomationList } from "./useAutomationList";

const OPERATION = "settings.automation";

/**
 * Open the agent host's sign-in page in a popup and wait until Mike holds a
 * new sign-in. Call it straight from a click handler, so the popup is allowed.
 */
function signInToAgent(agent: A2aRemoteAgent, workspace: string | undefined, signal: AbortSignal): Promise<void> {
  // "Sign in again" starts out signed in: only a later sign-in ends the wait.
  const previous = agent.sign_in?.signed_in ? agent.sign_in.signed_in_at : null;
  return signInWithPopup({
    popupName: "mike_a2a_oauth",
    start: () => startA2aAgentSignIn(agent.id, workspace),
    messageType: "a2a_oauth_result",
    agentId: agent.id,
    isSignedIn: async () =>
      (await listA2aRemoteAgents(workspace)).some(
        (row) => row.id === agent.id && row.sign_in?.signed_in === true && row.sign_in.signed_in_at !== previous,
      ),
    signal,
  });
}

/** The "1 skill · Token saved" line: skills, then how Mike authenticates. */
function authText(agent: A2aRemoteAgent): string {
  if (agent.auth === "oauth" && agent.sign_in) {
    return agent.sign_in.signed_in ? `Signed in at ${agent.sign_in.host}` : `Sign-in needed at ${agent.sign_in.host}`;
  }
  return agent.has_token ? "Token saved" : "No token";
}

/** How Mike hears back from the agent about a task it handed over. */
const DELIVERY_TEXT: Record<A2aRemoteAgent["delivery"], string> = {
  push: "Tells Mike when a task is done",
  stream: "Mike follows its tasks as they run",
  poll: "Mike checks on its tasks now and then",
};

/** Remote A2A agents the assistant may delegate to, each message approved. */
export function RemoteAgentsSection({ workspace }: { workspace: string | undefined }) {
  const {
    rows: agents,
    failed,
    load,
    change: setAgents,
  } = useAutomationList(
    useCallback(() => listA2aRemoteAgents(workspace), [workspace]),
    (error) => notifyError(error, { action: "load your remote agents", operation: OPERATION }),
  );
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<A2aRemoteAgent | null>(null);
  const [deleting, setDeleting] = useState<A2aRemoteAgent | null>(null);
  // Agents with a change under way, each on its own: one agent's request
  // ending does not free another's controls.
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const isBusy = (agentId: string) => busyIds.has(agentId);
  const [signingInId, setSigningInId] = useState<string | null>(null);
  const signInAbort = useRef<AbortController | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  // After "Cancel sign-in" (which then disappears), focus goes back to the
  // agent's Sign in button rather than to the page.
  const refocusSignIn = useRef<string | null>(null);

  // Stop waiting for a sign-in when the section goes away.
  useEffect(() => () => signInAbort.current?.abort(), []);

  useEffect(() => {
    if (signingInId !== null || !refocusSignIn.current) return;
    const agentId = refocusSignIn.current;
    refocusSignIn.current = null;
    sectionRef.current
      ?.querySelector<HTMLButtonElement>(`[data-sign-in-agent="${CSS.escape(agentId)}"]`)
      ?.focus();
  }, [signingInId]);

  const replace = (updated: A2aRemoteAgent) =>
    setAgents((current) => current?.map((row) => (row.id === updated.id ? updated : row)) ?? null);

  async function run(agent: A2aRemoteAgent, action: string, task: () => Promise<void>) {
    if (busyIds.has(agent.id)) return;
    setBusyIds((current) => new Set(current).add(agent.id));
    try {
      await task();
    } catch (error) {
      notifyError(error, { action, operation: OPERATION });
    } finally {
      setBusyIds((current) => {
        const next = new Set(current);
        next.delete(agent.id);
        return next;
      });
    }
  }

  function signIn(agent: A2aRemoteAgent) {
    signInAbort.current?.abort();
    const controller = new AbortController();
    signInAbort.current = controller;
    setSigningInId(agent.id);
    // Not awaited before the popup opens: signInToAgent opens it synchronously.
    void signInToAgent(agent, workspace, controller.signal)
      .then(() => load())
      .catch((error) => notifyError(error, { action: "sign in to this agent", operation: OPERATION }))
      .finally(() => {
        if (signInAbort.current === controller) signInAbort.current = null;
        setSigningInId((current) => (current === agent.id ? null : current));
      });
  }

  return (
    <section ref={sectionRef} className="space-y-3" aria-labelledby="remote-agents">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <SettingsHeading id="remote-agents">Remote agents</SettingsHeading>
          <SettingsDescription>
            Agents Mike can delegate work to over the A2A protocol. Unless you set an agent to Always allow, you
            approve every message before it is sent, and see its exact text. Mike never sends them your documents,
            only what the message quotes. They work in the
            background: their answers come back into the chat when they are ready, and Mike goes on from there.
          </SettingsDescription>
        </div>
        <PillButtonUI tone="white" onClick={() => setAdding(true)}>
          <Plus aria-hidden="true" className="size-3.5" />
          Add agent
        </PillButtonUI>
      </div>
      <GlassCardUI className="divide-y divide-gray-100 p-0">
        {failed ? (
          <SectionLoadError what="your remote agents" onRetry={() => void load()} />
        ) : agents === null ? (
          <AgentRowSkeleton permissionMenu />
        ) : agents.length === 0 ? (
          <p className="px-4 py-5 text-sm text-gray-500">No remote agents in this workspace.</p>
        ) : (
          agents.map((agent) => (
            <div key={agent.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">{agent.name}</p>
                {agent.description && (
                  <p className="text-xs text-gray-600 [overflow-wrap:anywhere]">{agent.description}</p>
                )}
                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">{agent.endpoint_url}</p>
                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                  {agent.skills.length === 1 ? "1 skill" : `${agent.skills.length} skills`}
                  {` · ${authText(agent)}`}
                </p>
                <p className="text-xs text-gray-500">{DELIVERY_TEXT[agent.delivery]}</p>
                {agent.auth === "oauth" && agent.sign_in && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1.5">
                    {signingInId === agent.id ? (
                      <>
                        <p className="text-xs text-gray-500" role="status">
                          Waiting for you to sign in at {agent.sign_in.host}…
                        </p>
                        <button
                          type="button"
                          className="rounded text-xs text-gray-500 underline-offset-2 hover:text-gray-800 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400"
                          onClick={() => {
                            refocusSignIn.current = agent.id;
                            signInAbort.current?.abort();
                          }}
                        >
                          Cancel sign-in
                        </button>
                      </>
                    ) : (
                      <>
                        <PillButtonUI
                          tone="white"
                          size="xs"
                          aria-label={`${agent.sign_in.signed_in ? "Sign in again" : "Sign in"} to ${agent.name}`}
                          data-sign-in-agent={agent.id}
                          disabled={isBusy(agent.id) || signingInId !== null}
                          onClick={() => signIn(agent)}
                        >
                          <LogIn aria-hidden="true" className="size-3" />
                          {agent.sign_in.signed_in ? "Sign in again" : "Sign in"}
                        </PillButtonUI>
                        {agent.sign_in.signed_in && (
                          <button
                            type="button"
                            className="rounded text-xs text-gray-500 underline-offset-2 hover:text-gray-800 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 disabled:cursor-not-allowed disabled:opacity-40"
                            aria-label={`Sign out of ${agent.name}`}
                            disabled={isBusy(agent.id)}
                            onClick={() =>
                              void run(agent, "sign out of this agent", async () =>
                                replace(await signOutA2aAgent(agent.id, workspace)),
                              )
                            }
                          >
                            Sign out
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <PermissionSelect
                  label={`Messages to ${agent.name}`}
                  value={!agent.enabled ? "never" : agent.permission === "allow" ? "allow" : "ask"}
                  disabled={isBusy(agent.id)}
                  busy={isBusy(agent.id)}
                  onChange={(permission) =>
                    void run(agent, "change this agent", async () =>
                      replace(
                        await updateA2aRemoteAgent(
                          agent.id,
                          permission === "never"
                            ? { enabled: false }
                            : { enabled: true, permission: permission === "allow" ? "allow" : "ask" },
                          workspace,
                        ),
                      ),
                    )
                  }
                />
                <PillButtonUI
                  tone="white"
                  size="icon-xs"
                  aria-label={`Read ${agent.name}'s agent card again`}
                  disabled={isBusy(agent.id)}
                  onClick={() =>
                    void run(agent, "refresh this agent", async () =>
                      replace(await refreshA2aRemoteAgent(agent.id, workspace)),
                    )
                  }
                >
                  <RefreshCw aria-hidden="true" className="size-3" />
                </PillButtonUI>
                <PillButtonUI
                  tone="white"
                  size="icon-xs"
                  aria-label={`Edit ${agent.name}`}
                  disabled={isBusy(agent.id)}
                  onClick={() => setEditing(agent)}
                >
                  <Pencil aria-hidden="true" className="size-3" />
                </PillButtonUI>
                <PillButtonUI
                  tone="white"
                  size="icon-xs"
                  aria-label={`Remove ${agent.name}`}
                  disabled={isBusy(agent.id)}
                  onClick={() => setDeleting(agent)}
                >
                  <Trash2 aria-hidden="true" className="size-3" />
                </PillButtonUI>
              </div>
            </div>
          ))
        )}
      </GlassCardUI>
      {adding && (
        <AddAgentModal
          workspace={workspace}
          onClose={() => setAdding(false)}
          onCreated={(agent) => setAgents((current) => [...(current ?? []), agent])}
          onSignedIn={() => {
            setAdding(false);
            void load();
          }}
        />
      )}
      {editing && (
        <EditAgentModal
          workspace={workspace}
          agent={editing}
          onClose={() => setEditing(null)}
          onSaved={(agent) => {
            replace(agent);
            setEditing(null);
          }}
        />
      )}
      <ConfirmPopup
        open={deleting !== null}
        title="Remove agent?"
        message={`Mike will no longer offer "${deleting?.name ?? ""}", messages to it waiting for approval will not be sent, and tasks it is still working on are cancelled.`}
        confirmLabel="Remove"
        confirmVariant="danger"
        confirmStatus={deleting && isBusy(deleting.id) ? "loading" : "idle"}
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          void run(target, "remove this agent", async () => {
            await deleteA2aRemoteAgent(target.id, workspace);
            setAgents((current) => current?.filter((row) => row.id !== target.id) ?? null);
            setDeleting(null);
          });
        }}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}

function AddAgentModal({
  workspace,
  onClose,
  onCreated,
  onSignedIn,
}: {
  workspace: string | undefined;
  onClose: () => void;
  /** The agent exists; the dialog may stay open to sign in to it. */
  onCreated: (agent: A2aRemoteAgent) => void;
  onSignedIn: () => void;
}) {
  const [cardUrl, setCardUrl] = useState("");
  const [token, setToken] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState<A2aRemoteAgent | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const signInAbort = useRef<AbortController | null>(null);
  const formId = "add-a2a-agent-form";

  useEffect(() => () => signInAbort.current?.abort(), []);

  async function submit() {
    if (!cardUrl.trim() || saving) return;
    setSaving(true);
    try {
      const agent = await createA2aRemoteAgent(
        {
          card_url: cardUrl.trim(),
          bearer_token: token.trim() || null,
          ...(clientId.trim()
            ? { oauth_client_id: clientId.trim(), oauth_client_secret: clientSecret || null }
            : {}),
        },
        workspace,
      );
      onCreated(agent);
      if (agent.auth === "oauth" && agent.sign_in && !agent.sign_in.signed_in) setCreated(agent);
      else onClose();
    } catch (error) {
      notifyError(error, { action: "add this agent", operation: OPERATION });
    } finally {
      setSaving(false);
    }
  }

  function signIn(agent: A2aRemoteAgent) {
    signInAbort.current?.abort();
    const controller = new AbortController();
    signInAbort.current = controller;
    setSigningIn(true);
    setSignInError(null);
    void signInToAgent(agent, workspace, controller.signal)
      .then(onSignedIn)
      .catch((error) => {
        const described = reportFault(error, { action: "sign in to this agent", operation: OPERATION });
        if (described.kind !== "aborted") setSignInError(described.message);
      })
      .finally(() => {
        if (signInAbort.current === controller) signInAbort.current = null;
        setSigningIn(false);
      });
  }

  if (created?.sign_in) {
    const host = created.sign_in.host;
    return (
      <Modal
        open
        onClose={() => {
          signInAbort.current?.abort();
          onClose();
        }}
        size="md"
        className="h-auto"
        breadcrumbs={["Automation", "Add agent", "Sign in"]}
        cancelAction={
          signingIn
            ? { label: "Cancel sign-in", onClick: () => signInAbort.current?.abort() }
            : { label: "Later", onClick: onClose }
        }
        primaryAction={{
          label: signingIn ? "Waiting for sign-in..." : signInError ? "Try again" : "Sign in",
          disabled: signingIn,
          onClick: () => signIn(created),
        }}
      >
        <div className="space-y-3">
          <p className="text-sm text-gray-900 [overflow-wrap:anywhere]">{created.name} was added.</p>
          <p className="text-sm text-gray-600 [overflow-wrap:anywhere]">
            To use this agent, sign in at {host}. Mike opens its sign-in page in a new window and keeps the sign-in
            for you, so you only do this once.
          </p>
          {signingIn && (
            <p className="text-xs text-gray-500" role="status">
              Finish signing in in the other window. This dialog closes when you are done.
            </p>
          )}
          {signInError && (
            <p className="text-sm text-red-600 [overflow-wrap:anywhere]" role="alert">
              {signInError}
            </p>
          )}
          {!signingIn && !signInError && (
            <p className="text-xs text-gray-500">You can also sign in later from the agent&apos;s row.</p>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      size="md"
      className="h-auto"
      breadcrumbs={["Automation", "Add agent"]}
      cancelAction={{ label: "Cancel", onClick: onClose, disabled: saving }}
      primaryAction={{
        label: saving ? "Adding..." : "Add",
        type: "submit",
        form: formId,
        disabled: !cardUrl.trim() || saving,
      }}
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <FieldLabel htmlFor="a2a-card-url">Agent card URL</FieldLabel>
          <FormTextInput
            id="a2a-card-url"
            type="url"
            autoFocus
            value={cardUrl}
            placeholder="https://agent.example.com/.well-known/agent-card.json"
            onChange={(event) => setCardUrl(event.target.value)}
          />
          <p className="mt-1.5 text-xs text-gray-500">Mike reads the agent&apos;s name and skills from its card.</p>
        </div>
        <div>
          <FieldLabel htmlFor="a2a-token">Bearer token (optional)</FieldLabel>
          <FormTextInput
            id="a2a-token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <p className="mt-1.5 text-xs text-gray-500">
            Leave empty if the agent has you sign in at its host; Mike asks you to after adding it.
          </p>
        </div>
        <ClientFields
          idPrefix="a2a-new"
          clientId={clientId}
          onClientId={setClientId}
          clientSecret={clientSecret}
          onClientSecret={setClientSecret}
        />
      </form>
    </Modal>
  );
}

/** Rename an agent, or replace or remove the token Mike sends it. */
function EditAgentModal({
  workspace,
  agent,
  onClose,
  onSaved,
}: {
  workspace: string | undefined;
  agent: A2aRemoteAgent;
  onClose: () => void;
  onSaved: (agent: A2aRemoteAgent) => void;
}) {
  const [name, setName] = useState(agent.name);
  const [token, setToken] = useState("");
  const [removeToken, setRemoveToken] = useState(false);
  const savedClientId = agent.sign_in?.client_id ?? "";
  const [clientId, setClientId] = useState(savedClientId);
  const [clientSecret, setClientSecret] = useState("");
  const [removeSecret, setRemoveSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const formId = "edit-a2a-agent-form";
  const clientChanged = clientId.trim() !== savedClientId || !!clientSecret || removeSecret;
  const input = {
    ...(name.trim() && name.trim() !== agent.name ? { name: name.trim() } : {}),
    ...(removeToken ? { bearer_token: null } : token.trim() ? { bearer_token: token.trim() } : {}),
    ...(agent.sign_in && clientChanged
      ? {
          oauth_client_id: clientId.trim() || null,
          ...(clientId.trim() && (clientSecret || removeSecret) ? { oauth_client_secret: clientSecret || null } : {}),
        }
      : {}),
  };
  const changed = Object.keys(input).length > 0;

  async function submit() {
    if (!changed || saving) return;
    setSaving(true);
    try {
      onSaved(await updateA2aRemoteAgent(agent.id, input, workspace));
    } catch (error) {
      notifyError(error, { action: "save this agent", operation: OPERATION });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      size="md"
      className="h-auto"
      breadcrumbs={["Automation", "Edit agent"]}
      cancelAction={{ label: "Cancel", onClick: onClose, disabled: saving }}
      primaryAction={{
        label: saving ? "Saving..." : "Save",
        type: "submit",
        form: formId,
        disabled: !changed || !name.trim() || saving,
      }}
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <FieldLabel htmlFor="a2a-agent-name">Name</FieldLabel>
          <FormTextInput
            id="a2a-agent-name"
            autoFocus
            maxLength={100}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <FieldLabel htmlFor="a2a-agent-token">{agent.has_token ? "New bearer token" : "Bearer token"}</FieldLabel>
          <FormTextInput
            id="a2a-agent-token"
            type="password"
            autoComplete="off"
            value={token}
            disabled={removeToken}
            placeholder={agent.has_token ? "Leave empty to keep the saved token" : "Optional"}
            onChange={(event) => setToken(event.target.value)}
          />
          {agent.has_token && (
            <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                className={TABLE_CHECKBOX_CLASS}
                checked={removeToken}
                onChange={(event) => setRemoveToken(event.target.checked)}
              />
              Remove the saved token
            </label>
          )}
          <p className="mt-1.5 text-xs text-gray-500">
            Messages waiting for your approval are not sent after the token changes.
          </p>
        </div>
        {agent.sign_in && (
          <ClientFields
            idPrefix="a2a-agent"
            clientId={clientId}
            onClientId={setClientId}
            clientSecret={clientSecret}
            onClientSecret={setClientSecret}
            savedSecret={agent.sign_in.has_client_secret && clientId.trim() === savedClientId}
            removeSecret={removeSecret}
            onRemoveSecret={setRemoveSecret}
            note="A different client ID ends the current sign-in: sign in again afterwards."
          />
        )}
      </form>
    </Modal>
  );
}

/**
 * The OAuth client Mike uses at the agent's sign-in server, when its
 * administrator registered one for Mike. Empty: Mike registers itself.
 */
function ClientFields({
  idPrefix,
  clientId,
  onClientId,
  clientSecret,
  onClientSecret,
  savedSecret = false,
  removeSecret = false,
  onRemoveSecret,
  note,
}: {
  idPrefix: string;
  clientId: string;
  onClientId: (value: string) => void;
  clientSecret: string;
  onClientSecret: (value: string) => void;
  savedSecret?: boolean;
  removeSecret?: boolean;
  onRemoveSecret?: (value: boolean) => void;
  note?: string;
}) {
  return (
    <>
      <div>
        <FieldLabel htmlFor={`${idPrefix}-client-id`}>Client ID (optional)</FieldLabel>
        <FormTextInput
          id={`${idPrefix}-client-id`}
          autoComplete="off"
          spellCheck={false}
          maxLength={512}
          value={clientId}
          onChange={(event) => onClientId(event.target.value)}
        />
        <p className="mt-1.5 text-xs text-gray-500">
          For an agent you sign in to: the client its sign-in server registered for Mike. Leave empty to let Mike
          register itself there.{note ? ` ${note}` : ""}
        </p>
      </div>
      {clientId.trim() && (
        <div>
          <FieldLabel htmlFor={`${idPrefix}-client-secret`}>Client secret (optional)</FieldLabel>
          <FormTextInput
            id={`${idPrefix}-client-secret`}
            type="password"
            autoComplete="off"
            value={clientSecret}
            disabled={removeSecret}
            placeholder={savedSecret ? "Leave empty to keep the saved secret" : "Only for a confidential client"}
            onChange={(event) => onClientSecret(event.target.value)}
          />
          {savedSecret && onRemoveSecret && (
            <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
              <input
                type="checkbox"
                className={TABLE_CHECKBOX_CLASS}
                checked={removeSecret}
                onChange={(event) => onRemoveSecret(event.target.checked)}
              />
              Remove the saved secret
            </label>
          )}
        </div>
      )}
    </>
  );
}
