export type SunkMessage = {
  from: string;
  to: string[];
  headers: Record<string, string>;
  subject: string;
  text: string;
  html: string;
  link: string | null;
  token: string | null;
};
export type SmtpSink = {
  port: number;
  messages: SunkMessage[];
  connections(): number;
  waitFor(address: string, subject?: string, options?: { after?: number; timeoutMs?: number }): Promise<SunkMessage>;
  close(): Promise<void>;
};
export declare function startSmtpSink(options?: { port?: number; refuse?: (address: string) => boolean }): Promise<SmtpSink>;
