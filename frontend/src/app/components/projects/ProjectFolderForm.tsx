"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { TextButtonUI } from "@mike/ui";
import {
    createProject,
    getLocalFolders,
    summarizeLocalFolder,
} from "@/app/lib/mikeApi";
import { chooseDesktopFolder } from "@/app/lib/desktopFiles";
import {
    folderRefusalAfter,
    folderSummarySentence,
    newProjectFolderPath,
    type ShownFolderRefusal,
} from "@/app/lib/projectFolders";
import { describeError } from "@/app/lib/userFacingError";
import type { Project } from "../shared/types";
import { SkeletonLine } from "../shared/TablePrimitive";
import { Modal } from "../modals/Modal";
import { ModalSegmentedToggle } from "../modals/ModalSegmentedToggle";
import { FieldLabel, FormTextInput } from "../ui/form-field";
import { ProjectFolderRefusal } from "./ProjectFolderRefusal";

type FolderChoice = "new" | "existing";

/** What is known of the folder the person chose. */
type FolderReading =
    | { state: "reading" }
    | { state: "read"; documents: number; folders: number; otherFiles: number }
    | { state: "refused"; refusal: ShownFolderRefusal }
    | { state: "failed"; message: string };

const FOLDER_OPTIONS: { value: FolderChoice; label: string }[] = [
    { value: "new", label: "New folder" },
    { value: "existing", label: "Existing folder" },
];

export interface ProjectFolderFormProps {
    open: boolean;
    /** As NewProjectModal's: a project made here always reaches `onCreated`. */
    onClose: (createdWithoutHandover?: boolean) => void;
    onCreated: (project: Project) => void;
    /**
     * A folder already chosen, such as one dropped on the Projects page. The
     * form opens on Existing folder with it filled in.
     */
    initialFolder?: string | null;
}

/**
 * Desktop: the New project form. One step: a name, and whether the project
 * gets a new folder in Mike's Projects folder or reads a folder the person
 * already has.
 */
export function ProjectFolderForm(props: ProjectFolderFormProps) {
    // Mounted only while open, so each opening starts from its props.
    return props.open ? <OpenProjectFolderForm {...props} /> : null;
}

