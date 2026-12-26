"use client";

import { Eye, EyeOff, Loader2 } from "lucide-react";
import {
  FieldLabel,
  FORM_CONTROL_GLASS_CLASS,
  FormTextInput,
} from "@/app/components/ui/form-field";
import { settingsGlassIconButtonClassName } from "@/app/(pages)/settings/settingsStyles";

export type McpConnectorFormDraft = {
  name: string;
  serverUrl: string;
  bearerToken: string;
  customHeaders: string;
  /** The OAuth client its authorization server registered for Mike. */
  clientId: string;
  /** Only for a confidential client; empty keeps a saved one. */
  clientSecret: string;
  /** The scopes sign-in asks for; empty asks for the server's own. */
  oauthScopes: string;
};

/** Scopes as the backend keeps them: one space between each, no repeats. */
export function normalizeOAuthScopes(value: string): string {
  return [...new Set(value.split(/[\s,]+/).filter(Boolean))].join(" ");
}

type TokenAction = {
  label: string;
  loading?: boolean;
  cleared?: boolean;
  /** Another change to the connector is in flight. */
  disabled?: boolean;
  onClick: () => void;
};

export function McpConnectorForm({
  idPrefix,
  draft,
  showToken,
  tokenPlaceholder,
  tokenAction,
  clientSecretPlaceholder = "Only for a confidential client",
  clientSecretAction,
  disabled = false,
  className = "",
  onDraftChange,
  onShowTokenChange,
  onClientCommit,
}: {
  idPrefix: string;
  draft: McpConnectorFormDraft;
  showToken: boolean;
  tokenPlaceholder: string;
  tokenAction?: TokenAction;
  clientSecretPlaceholder?: string;
  /** Removes a saved client secret. */
  clientSecretAction?: TokenAction;
  disabled?: boolean;
  className?: string;
  onDraftChange: (draft: McpConnectorFormDraft) => void;
  onShowTokenChange: (show: boolean) => void;
  /**
   * For a saved connector: the client fields are kept once focus leaves them
   * (or on Enter), not while typing, because another client signs the
   * connector out.
   */
  onClientCommit?: () => void;
}) {
  const labelId = `${idPrefix}-label`;
  const urlId = `${idPrefix}-url`;
  const tokenId = `${idPrefix}-token`;
  const headersId = `${idPrefix}-headers`;
  const clientIdId = `${idPrefix}-client-id`;
  const clientIdHintId = `${idPrefix}-client-id-hint`;
  const clientSecretId = `${idPrefix}-client-secret`;
  const scopesId = `${idPrefix}-scopes`;
  const scopesHintId = `${idPrefix}-scopes-hint`;

  return (
    <div className={`grid gap-3 ${className}`}>
      <div className="min-w-0">
        <FieldLabel htmlFor={labelId}>Label</FieldLabel>
        <FormTextInput
          id={labelId}
          value={draft.name}
          onChange={(event) =>
            onDraftChange({ ...draft, name: event.target.value })
          }
          placeholder="Connector label"
          disabled={disabled}
        />
      </div>
      <div className="min-w-0">
        <FieldLabel htmlFor={urlId}>URL endpoint</FieldLabel>
        <FormTextInput
          id={urlId}
          value={draft.serverUrl}
          onChange={(event) =>
            onDraftChange({ ...draft, serverUrl: event.target.value })
          }
          placeholder="https://mcp.example.com/mcp"
          disabled={disabled}
        />
      </div>
      <div className="min-w-0">
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel htmlFor={tokenId}>Bearer token</FieldLabel>
          <p className="mb-2 shrink-0 text-xs text-gray-500">
            Tokens are stored encrypted.
          </p>
        </div>
        <div className="relative">
          <FormTextInput
            id={tokenId}
            value={draft.bearerToken}
            onChange={(event) =>
              onDraftChange({ ...draft, bearerToken: event.target.value })
            }
            type={showToken ? "text" : "password"}
            placeholder={tokenPlaceholder}
            className={
              tokenAction
                ? draft.bearerToken
                  ? "pr-[6.5rem]"
                  : "pr-16"
                : "pr-10"
            }
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
          />
          {draft.bearerToken && (
            <button
              type="button"
              className={`absolute inset-y-1 ${
                tokenAction ? "right-[3.75rem]" : "right-1.5"
              } flex items-center ${settingsGlassIconButtonClassName}`}
              onClick={() => onShowTokenChange(!showToken)}
              aria-label={showToken ? "Hide token" : "Show token"}
              disabled={disabled}
            >
              {showToken ? (
                <EyeOff className="h-4 w-4" />
              ) : (
                <Eye className="h-4 w-4" />
              )}
            </button>
          )}
          {tokenAction && (
            <button
              type="button"
              onClick={tokenAction.onClick}
              disabled={
                disabled ||
                tokenAction.disabled ||
                tokenAction.loading ||
                tokenAction.cleared
              }
              className={`absolute inset-y-1 right-1.5 px-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:text-gray-300 ${
                tokenAction.cleared
                  ? "text-red-600 hover:text-red-700"
                  : "text-gray-500 hover:text-gray-900"
              }`}
            >
              <span className="inline-flex items-center gap-1">
                {tokenAction.label}
                {tokenAction.loading && (
                  <Loader2 className="h-3 w-3 animate-spin" />
                )}
              </span>
            </button>
          )}
        </div>
      </div>
      {/* `contents` keeps the client fields in the form's own layout. */}
      <div
        className="contents"
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node && event.currentTarget.contains(next))) onClientCommit?.();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.target instanceof HTMLInputElement) onClientCommit?.();
        }}
      >
      <div className="min-w-0">
        <FieldLabel htmlFor={clientIdId}>Client ID</FieldLabel>
        <FormTextInput
          id={clientIdId}
          value={draft.clientId}
          onChange={(event) =>
            onDraftChange({ ...draft, clientId: event.target.value })
          }
          placeholder="Client ID"
          aria-describedby={clientIdHintId}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
        <p id={clientIdHintId} className="mt-1.5 text-xs text-gray-500">
          For a server you sign in to: the client its sign-in server registered
          for Mike. Leave empty to let Mike register itself there.
          {onClientCommit &&
            " Saved when you leave these fields; another client or other scopes sign the connector out."}
        </p>
      </div>
      {(draft.clientId.trim() || clientSecretAction) && (
        <div className="min-w-0">
          <div className="flex items-baseline justify-between gap-2">
            <FieldLabel htmlFor={clientSecretId}>Client secret</FieldLabel>
            <p className="mb-2 shrink-0 text-xs text-gray-500">
              Secrets are stored encrypted.
            </p>
          </div>
          <div className="relative">
            <FormTextInput
              id={clientSecretId}
              value={draft.clientSecret}
              onChange={(event) =>
                onDraftChange({ ...draft, clientSecret: event.target.value })
              }
              type="password"
              placeholder={clientSecretPlaceholder}
              className={clientSecretAction ? "pr-16" : undefined}
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
            />
            {clientSecretAction && (
              <button
                type="button"
                onClick={clientSecretAction.onClick}
                disabled={
                  disabled ||
                  clientSecretAction.disabled ||
                  clientSecretAction.loading ||
                  clientSecretAction.cleared
                }
                aria-label={
                  clientSecretAction.cleared
                    ? "Client secret removed"
                    : "Remove the saved client secret"
                }
                className={`absolute inset-y-1 right-1.5 px-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 rounded disabled:cursor-not-allowed disabled:text-gray-300 ${
                  clientSecretAction.cleared
                    ? "text-red-600 hover:text-red-700"
                    : "text-gray-500 hover:text-gray-900"
                }`}
              >
                <span className="inline-flex items-center gap-1">
                  {clientSecretAction.label}
                  {clientSecretAction.loading && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
      <div className="min-w-0">
        <FieldLabel htmlFor={scopesId}>Scopes</FieldLabel>
        <FormTextInput
          id={scopesId}
          value={draft.oauthScopes}
          onChange={(event) =>
            onDraftChange({ ...draft, oauthScopes: event.target.value })
          }
          placeholder="openid profile offline_access"
          aria-describedby={scopesHintId}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
        <p id={scopesHintId} className="mt-1.5 text-xs text-gray-500">
          Separated by spaces. Mike asks for exactly these at sign-in. Leave
          empty to ask for the ones the server lists.
        </p>
      </div>
      </div>
      <div className="min-w-0">
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel htmlFor={headersId}>Custom headers</FieldLabel>
          <p className="mb-2 shrink-0 text-xs text-gray-500">
            Secrets are stored encrypted.
          </p>
        </div>
        <textarea
          id={headersId}
          value={draft.customHeaders}
          onChange={(event) =>
            onDraftChange({ ...draft, customHeaders: event.target.value })
          }
          placeholder='{"X-API-Key":"secret"}'
          className={`min-h-32 resize-y py-2 ${FORM_CONTROL_GLASS_CLASS}`}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </div>
    </div>
  );
}
