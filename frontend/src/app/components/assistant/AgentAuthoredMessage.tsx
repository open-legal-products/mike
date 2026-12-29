"use client";

import { useId, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { MessageOrigin } from "../shared/types";
import { withoutMarkdownNode } from "./message/messageStyles";

/**
 * A user-role message nobody typed (chat_messages.origin). The stored text
 * starts with a bracketed label for the model, then the message: an incoming
 * agent's words, or the JSON of the results remote agents sent back. The
 * label is the model's; people see who wrote the message instead.
 */
export function stripAgentLabel(content: string): string {
    if (!content.startsWith("[")) return content;
    const end = content.indexOf("]\n\n");
    return end === -1 ? content : content.slice(end + 3);
}

export type RemoteResult = { agent: string; state: string; result: string };

/** The results in a remote_results message, or null when they cannot be read. */
export function parseRemoteResults(content: string): RemoteResult[] | null {
    try {
        const parsed: unknown = JSON.parse(stripAgentLabel(content));
        if (!Array.isArray(parsed)) return null;
        return parsed.flatMap((item) =>
            item && typeof item === "object" && typeof item.agent === "string"
                ? [
                      {
                          agent: item.agent,
                          state: typeof item.state === "string" ? item.state : "",
                          result: typeof item.result === "string" ? item.result : "",
                      },
                  ]
                : [],
        );
    } catch {
        return null;
    }
}

const STATE_LABELS: Record<string, string> = {
    completed: "Answered",
    "input-required": "Asks for more",
    "auth-required": "Needs you to sign in again",
    failed: "Could not do it",
    rejected: "Declined",
    canceled: "Cancelled",
    expired: "No answer within 24 hours",
};

/**
 * An agent's answer, in the Markdown agents write. It is external content:
 * images are left out (showing one would fetch it from wherever the agent
 * points), and links open in a new tab without a referrer.
 */
export function ResultMarkdown({ text }: { text: string }) {
    return (
        <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            disallowedElements={["img"]}
            unwrapDisallowed
            components={{
                a: (props) => (
                    <a {...withoutMarkdownNode(props)} target="_blank" rel="noopener noreferrer nofollow" />
                ),
            }}
        >
            {text}
        </ReactMarkdown>
    );
}

function ResultText({ text }: { text: string }) {
    const [open, setOpen] = useState(false);
    const id = useId();
    const long = text.length > 280 || text.split("\n").length > 4;
    return (
        <div className="mt-1">
            <div
                id={id}
                // Clipped text keeps its links out of the tab order.
                inert={long && !open}
                className={`text-sm text-gray-800 [overflow-wrap:anywhere] [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_a]:underline [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium ${long && !open ? "max-h-24 overflow-hidden" : ""}`}
            >
                <ResultMarkdown text={text} />
            </div>
            {long && (
                <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={id}
                    onClick={() => setOpen((value) => !value)}
                    className="mt-1 rounded text-xs text-gray-600 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                >
                    {open ? "Show less" : "Show the whole answer"}
                </button>
            )}
        </div>
    );
}

export function AgentAuthoredMessage({ origin, content }: { origin: MessageOrigin; content: string }) {
    if (origin === "a2a") {
        return (
            <div className="w-full flex flex-col items-end gap-1">
                <p className="text-xs text-gray-500">Sent by an incoming agent over A2A</p>
                <div className="max-w-[80%] bg-gray-100 rounded-xl px-4 py-3">
                    <p className="text-sm text-gray-900 whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {stripAgentLabel(content)}
                    </p>
                </div>
            </div>
        );
    }
    const results = parseRemoteResults(content);
    return (
        <section aria-label="Results from remote agents" className="w-full rounded-xl bg-gray-50 px-4 py-3">
            <p className="text-xs font-medium text-gray-600">Remote agents answered</p>
            {results === null ? (
                <p className="mt-1 text-sm text-gray-600">Their results could not be shown.</p>
            ) : (
                <ul className="mt-2 space-y-3">
                    {results.map((item, index) => (
                        <li key={index}>
                            <p className="text-sm text-gray-900 [overflow-wrap:anywhere]">
                                <span className="font-medium">{item.agent}</span>
                                <span className="text-gray-500"> · {STATE_LABELS[item.state] ?? item.state}</span>
                            </p>
                            {item.result && <ResultText text={item.result} />}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
