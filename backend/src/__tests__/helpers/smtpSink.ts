/** scripts/lib/smtp-sink.mjs, for suites: a mail server that keeps what it is given. */
export async function startSmtpSink(options: { refuse?: (address: string) => boolean } = {}) {
  const sink = await import("../../../scripts/lib/smtp-sink.mjs");
  return sink.startSmtpSink(options);
}
export type SmtpSink = Awaited<ReturnType<typeof startSmtpSink>>;
