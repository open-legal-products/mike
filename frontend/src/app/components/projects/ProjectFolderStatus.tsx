"use client";

import { useState } from "react";
import { NoticeCardUI, PillButtonUI } from "@mike/ui";
import {
    locateProjectFolder,
    type ProjectFolderStatus as FolderStatus,
} from "@/app/lib/mikeApi";
import { chooseDesktopFolder } from "@/app/lib/desktopFiles";
import {
    folderRefusalAfter,
    readingProgressText,
    type ShownFolderRefusal,
} from "@/app/lib/projectFolders";
import { notifyError } from "@/app/lib/userFacingError";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { ProjectFolderRefusal } from "./ProjectFolderRefusal";

/**
 * Desktop: what the project page says about the project's folder, under its
 * header. Nothing while all is well. While the documents' text is still
 * being read, how far that has got; when the folder is not where it was, a
 * notice that asks where it is now.
 *
 * `status` comes from `useProjectFolderStatus`; `onChanged` asks again.
 */
export function ProjectFolderStatus({
    projectId,
    status,
    onChanged,
}: {
    projectId: string;
    status: FolderStatus | null;
    onChanged: () => Promise<unknown> | void;
}) {
    const [locating, setLocating] = useState(false);
    // Each time the folder goes missing is a time of its own, and so is
    // each project: a folder refused in one is not said to be refused in
    // the next, where nothing has been tried yet.
    const missing = status?.missing === true;
    const [time, setTime] = useState({ projectId, missing, count: 0 });
    if (time.projectId !== projectId || time.missing !== missing) {
        setTime({ projectId, missing, count: time.count + 1 });
    }
    const [refused, setRefused] = useState<{
        during: number;
        refusal: ShownFolderRefusal;
    } | null>(null);
    const refusal = refused?.during === time.count ? refused.refusal : null;
    // A folder known only by the names in it: the person is asked.
    const [asked, setAsked] = useState<{
        during: number;
        folder: string;
    } | null>(null);
    const unsure = asked?.during === time.count ? asked.folder : null;

    if (!status) return null;
    // A folder that cannot be found is not being read.
    const reading = status.missing ? null : readingProgressText(status);
    if (!status.missing && !reading) return null;

    async function locateAt(folder: string, confirmed = false) {
        const during = time.count;
        setLocating(true);
        setRefused(null);
        setAsked(null);
        try {
            const located = confirmed
                ? await locateProjectFolder(projectId, folder, true)
                : await locateProjectFolder(projectId, folder);
            if (located.ok) await onChanged();
            else setAsked({ during, folder });
        } catch (error) {
            const refusal = await folderRefusalAfter(error, folder, projectId);
            if (refusal) setRefused({ during, refusal });
            else
                notifyError(error, {
                    action: "locate this project's folder",
                    dedupeKey: `project-folder-locate:${projectId}`,
                    onRetry: () => void locateAt(folder, confirmed),
                });
        } finally {
            setLocating(false);
        }
    }

    async function locate() {
        const folder = await chooseDesktopFolder();
        if (folder) await locateAt(folder);
    }

    return (
        <div className="shrink-0 px-3 pb-3">
            {status.missing ? (
                <NoticeCardUI
                    tone="error"
                    role="status"
                    title="This project's folder can't be found"
                    // Where it was, to know which folder to look for.
                    message={status.folder ?? undefined}
                    actions={
                        <PillButtonUI
                            tone="black"
                            size="sm"
                            onClick={() => void locate()}
                            loading={locating}
                        >
                            Locate folder
                        </PillButtonUI>
                    }
                >
                    {refusal ? (
                        <ProjectFolderRefusal
                            refusal={refusal}
                            className="mt-1 text-red-600"
                        />
                    ) : null}
                </NoticeCardUI>
            ) : (
                <p className="text-xs text-gray-500">{reading}</p>
            )}
            <ConfirmPopup
                open={status.missing && unsure !== null}
                title="Is this the project's folder?"
                message="Its files have the same names as this project's documents, but none could be matched to them."
                confirmLabel="Use this folder"
                onConfirm={() => {
                    if (unsure) void locateAt(unsure, true);
                }}
                onCancel={() => setAsked(null)}
            />
        </div>
    );
}
