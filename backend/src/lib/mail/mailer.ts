import { createTransport } from "nodemailer";
import { mailSettings } from "./settings";

export type Message = { subject: string; text: string; html: string };

/**
 * Nobody waits for a message to be sent, so a mail server that does not answer
 * costs one connection for this long and no more.
 */
const TIMEOUTS = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 30_000 };

/**
 * Hand one message to the configured server, and resolve once that has taken
 * it. What fails here often names the address in its message, so print nothing
 * of that; its `code` and `responseCode` say what an operator needs.
 */
export async function sendMail(to: string, message: Message): Promise<void> {
  const { smtp, from } = mailSettings();
  const transport = createTransport({ ...smtp, ...TIMEOUTS, disableFileAccess: true, disableUrlAccess: true });
  await transport.sendMail({
    from,
    // As an object, so that nothing in an address is read as a list of them.
    to: { name: "", address: to },
    ...message,
    // Asks autoresponders not to answer.
    headers: { "Auto-Submitted": "auto-generated" },
  });
}
