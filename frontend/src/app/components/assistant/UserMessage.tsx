"use client";

import { useState } from "react";
import Link from "next/link";
import { PlaybookSkeuoIcon } from "../shared/AppSidebarSkeuoIcons";
import { playbookPath } from "../playbooks/PlaybookTable";
import { FileTypeIcon } from "../shared/FileTypeIcon";
import { SkillSkeuoIcon } from "../shared/AppSidebarSkeuoIcons";
import type { MessageFile, MessageOrigin } from "../shared/types";
import { AgentAuthoredMessage } from "./AgentAuthoredMessage";
import { LIQUID_GLASS_FLAT_CLASS, ExcerptModalUI, ExcerptPillUI } from "@mike/ui";
import {
    parseExcerpts,
    type MessageExcerpt,
} from "@mike/client";

interface Props {
    content: string;
    /** Set when nobody typed the message: an agent wrote it. */
    origin?: MessageOrigin;
    files?: MessageFile[];
    skill?: { id: string; title: string };
    /** The playbook this message ran; its pill links to the playbook. */
    playbook?: { id: string; title: string };
    onFileClick?: (file: MessageFile) => void;
    /** Reveals the skill this message ran, in the skill modal. */
    onSkillClick?: (skill: { id: string; title: string }) => void;
}

export function UserMessage(props: Props) {
    if (props.origin) return <AgentAuthoredMessage origin={props.origin} content={props.content} />;
    return <TypedUserMessage {...props} />;
}

function TypedUserMessage({
    content,
    files,
    skill,
    playbook,
    onFileClick,
    onSkillClick,
}: Props) {
    const hasFiles = files && files.length > 0;
    // Passages quoted from an earlier response travel as leading blockquotes;
    // here they are pills that open the passage, as in the composer.
    const { excerpts, body } = parseExcerpts(content);
    const [openExcerpt, setOpenExcerpt] = useState<MessageExcerpt | null>(
        null,
    );

    return (
        <div className="w-full flex justify-end">
            <div className="max-w-[80%] bg-gray-100 rounded-xl px-4 py-3">
                {body && (
                    <p className="text-sm text-gray-900 whitespace-pre-wrap">
                        {body}
                    </p>
                )}
                {(skill || playbook || hasFiles || excerpts.length > 0) && (
                    <div
                        className={`flex flex-wrap justify-end gap-1.5 ${body ? "mt-3" : ""}`}
                    >
                        {excerpts.map((excerpt, i) => (
                            <ExcerptPillUI
                                key={`excerpt-${i}`}
                                excerpt={excerpt}
                                onOpen={() => setOpenExcerpt(excerpt)}
                            />
                        ))}
                        {skill && (
                            <div className="inline-flex items-center gap-1 pl-2 pr-2.5 py-0.5 rounded-full text-xs bg-blue-600 text-white shadow border border-blue-600">
                                {onSkillClick ? (
                                    <button
                                        type="button"
                                        onClick={() => onSkillClick(skill)}
                                        aria-label={`Open skill ${skill.title}`}
                                        className="inline-flex min-w-0 items-center gap-1 rounded-full transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                                    >
                                        <SkillSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                                        <span className="max-w-[140px] truncate">
                                            {skill.title}
                                        </span>
                                    </button>
                                ) : (
                                    <>
                                        <SkillSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                                        <span className="max-w-[140px] truncate">
                                            {skill.title}
                                        </span>
                                    </>
                                )}
                            </div>
                        )}
                        {playbook && (
                            <Link
                                href={playbookPath(playbook.id)}
                                aria-label={`Open playbook ${playbook.title}`}
                                className="inline-flex min-w-0 items-center gap-1 rounded-full border border-slate-700 bg-slate-700 py-0.5 pl-2 pr-2.5 text-xs text-white shadow transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                            >
                                <PlaybookSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                                <span className="max-w-[140px] truncate">
                                    {playbook.title}
                                </span>
                            </Link>
                        )}
                        {hasFiles &&
                            files.map((f, i) => {
                                const className =
                                    `inline-flex items-center gap-1 rounded-[10px] py-0.5 pl-2 pr-2.5 text-xs text-gray-800 ${LIQUID_GLASS_FLAT_CLASS}`;
                                const fileContent = (
                                    <>
                                        <FileTypeIcon
                                            fileType={f.filename}
                                            className="h-2.5 w-2.5"
                                        />
                                        <span className="max-w-[140px] truncate">
                                            {f.filename}
                                        </span>
                                    </>
                                );
                                return f.document_id && onFileClick ? (
                                    <button
                                        key={i}
                                        type="button"
                                        onClick={() => onFileClick(f)}
                                        aria-label={`Open ${f.filename}`}
                                        className={`${className} cursor-pointer transition-colors hover:bg-white/80`}
                                    >
                                        {fileContent}
                                    </button>
                                ) : (
                                    <div key={i} className={className}>
                                        {fileContent}
                                    </div>
                                );
                            })}
                    </div>
                )}
            </div>
            <ExcerptModalUI
                excerpt={openExcerpt}
                onClose={() => setOpenExcerpt(null)}
            />
        </div>
    );
}
