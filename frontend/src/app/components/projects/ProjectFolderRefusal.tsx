"use client";

import Link from "next/link";
import {
    folderRefusalSentence,
    type ShownFolderRefusal,
} from "@/app/lib/projectFolders";
import { cn } from "@/app/lib/utils";

/**
 * Desktop: why a folder cannot be a project, in one sentence. A refusal
 * about another project links to it.
 */
export function ProjectFolderRefusal({
    refusal,
    className,
}: {
    refusal: ShownFolderRefusal;
    className?: string;
}) {
    const { before, project, after } = folderRefusalSentence(refusal);
    return (
        <p role="alert" className={cn("[overflow-wrap:anywhere]", className)}>
            {before}
            {project ? (
                <Link
                    href={`/projects/${project.id}`}
                    className="rounded-sm font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                >
                    {project.name}
                </Link>
            ) : null}
            {after}
        </p>
    );
}
