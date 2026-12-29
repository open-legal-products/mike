"use client";

import { useCallback, useState } from "react";
import { Check, Copy, Plus, Trash2 } from "lucide-react";
import { GlassCardUI, NoticeCardUI, PillButtonUI } from "@mike/ui";
import { Modal } from "@/app/components/modals/Modal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import {
  a2aEndpointUrl,
  createA2aClient,
  deleteA2aClient,
  listA2aClients,
  type A2aClient,
} from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { formatAutomationTime } from "./automationFormat";
import { AgentRowSkeleton } from "./AgentRowSkeleton";
import { SectionLoadError } from "./SectionLoadError";
import { useAutomationList } from "./useAutomationList";

const OPERATION = "settings.automation";

/** Agents that may start runs in Mike over A2A, one token each. */
export function IncomingAgentsSection({ workspace }: { workspace: string | undefined }) {
  const {
    rows: clients,
    failed,
    load,
    change: setClients,
  } = useAutomationList(
    useCallback(() => listA2aClients(workspace), [workspace]),
    (error) => notifyError(error, { action: "load your incoming agents", operation: OPERATION }),
  );
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<A2aClient | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    try {
      await deleteA2aClient(deleting.id, workspace);
      setClients((current) => current?.filter((row) => row.id !== deleting.id) ?? null);
      setDeleting(null);
    } catch (error) {
      notifyError(error, { action: "revoke this token", operation: OPERATION });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="incoming-agents">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <SettingsHeading id="incoming-agents">Incoming agents</SettingsHeading>
          <SettingsDescription>
            Other agents can send Mike work over the A2A protocol with a token you make here. Each message starts a
            run as you; nothing it wants to do on your behalf happens until you approve it in Mike, and the agent
            itself can never approve anything.
          </SettingsDescription>
          <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">Endpoint: {a2aEndpointUrl()}</p>
        </div>
        <PillButtonUI tone="white" onClick={() => setAdding(true)}>
          <Plus aria-hidden="true" className="size-3.5" />
          New token
        </PillButtonUI>
      </div>
      <GlassCardUI className="divide-y divide-gray-100 p-0">
        {failed ? (
          <SectionLoadError what="your incoming agents" onRetry={() => void load()} />
        ) : clients === null ? (
          <AgentRowSkeleton />
        ) : clients.length === 0 ? (
          <p className="px-4 py-5 text-sm text-gray-500">No incoming agents in this workspace.</p>
        ) : (
          clients.map((client) => (
            <div key={client.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">{client.name}</p>
                <p className="font-mono text-xs text-gray-500 [overflow-wrap:anywhere]">{client.token_prefix}…</p>
                <p className="text-xs text-gray-500">Last used: {formatAutomationTime(client.last_used_at)}</p>
              </div>
              <PillButtonUI
                tone="white"
                size="icon-xs"
                aria-label={`Revoke the token of ${client.name}`}
                onClick={() => setDeleting(client)}
              >
                <Trash2 aria-hidden="true" className="size-3" />
              </PillButtonUI>
            </div>
          ))
        )}
      </GlassCardUI>
      {adding && (
        <NewTokenModal
          workspace={workspace}
          onClose={() => setAdding(false)}
          onCreated={(client) => setClients((current) => [...(current ?? []), client])}
        />
      )}
      <ConfirmPopup
        open={deleting !== null}
        title="Revoke token?"
        message={`"${deleting?.name ?? ""}" will no longer be able to start runs. Runs it started stay.`}
        confirmLabel="Revoke"
        confirmVariant="danger"
        confirmStatus={busy ? "loading" : "idle"}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}

function NewTokenModal({
  workspace,
  onClose,
  onCreated,
}: {
  workspace: string | undefined;
  onClose: () => void;
  onCreated: (client: A2aClient) => void;
}) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const formId = "new-a2a-token-form";

  async function submit() {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      const { token: created, ...client } = await createA2aClient({ name: name.trim() }, workspace);
      onCreated(client);
      setToken(created);
    } catch (error) {
      notifyError(error, { action: "create this token", operation: OPERATION });
    } finally {
      setSaving(false);
    }
  }

  async function copy() {
    if (!token) return;
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      // The token is shown only here, once: say how to keep it anyway.
      setCopied(false);
      setCopyFailed(true);
    }
  }

  return (
    <Modal
      open
      // Closing while the token is being made would lose it: it is shown
      // once, in this modal.
      onClose={() => {
        if (!saving) onClose();
      }}
      size="md"
      className="h-auto"
      breadcrumbs={["Automation", "New token"]}
      cancelAction={token ? false : { label: "Cancel", onClick: onClose, disabled: saving }}
      primaryAction={
        token
          ? { label: "Done", onClick: onClose }
          : { label: saving ? "Creating..." : "Create", type: "submit", form: formId, disabled: !name.trim() || saving }
      }
    >
      {token ? (
        <div className="space-y-3">
          <NoticeCardUI tone="info" title="Copy this token now" message="Mike shows it only once." />
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 select-all rounded-lg bg-gray-50 px-3 py-2 font-mono text-xs text-gray-800 [overflow-wrap:anywhere]">
              {token}
            </code>
            <PillButtonUI tone="white" size="sm" onClick={() => void copy()}>
              {copied ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
              {copied ? "Copied" : "Copy"}
            </PillButtonUI>
          </div>
          {copyFailed && (
            <p role="alert" className="text-xs text-gray-600">
              Couldn’t copy. Select the token and copy it manually.
            </p>
          )}
          <p className="text-sm text-gray-500">
            The agent sends it as <span className="font-mono">Authorization: Bearer …</span> to {a2aEndpointUrl()}.
          </p>
        </div>
      ) : (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <FieldLabel htmlFor="a2a-client-name">Agent name</FieldLabel>
          <FormTextInput
            id="a2a-client-name"
            autoFocus
            maxLength={100}
            value={name}
            placeholder="Matter intake agent"
            onChange={(event) => setName(event.target.value)}
          />
        </form>
      )}
    </Modal>
  );
}
