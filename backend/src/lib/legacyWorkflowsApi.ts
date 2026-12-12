import type { Request, Response } from "express";

// Workflows were renamed to skills in 3.0.0. A browser tab or Word task pane
// opened before the upgrade still calls the old paths and sends the old
// field names. Translating them would keep half-working clients alive, and
// ignoring them drops what the user picked, so the API refuses them with a
// sentence that tells the user to reload. Clients show a 4xx `detail` as is.

export const CLIENT_OUT_OF_DATE_CODE = "client_out_of_date";

export const CLIENT_OUT_OF_DATE_MESSAGE =
  "Mike has been updated. Reload the page, or close and reopen the Word add-in, to continue.";

const WORKFLOWS_API_GONE_MESSAGE = `Workflows are now called skills, and this API has moved to /skills and /skill-addons. ${CLIENT_OUT_OF_DATE_MESSAGE}`;

/** 410 for /workflows and /workflow-addons. Reads nothing from the request. */
export function legacyWorkflowsApiGone(_req: Request, res: Response): void {
  res.status(410).json({
    code: CLIENT_OUT_OF_DATE_CODE,
    detail: WORKFLOWS_API_GONE_MESSAGE,
  });
}

/** The body for a request that carries a pre-rename field. */
export function clientOutOfDateBody(): { code: string; detail: string } {
  return { code: CLIENT_OUT_OF_DATE_CODE, detail: CLIENT_OUT_OF_DATE_MESSAGE };
}
