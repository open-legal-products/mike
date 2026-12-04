/**
 * Getting a failure from the task pane to a human.
 *
 * "Contact support" used to be a `mailto:` ANCHOR, which desktop Word simply
 * refuses to follow: the user clicked it, nothing happened, and the request
 * id they needed only ever existed inside the draft that never opened.
 *
 * The destination is still the support mailbox — the web app's /support form
 * has no backend route behind it — but it is reached the two ways that work
 * from inside the webview: the diagnostics go on the clipboard, and the
 * pre-filled draft is opened through Office's sanctioned escape hatch. Either
 * step can be refused by the host, so each is attempted independently and the
 * user is told what actually happened; when both fail the block is put on
 * screen to copy by hand.
 */
import { SUPPORT_EMAIL, supportDetailLines, type UserFacingError } from "@mike/client";

export type SupportErrorFields = Pick<
  UserFacingError,
  "title" | "message" | "kind" | "status" | "code" | "requestId"
>;

export interface SupportContext {
  /** Where it happened: a screen name or the pane URL. */
  page?: string;
  /** Free text from the call site, e.g. which document. */
  note?: string;
  /** Which client. */
  product?: string;
  when?: Date;
  /** Injected in tests; defaults to `navigator.userAgent` when present. */
  userAgent?: string;
}

/** The draft opened; with the clipboard refused, this title is the notice. */
export const SUPPORT_DRAFT_TITLE = "Email draft opened";

/** Under the draft's title when the block was copied as well. */
export const SUPPORT_CLIPBOARD_TOO_MESSAGE =
  "The support details are also on your clipboard.";

/**
 * The block the user pastes into the support form. Pure and fully
 * parameterised so the exact text can be asserted.
 */
export function buildSupportDiagnostics(
  error: SupportErrorFields,
  context: SupportContext = {},
): string {
  const lines: string[] = [
    "Mike support details",
    `What happened: ${error.title}`,
    `Message shown: ${error.message}`,
  ];
  if (context.note) lines.push(`Details: ${context.note}`);
  // The same lines the support email carries, from the one shared builder.
  lines.push(...supportDetailLines(error, context));
  return lines.join("\n");
}

export interface SupportHandoffResult {
  tone: "success" | "info";
  /** The notice's short headline. */
  title: string;
  /** The sentence under it, when there is more to say. */
  message?: string;
  /**
   * Present only when neither the draft nor the clipboard worked: the block
   * goes on screen so the user can select and copy it by hand.
   */
  details?: string;
}

/**
 * What to tell the user after trying the clipboard and the mail draft.
 *
 * There is no dead end: even with both refused they are told the address and
 * shown exactly what to send. Nothing here is an error — the failure they
 * came from was already reported; this is the hand-off.
 */
export function supportHandoffResult(args: {
  copied: boolean;
  opened: boolean;
  /** The diagnostics, surfaced only on the both-refused path. */
  details: string;
}): SupportHandoffResult {
  if (args.opened) {
    return args.copied
      ? {
          tone: "success",
          title: SUPPORT_DRAFT_TITLE,
          message: SUPPORT_CLIPBOARD_TOO_MESSAGE,
        }
      : { tone: "success", title: SUPPORT_DRAFT_TITLE };
  }
  if (args.copied) {
    return {
      tone: "info",
      title: "Details copied",
      message: `Paste them into an email to ${SUPPORT_EMAIL}.`,
    };
  }
  return {
    tone: "info",
    title: `Email ${SUPPORT_EMAIL}`,
    details: args.details,
  };
}

export { SUPPORT_EMAIL };
