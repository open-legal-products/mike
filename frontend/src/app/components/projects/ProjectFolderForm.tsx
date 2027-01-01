"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
    LIQUID_GLASS_SUBTLE_CLASS,
    PillButtonUI,
    ToggleSwitchUI,
} from "@mike/ui";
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
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { ClosedProjectSvgIcon } from "../shared/FolderSvgIcon";
import type { Project } from "../shared/types";
import { SkeletonLine } from "../shared/TablePrimitive";
import { Modal } from "../modals/Modal";
import { ModalSegmentedToggle } from "../modals/ModalSegmentedToggle";
import { FieldLabel, FormTextInput } from "../ui/form-field";
import { ProjectFolderRefusal } from "./ProjectFolderRefusal";
import { ProjectPracticeField } from "./ProjectPracticeField";

type FolderChoice = "new" | "existing";

/** What is known of the folder the person chose. */
type FolderReading =
    | { state: "reading" }
    | {
          state: "read";
          documents: number;
          folders: number;
          otherFiles: number;
          unread: number;
      }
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
 * Desktop: the New project form. One step: the project's details, and
 * whether it gets a new folder in Mike's Projects folder or reads a folder
 * the person already has.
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
    const [cmNumber, setCmNumber] = useState("");
    // Practice and project memory start from the person's own settings,
    // until they choose otherwise for this project.
    const { profile } = useUserProfile();
    const [practiceChosen, setPracticeChosen] = useState<string | null>(null);
    const practice =
        practiceChosen ??
        profile?.practiceAreas.find((area) => area.trim())?.trim() ??
        "";
    const [memoryChosen, setMemoryChosen] = useState<boolean | null>(null);
    const memoryEnabled =
        memoryChosen ?? profile?.projectMemoryDefault !== false;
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
                    unread: summary.unread,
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
        const trimmedPractice = practice.trim();
        try {
            const project = await createProject(
                trimmedName,
                cmNumber.trim() || undefined,
                trimmedPractice && trimmedPractice !== "Other"
                    ? trimmedPractice
                    : undefined,
                undefined,
                memoryEnabled,
                undefined,
                existing?.folder,
            );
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
            breadcrumbs={["Projects", "New project"]}
            primaryAction={{
                label: creating ? "Creating…" : "Create project",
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
                className="flex min-h-0 flex-1 flex-col"
            >
                <div
                    data-modal-scroll
                    className="min-h-0 flex-1 space-y-6 overflow-y-auto pb-1"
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
                                // Cleared, the field takes a folder's name
                                // again.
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
                            Files
                        </FieldLabel>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                            <div
                                role="group"
                                aria-labelledby={folderLabelId}
                                className="shrink-0"
                            >
                                <ModalSegmentedToggle
                                    value={choice}
                                    onChange={chooseKind}
                                    options={FOLDER_OPTIONS}
                                    disabled={creating}
                                />
                            </div>
                            {choice === "new" &&
                                (projectsFolder === null ? (
                                    <FolderLineSkeleton className="w-64" />
                                ) : (
                                    <p className="min-w-0 text-sm text-gray-500 [overflow-wrap:anywhere]">
                                        Mike creates{" "}
                                        <span className="text-gray-700">
                                            {newProjectFolderPath(
                                                projectsFolder,
                                                name,
                                            )}
                                        </span>
                                    </p>
                                ))}
                        </div>

                        {choice === "existing" && chosen && (
                            <div
                                className={`mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl px-4 py-3 text-sm ${LIQUID_GLASS_SUBTLE_CLASS}`}
                            >
                                <ClosedProjectSvgIcon
                                    className="mt-0.5 h-4 w-4 shrink-0 self-start"
                                    aria-hidden="true"
                                />
                                <div className="min-w-0 flex-1 basis-48 space-y-1">
                                    <p className="text-gray-900 [overflow-wrap:anywhere]">
                                        {chosen.folder}
                                    </p>
                                    {chosen.reading.state === "reading" ? (
                                        <FolderLineSkeleton className="w-72" />
                                    ) : chosen.reading.state === "read" ? (
                                        <p
                                            role="status"
                                            className="text-gray-500"
                                        >
                                            {folderSummarySentence(
                                                chosen.reading,
                                            )}
                                        </p>
                                    ) : chosen.reading.state === "refused" ? (
                                        <ProjectFolderRefusal
                                            refusal={chosen.reading.refusal}
                                            className="text-red-600"
                                        />
                                    ) : (
                                        <p
                                            role="alert"
                                            className="text-red-600"
                                        >
                                            {chosen.reading.message}
                                        </p>
                                    )}
                                </div>
                                <PillButtonUI
                                    tone="white"
                                    className="shrink-0"
                                    onClick={() => void chooseFolder()}
                                    disabled={creating}
                                >
                                    Change…
                                </PillButtonUI>
                            </div>
                        )}
                    </div>

                    <div>
                        <FieldLabel htmlFor={`${formId}-cm-number`}>
                            CM number
                        </FieldLabel>
                        <FormTextInput
                            id={`${formId}-cm-number`}
                            type="text"
                            value={cmNumber}
                            onChange={(event) =>
                                setCmNumber(event.target.value)
                            }
                            placeholder="Add a CM number..."
                            variant="minimal"
                            className="text-xl text-gray-600"
                            disabled={creating}
                        />
                    </div>

                    <div>
                        <FieldLabel htmlFor={`${formId}-practice`}>
                            Practice
                        </FieldLabel>
                        <ProjectPracticeField
                            id={`${formId}-practice`}
                            value={practice}
                            onChange={setPracticeChosen}
                            disabled={creating}
                        />
                    </div>

                    <div>
                        <FieldLabel as="p">Project memory</FieldLabel>
                        <ToggleSwitchUI
                            checked={memoryEnabled}
                            onCheckedChange={setMemoryChosen}
                            disabled={creating}
                            aria-label="Enable project memory"
                        >
                            {memoryEnabled ? "On" : "Off"}
                        </ToggleSwitchUI>
                    </div>

                    {error && (
                        // role="alert" so the failure is announced, not just
                        // painted red under a form the person may not be
                        // reading.
                        <p
                            role="alert"
                            className="text-sm text-red-600 [overflow-wrap:anywhere]"
                        >
                            {error}
                        </p>
                    )}
                </div>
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