function OpenProjectFolderForm({
    onClose,
    onCreated,
    initialFolder,
}: ProjectFolderFormProps) {
    const formId = useId();
    const folderLabelId = useId();
    const [name, setName] = useState("");
    // A name the person typed is theirs: a folder's name does not replace it.
    const nameTyped = useRef(false);
    const [choice, setChoice] = useState<FolderChoice>(
        initialFolder ? "existing" : "new",
    );
    const [chosen, setChosen] = useState<{
        folder: string;
        reading: FolderReading;
    } | null>(
        initialFolder
            ? { folder: initialFolder, reading: { state: "reading" } }
            : null,
    );
    // Where new project folders go; null until the app has said.
    const [projectsFolder, setProjectsFolder] = useState<string | null>(null);
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Only the answer about the folder chosen last is shown.
    const asked = useRef(0);

    useEffect(() => {
        let cancelled = false;
        getLocalFolders()
            .then((folders) => {
                if (!cancelled) setProjectsFolder(folders.projects);
            })
            .catch(() => {
                // The location is shown for information only: without it
                // the project is still made, in the same place.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const summarize = useCallback(async (folder: string, turn: number) => {
        try {
            const summary = await summarizeLocalFolder(folder);
            if (asked.current !== turn) return;
            if (!summary.ok) {
                setChosen({
                    folder: summary.folder,
                    reading: { state: "refused", refusal: summary.refusal },
                });
                return;
            }
            setChosen({
                folder: summary.folder,
                reading: {
                    state: "read",
                    documents: summary.documents,
                    folders: summary.folders,
                    otherFiles: summary.otherFiles,
                },
            });
            if (!nameTyped.current) setName(summary.name);
        } catch (failure) {
            if (asked.current !== turn) return;
            setChosen({
                folder,
                reading: {
                    state: "failed",
                    message: describeError(failure, {
                        action: "read this folder",
                    }).message,
                },
            });
        }
    }, []);

    useEffect(() => {
        if (!initialFolder) return;
        asked.current += 1;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- read the folder the form was opened with; the state is set when the answer arrives
        void summarize(initialFolder, asked.current);
    }, [initialFolder, summarize]);

    async function chooseFolder() {
        const picked = await chooseDesktopFolder();
        if (!picked) {
            // Nothing picked and nothing picked before: back to a new
            // folder. A folder picked before stays the one chosen.
            if (!chosen) setChoice("new");
            return;
        }
        asked.current += 1;
        setError(null);
        setChoice("existing");
        setChosen({ folder: picked, reading: { state: "reading" } });
        void summarize(picked, asked.current);
    }

    function chooseKind(next: FolderChoice) {
        if (next === choice) return;
        setError(null);
        setChoice(next);
        // Selecting Existing folder opens the system's folder picker.
        if (next === "existing") void chooseFolder();
    }

    const trimmedName = name.trim();
    const folderReady = choice === "new" || chosen?.reading.state === "read";
    const canCreate = !!trimmedName && folderReady && !creating;

    async function create() {
        if (!canCreate) return;
        setCreating(true);
        setError(null);
        const existing = choice === "existing" ? chosen : null;
        try {
            const project = existing
                ? await createProject(
                      trimmedName,
                      undefined,
                      undefined,
                      undefined,
                      undefined,
                      undefined,
                      existing.folder,
                  )
                : await createProject(trimmedName);
            // POST /projects returns a bare row with no role fields, which
            // the list reads as "viewer". Whoever made a project on their
            // own computer is its owner.
            onCreated({
                ...project,
                is_owner: true,
                access_role: "owner",
                access_scope: "private",
                document_count:
                    existing?.reading.state === "read"
                        ? existing.reading.documents
                        : 0,
            });
            onClose();
        } catch (failure) {
            // The folder was checked when it was chosen, but another project
            // can have taken it, or it can have been moved, since.
            const refusal = existing
                ? await folderRefusalAfter(failure, existing.folder)
                : null;
            if (existing && refusal) {
                setChosen({
                    folder: existing.folder,
                    reading: { state: "refused", refusal },
                });
            } else {
                setError(
                    describeError(failure, { action: "create the project" })
                        .message,
                );
            }
            setCreating(false);
        }
    }

    function handleClose() {
        // Escape and the backdrop reach this too: leaving while the project
        // is being made would leave its outcome unreportable.
        if (creating) return;
        onClose();
    }

    return (
        <Modal
            open
            onClose={handleClose}
            size="md"
            className="h-auto"
            breadcrumbs={["Projects", "New project"]}
            cancelAction={{
                label: "Cancel",
                onClick: handleClose,
                disabled: creating,
            }}
            primaryAction={{
                label: creating ? "Creating…" : "Create",
                type: "submit",
                form: formId,
                disabled: !canCreate,
            }}
        >
            <form
                id={formId}
                onSubmit={(event) => {
                    event.preventDefault();
                    void create();
                }}
                className="space-y-6"
            >
                <div>
                    <FieldLabel htmlFor={`${formId}-name`}>
                        Project name
                    </FieldLabel>
                    <FormTextInput
                        id={`${formId}-name`}
                        type="text"
                        value={name}
                        onChange={(event) => {
                            // Cleared, the field takes a folder's name again.
                            nameTyped.current = event.target.value !== "";
                            setName(event.target.value);
                        }}
                        placeholder="Add project name"
                        variant="minimal"
                        disabled={creating}
                        autoFocus
                    />
                </div>

                <div>
                    <FieldLabel as="p" id={folderLabelId}>
                        Folder
                    </FieldLabel>
                    <div role="group" aria-labelledby={folderLabelId}>
                        <ModalSegmentedToggle
                            value={choice}
                            onChange={chooseKind}
                            options={FOLDER_OPTIONS}
                            disabled={creating}
                        />
                    </div>

                    {/* One line for a new folder, two for an existing one;
                        the room for both is kept so the form does not jump. */}
                    <div className="mt-3 min-h-12 space-y-1 text-sm">
                        {choice === "new" ? (
                            projectsFolder === null ? (
                                <FolderLineSkeleton className="w-64" />
                            ) : (
                                <p className="text-gray-500 [overflow-wrap:anywhere]">
                                    {newProjectFolderPath(projectsFolder, name)}
                                </p>
                            )
                        ) : chosen ? (
                            <>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <p className="min-w-0 text-gray-700 [overflow-wrap:anywhere]">
                                        {chosen.folder}
                                    </p>
                                    <TextButtonUI
                                        size="xs"
                                        className="-mx-1.5 h-5"
                                        onClick={() => void chooseFolder()}
                                        disabled={creating}
                                    >
                                        Choose a different folder
                                    </TextButtonUI>
                                </div>
                                {chosen.reading.state === "reading" ? (
                                    <FolderLineSkeleton className="w-72" />
                                ) : chosen.reading.state === "read" ? (
                                    <p role="status" className="text-gray-500">
                                        {folderSummarySentence(chosen.reading)}
                                    </p>
                                ) : chosen.reading.state === "refused" ? (
                                    <ProjectFolderRefusal
                                        refusal={chosen.reading.refusal}
                                        className="text-red-600"
                                    />
                                ) : (
                                    <p role="alert" className="text-red-600">
                                        {chosen.reading.message}
                                    </p>
                                )}
                            </>
                        ) : null}
                    </div>
                </div>

                {error && (
                    // role="alert" so the failure is announced, not just
                    // painted red under a form the person may not be reading.
                    <p
                        role="alert"
                        className="text-sm text-red-600 [overflow-wrap:anywhere]"
                    >
                        {error}
                    </p>
                )}
            </form>
        </Modal>
    );
}

/** Stands for a line of `text-sm` that has not arrived yet. */
function FolderLineSkeleton({ className }: { className: string }) {
    return (
        <div className="flex h-5 items-center" aria-hidden="true">
            <SkeletonLine className={`max-w-full ${className}`} />
        </div>
    );
}
