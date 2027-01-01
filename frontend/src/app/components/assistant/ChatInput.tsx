"use client";

import {
    useState,
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    forwardRef,
    useImperativeHandle,
    useMemo,
    type ForwardedRef,
} from "react";
import {
    ArrowRight,
    Square,
    X,
} from "lucide-react";
import {
    PlaybookSkeuoIcon,
    SkillSkeuoIcon,
} from "../shared/AppSidebarSkeuoIcons";
import { AddDocButton } from "./AddDocButton";
import { PlaybookPickerModal } from "../playbooks/PlaybookPickerModal";
import {
    PlaybookPillUI,
    COMPOSER_SEND_BUTTON_CLASS,
    ExcerptModalUI,
    ExcerptPillUI,
} from "@mike/ui";
import { UploadOverlay } from "./UploadOverlay";
import { DESKTOP } from "@/app/lib/target";
import {
    ADD_WORD,
    ADD_WORD_LOWER,
    ADDED_WORD_LOWER,
    ADDING_WORD,
} from "@/app/lib/documentWording";
import { notifyDocumentsAdded } from "@/app/lib/documentFileActions";
import {
    collectDroppedDocumentUploadEntries,
    MAX_DOCUMENTS_PER_DIRECTORY_UPLOAD,
} from "@/app/lib/documentDirectoryUpload";
import { DocumentPill } from "../shared/DocumentPill";
import { AddDocumentsModal } from "../modals/AddDocumentsModal";
import { AssistantSkillModal } from "./AssistantSkillModal";
import { SKILL_SLASH_MENU_ID, SkillSlashMenu } from "./SkillSlashMenu";
import {
    exactSlashSkill,
    matchingSlashSkills,
    slashCommandQuery,
    withoutSlashCommand,
    skillSlashCommand,
} from "./skillSlashCommands";
import { ApiKeyMissingPopup } from "../popups/ApiKeyMissingPopup";
import {
    ModelToggle,
    firstOfferedModelId,
    useOfferedModels,
    type ReasoningLevel,
} from "./ModelToggle";
import { NoModelsWarningPopup } from "../popups/NoModelsWarningPopup";
import { WarningPopup } from "../popups/WarningPopup";
import {
    useSelectedModel,
    useSelectedReasoning,
} from "@/app/hooks/useSelectedModel";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useModelApiKeys } from "@/app/hooks/useModelApiKeys";
import { useModelRouterSelections } from "@/app/hooks/useModelRouterSelections";
import {
    getModelProvider,
    isModelAvailable,
    type ModelProvider,
} from "@/app/lib/modelAvailability";
import type { Document, Message, Skill } from "../shared/types";
import type { DirectoryTab } from "../shared/useDirectoryData";
import { cn } from "@/app/lib/utils";
import { LIQUID_GLASS_TRANSLUCENT_CLASS } from "@/app/components/ui/liquid-surface";
import {
    UploadBatchError,
    failedUploadMessage,
    listSkills,
    uploadProjectDocuments,
    uploadStandaloneDocuments,
    type UploadProgress,
} from "@/app/lib/mikeApi";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";
import { useDocumentWorkspace } from "@/app/contexts/WorkspaceContext";
import {
    SUPPORTED_DOCUMENT_ACCEPT,
    formatUnsupportedDocumentWarning,
    partitionSupportedDocumentFiles,
} from "@/app/lib/documentUploadValidation";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { serializeExcerpts, type MessageExcerpt, type NoModelsReason } from "@mike/client";
import { useConfiguredModels } from "@/app/hooks/useConfiguredModels";

export interface ChatInputHandle {
    addDoc: (doc: Document) => void;
    addFiles: (files: File[]) => void;
    /** Quotes a passage of an assistant response above the next message. */
    addExcerpt: (excerpt: MessageExcerpt) => void;
    startSkill: (
        skill: { id: string; title: string },
        prompt?: string,
    ) => void;
    startSkillDocumentSelection: (
        skill: { id: string; title: string },
        prompt?: string,
        options?: { initialDocumentTab?: DirectoryTab },
    ) => void;
    /** Attaches a playbook to run on the documents, as the picker does. */
    attachPlaybook: (playbook: { id: string; title: string }) => void;
}

interface Props {
    onSubmit: (message: Message) => void;
    onCancel: () => void;
    isLoading: boolean;
    /**
     * Whether the caller may write into this chat. False renders a read-only
     * composer — sending, attaching, and drop-uploads stay off, matching
     * what the server would refuse for a project viewer.
     *
     * `null` means the answer has not arrived. The composer is closed exactly
     * as for `false`, but the placeholder stays neutral: telling an owner
     * "Viewing only — sending needs edit access" for the length of a fetch,
     * on every cold load, is a wrong statement about their access, not a
     * loading state.
     */
    canSend?: boolean | null;
    /**
     * Whether this chat's history is still on its way. Kept apart from
     * `canSend` on purpose: both close the composer, but only one of them is
     * about permissions, and saying the wrong one is a lie to the reader.
     * While an answer is still streaming into the thread `isLoading` is set
     * too, and the composer says so.
     */
    chatLoading?: boolean;
    hideAddDocButton?: boolean;
    hideSkillButton?: boolean;
    projectName?: string;
    projectCmNumber?: string | null;
    projectId?: string;
    /** Whether window-level file drops should be captured by this composer. */
    enableGlobalFileDrop?: boolean;
    /** Whether dropped files should be added to the project or only attached. */
    dropUploadsToProject?: boolean;
    onDocumentsUploaded?: (documents: Document[]) => void;
    onDocumentClick?: (document: Document) => void;
    chatModel?: string | null;
    chatReasoningLevel?: ReasoningLevel | null;
    chatKey?: string | null;
}

/**
 * What the closed composer tells the reader.
 *
 * Order matters. A reader without edit access is told about the grant even
 * while the thread loads, because that is the reason that will still be true
 * afterwards. Otherwise a load in progress explains itself — and when a
 * response is running (a turn started before the reader left keeps
 * `isLoading` set when they come back) it says which one, instead of
 * inventing a permission problem.
 */
function placeholderFor({
    canSend,
    chatLoading,
    isLoading,
}: {
    canSend: boolean | null;
    chatLoading: boolean;
    isLoading: boolean;
}): string {
    if (canSend === null) return "Loading…";
    if (!canSend) return "Viewing only — sending needs edit access";
    if (!chatLoading) return "How can I help?";
    return isLoading ? "A response is still arriving…" : "Loading this chat…";
}

function ChatInputForChatImpl(
    {
        onSubmit,
        onCancel,
        isLoading,
        canSend = true,
        chatLoading = false,
        hideAddDocButton,
        hideSkillButton,
        projectName,
        projectCmNumber,
        projectId,
        enableGlobalFileDrop = true,
        dropUploadsToProject = true,
        onDocumentsUploaded,
        onDocumentClick,
        chatModel,
        chatReasoningLevel,
        chatKey,
    }: Props,
    ref: ForwardedRef<ChatInputHandle>,
) {
    // A document attached to a chat outside a project belongs to the
    // workspace it is uploaded in.
    const workspace = useDocumentWorkspace();
    // Sending needs both a grant and a loaded thread; the placeholder below
    // names whichever one is missing.
    const composerOpen = canSend === true && !chatLoading;
    const [value, setValue] = useState("");
    const [attachedDocs, setAttachedDocs] = useState<Document[]>([]);
    const [excerpts, setExcerpts] = useState<MessageExcerpt[]>([]);
    const [openExcerpt, setOpenExcerpt] = useState<MessageExcerpt | null>(
        null,
    );
    const [selectedSkill, setSelectedSkill] = useState<{
        id: string;
        title: string;
    } | null>(null);
    const {
        profile,
        loading: profileLoading,
        apiKeysDegraded,
        persistChatModelSelection,
        persistChatReasoningSelection,
    } = useUserProfile();
    // Unknown key state → availability is UNKNOWN; undefined makes every key
    // gate (submit check + model toggle) fail open instead of treating "we
    // couldn't ask" as "no keys configured". In an organization workspace
    // these are the organization's keys, not the profile's.
    const apiKeys = useModelApiKeys();
    const configuredModels = useConfiguredModels();
    const configuredModelIds = useMemo(
        () => configuredModels.map((model) => model.id),
        [configuredModels],
    );
    // A degraded profile is the local fallback, whose router lists are empty
    // because the truth is UNKNOWN. Passing them on would let one dropped
    // /user/profile request rewrite the saved composer selection to the
    // default — permanently. null means "not loaded", which the hook leaves
    // the stored selection alone for.
    // In an organization workspace these are the lists that govern its keys.
    const savedRouterSelections = useModelRouterSelections();
    const profileKnown = !(profileLoading && !profile);
    const { availableModels: offeredModels } = useOfferedModels({
        apiKeys,
        apiKeysLoading: !profileKnown,
        routerSelections: savedRouterSelections,
    });
    const [model, setModel] = useSelectedModel({
        selectionKey: chatKey,
        chatModel,
        lastSelectedModel: profile?.lastSelectedChatModel,
        routerSelections:
            savedRouterSelections && !apiKeysDegraded
                ? savedRouterSelections
                : null,
        apiKeys,
        configuredModelIds,
        fallbackModel: profileKnown ? firstOfferedModelId(offeredModels) : null,
    });
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const controlsRef = useRef<HTMLDivElement>(null);
    const [compactControls, setCompactControls] = useState(false);
    const [docSelectorOpen, setDocSelectorOpen] = useState(false);
    const [docSelectorInitialTab, setDocSelectorInitialTab] =
        useState<DirectoryTab>("files");
    const [skillModalOpen, setSkillModalOpen] = useState(false);
    // A playbook picked to run on the attached documents, like a skill.
    const [selectedPlaybook, setSelectedPlaybook] = useState<{
        id: string;
        title: string;
    } | null>(null);
    const [playbookModalOpen, setPlaybookModalOpen] = useState(false);
    const [playbookModalInitialId, setPlaybookModalInitialId] = useState<
        string | undefined
    >(undefined);
    // Set when the modal is opened from a pill, so it lands on that skill
    // instead of the picker's default listing.
    const [skillModalInitialId, setSkillModalInitialId] = useState<
        string | undefined
    >(undefined);
    const [apiKeyModalProvider, setApiKeyModalProvider] =
        useState<ModelProvider | null>(null);
    const [noModelsWarning, setNoModelsWarning] =
        useState<NoModelsReason | null>(null);
    const [modelRequiredWarning, setModelRequiredWarning] = useState(false);
    const [reasoningLevel, setReasoningLevel] = useSelectedReasoning({
        selectionKey: chatKey,
        chatReasoningLevel,
        lastSelectedReasoningLevel: profile?.lastSelectedReasoningLevel,
    });
    const [isDraggingFiles, setIsDraggingFiles] = useState(false);
    const [uploadingFiles, setUploadingFiles] = useState<
        Array<{ clientId: string; filename: string }>
    >([]);
    const [uploadWarning, setUploadWarning] = useState<string | null>(null);
    const [droppedDocuments, setDroppedDocuments] = useState<Document[]>([]);
    const [slashSkills, setSlashSkills] = useState<Skill[] | null>(
        null,
    );
    const [activeSlashIndex, setActiveSlashIndex] = useState(0);
    const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
    const dragDepthRef = useRef(0);
    const localFileInputRef = useRef<HTMLInputElement>(null);
    const settingsSaveRef = useRef<Promise<boolean>>(Promise.resolve(true));
    // `ChatInput` keys this component by chat. Mark this generation inactive
    // during the keyed unmount so upload callbacks from the previous thread
    // cannot mutate its replacement or call outward with stale documents.
    const uploadGenerationActiveRef = useRef(true);
    useLayoutEffect(() => {
        uploadGenerationActiveRef.current = true;
        return () => {
            uploadGenerationActiveRef.current = false;
        };
    }, []);

    const handleModelChange = useCallback(
        (nextModel: string) => {
            setModel(nextModel);
            // Keep rapid picker changes ordered so the final database value
            // always matches the final visible selection.
            settingsSaveRef.current = settingsSaveRef.current
                .catch(() => false)
                .then(() => persistChatModelSelection(nextModel, chatKey));
        },
        [chatKey, persistChatModelSelection, setModel],
    );

    const handleReasoningChange = useCallback(
        (nextLevel: ReasoningLevel) => {
            setReasoningLevel(nextLevel);
            settingsSaveRef.current = settingsSaveRef.current
                .catch(() => false)
                .then(() =>
                    persistChatReasoningSelection(nextLevel, chatKey),
                );
        }, [
            chatKey,
            persistChatReasoningSelection,
            setReasoningLevel,
        ],
    );

    const chatSettingsLoading =
        !!chatKey &&
        (chatModel === undefined || chatReasoningLevel === undefined);

    const slashQuery = slashCommandQuery(value);
    const matchingSkills = matchingSlashSkills(
        slashSkills ?? [],
        slashQuery,
    );
    const slashCommandsLoading = slashQuery !== null && slashSkills === null;
    const slashMenuOpen =
        !slashMenuDismissed &&
        !selectedSkill &&
        slashQuery !== null &&
        matchingSkills.length > 0;
    const resolvedSlashIndex = Math.min(
        activeSlashIndex,
        Math.max(0, matchingSkills.length - 1),
    );

    useEffect(() => {
        const el = controlsRef.current;
        if (!el) return;
        const update = () => setCompactControls(el.offsetWidth < 430);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (!slashCommandsLoading) return;

        let cancelled = false;
        listSkills("assistant", workspace ?? "personal")
            .then((skills) => {
                if (!cancelled) setSlashSkills(skills);
            })
            .catch(() => {
                if (!cancelled) setSlashSkills([]);
            });

        return () => {
            cancelled = true;
        };
    }, [slashCommandsLoading, workspace]);

    const handleAddDocsFromSelector = useCallback(
        (selectedDocs: Document[]) => {
            setAttachedDocs((prev) => {
                const existing = new Set(prev.map((d) => d.id));
                return [
                    ...prev,
                    ...selectedDocs.filter((d) => !existing.has(d.id)),
                ];
            });
        },
        [],
    );

    const addAttachedDocuments = useCallback((documents: Document[]) => {
        setAttachedDocs((prev) => {
            const existing = new Set(prev.map((document) => document.id));
            return [
                ...prev,
                ...documents.filter((document) => !existing.has(document.id)),
            ];
        });
    }, []);

    const handleDroppedFiles = useCallback(
        async (files: File[]) => {
            if (!composerOpen) {
                if (canSend === false) {
                    setUploadWarning(
                        "Only someone with edit access can add documents.",
                    );
                }
                return;
            }
            const { supported, unsupported } =
                partitionSupportedDocumentFiles(files);
            setUploadWarning(formatUnsupportedDocumentWarning(unsupported));
            if (supported.length === 0) return;

            const uploadInputs = supported.map((file) => ({
                file,
                clientId: crypto.randomUUID(),
            }));
            // Batches can overlap (a second drop or pick while one is still
            // uploading), so each adds its own pills and clears only those.
            const batchIds = new Set(
                uploadInputs.map(({ clientId }) => clientId),
            );
            setUploadingFiles((current) => [
                ...current,
                ...uploadInputs.map(({ clientId, file }) => ({
                    clientId,
                    filename: file.name,
                })),
            ]);
            const addCompletedDocument = (document: Document) => {
                if (!uploadGenerationActiveRef.current) return;
                addAttachedDocuments([document]);
                setDroppedDocuments((prev) => {
                    const existing = new Set(
                        prev.map((document) => document.id),
                    );
                    return [
                        ...prev,
                        ...(existing.has(document.id) ? [] : [document]),
                    ];
                });
            };
            const handleProgress = (progress: UploadProgress<Document>) => {
                if (!uploadGenerationActiveRef.current) return;
                if (
                    progress.status === "completed" ||
                    progress.status === "error"
                ) {
                    setUploadingFiles((current) =>
                        current.filter(
                            (upload) => upload.clientId !== progress.clientId,
                        ),
                    );
                }
                if (progress.status === "completed" && progress.result) {
                    addCompletedDocument(progress.result);
                }
            };
            try {
                const uploadsToProject = dropUploadsToProject && !!projectId;
                const outcomes = uploadsToProject
                    ? await uploadProjectDocuments(projectId, uploadInputs, {
                          onProgress: handleProgress,
                      })
                    : await uploadStandaloneDocuments(
                          uploadInputs,
                          { onProgress: handleProgress },
                          workspace,
                      );
                if (!uploadGenerationActiveRef.current) return;
                const uploaded = outcomes.flatMap((outcome) =>
                    outcome.status === "completed" && outcome.result
                        ? [outcome.result]
                        : [],
                );
                uploaded.forEach(addCompletedDocument);
                notifyDocumentsAdded(uploaded);
                if (uploadsToProject && uploaded.length > 0) {
                    onDocumentsUploaded?.(uploaded);
                }
                if (outcomes.some((outcome) => outcome.status === "error")) {
                    setUploadWarning(failedUploadMessage(outcomes));
                }
            } catch (error) {
                if (!uploadGenerationActiveRef.current) return;
                setUploadWarning(
                    error instanceof UploadBatchError
                        ? failedUploadMessage(error.outcomes)
                        : userFacingApiError(
                              error,
                              `Documents could not be ${ADDED_WORD_LOWER}. Please try again.`,
                          ),
                );
            } finally {
                if (uploadGenerationActiveRef.current) {
                    setUploadingFiles((current) =>
                        current.filter((upload) => !batchIds.has(upload.clientId)),
                    );
                }
            }
        },
        [
            workspace,
            addAttachedDocuments,
            canSend,
            composerOpen,
            dropUploadsToProject,
            onDocumentsUploaded,
            projectId,
        ],
    );

    useImperativeHandle(ref, () => ({
        addDoc: (doc: Document) => {
            setAttachedDocs((prev) => {
                if (prev.some((d) => d.id === doc.id)) return prev;
                return [...prev, doc];
            });
        },
        addFiles: (files: File[]) => {
            void handleDroppedFiles(files);
        },
        addExcerpt: (excerpt: MessageExcerpt) => {
            if (!composerOpen) return;
            setExcerpts((prev) =>
                prev.some(
                    (e) => e.text === excerpt.text && e.note === excerpt.note,
                )
                    ? prev
                    : [...prev, excerpt],
            );
            requestAnimationFrame(() => textareaRef.current?.focus());
        },
        attachPlaybook: (playbook) => {
            setSelectedPlaybook(playbook);
            requestAnimationFrame(() => textareaRef.current?.focus());
        },
        startSkill: (skill, prompt) => {
            setSelectedSkill(skill);
            if (prompt !== undefined) setValue(prompt);
            requestAnimationFrame(() => textareaRef.current?.focus());
        },
        startSkillDocumentSelection: (skill, prompt, options) => {
            setSelectedSkill(skill);
            setDocSelectorInitialTab(options?.initialDocumentTab ?? "files");
            if (prompt !== undefined) {
                setValue(prompt);
                requestAnimationFrame(() => {
                    if (!textareaRef.current) return;
                    textareaRef.current.style.height = "auto";
                    textareaRef.current.style.height = `${textareaRef.current.scrollHeight}px`;
                });
            }
            setDocSelectorOpen(true);
        },
    }));

    useEffect(() => {
        if (!enableGlobalFileDrop || !composerOpen) return;
        const hasFiles = (dataTransfer: DataTransfer | null) =>
            !!dataTransfer && Array.from(dataTransfer.types).includes("Files");

        const handleDragEnter = (event: DragEvent) => {
            if (!hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setIsDraggingFiles(true);
        };
        const handleDragOver = (event: DragEvent) => {
            if (!hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        };
        const handleDragLeave = (event: DragEvent) => {
            if (!hasFiles(event.dataTransfer)) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setIsDraggingFiles(false);
        };
        const handleDrop = (event: DragEvent) => {
            if (!hasFiles(event.dataTransfer)) return;
            event.preventDefault();
            event.stopPropagation();
            dragDepthRef.current = 0;
            setIsDraggingFiles(false);
            const files = Array.from(event.dataTransfer?.files ?? []);
            // Desktop: a folder dragged from Finder adds the documents in
            // it. The entries are read now, while the drop is still live; a
            // folder that cannot be read falls back to what was dropped.
            if (DESKTOP && event.dataTransfer) {
                void collectDroppedDocumentUploadEntries(event.dataTransfer)
                    .then((entries) => entries.map((entry) => entry.file))
                    .catch(() => files)
                    .then((dropped) => {
                        // A folder can hold any number of documents. More
                        // than the most that are added at once adds none,
                        // as it does in the documents table.
                        const { supported } =
                            partitionSupportedDocumentFiles(dropped);
                        if (supported.length > MAX_DOCUMENTS_PER_DIRECTORY_UPLOAD) {
                            setUploadWarning(
                                `You can ${ADD_WORD_LOWER} up to ${MAX_DOCUMENTS_PER_DIRECTORY_UPLOAD} supported documents at a time. Nothing was ${ADDED_WORD_LOWER}.`,
                            );
                            return;
                        }
                        return handleDroppedFiles(dropped);
                    });
                return;
            }
            void handleDroppedFiles(files);
        };

        window.addEventListener("dragenter", handleDragEnter);
        window.addEventListener("dragover", handleDragOver);
        window.addEventListener("dragleave", handleDragLeave);
        window.addEventListener("drop", handleDrop);
        return () => {
            window.removeEventListener("dragenter", handleDragEnter);
            window.removeEventListener("dragover", handleDragOver);
            window.removeEventListener("dragleave", handleDragLeave);
            window.removeEventListener("drop", handleDrop);
        };
    }, [composerOpen, enableGlobalFileDrop, handleDroppedFiles]);

    const updateInput = (el: HTMLTextAreaElement) => {
        setValue(el.value);
        setActiveSlashIndex(0);
        setSlashMenuDismissed(false);
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
    };

    const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
        const el = event.currentTarget;
        if (!composerOpen || event.clipboardData.files.length > 0) return;
        // Preserve spacing when inserting into an existing sentence or code.
        const replacesMessage = !el.value.trim()
            || (el.selectionStart === 0 && el.selectionEnd === el.value.length);
        if (!replacesMessage) return;
        const pasted = event.clipboardData.getData("text/plain");
        const trimmed = pasted.trim();
        if (!pasted || pasted === trimmed) return;
        event.preventDefault();
        el.setRangeText(trimmed, 0, el.value.length, "end");
        updateInput(el);
    };

    const hasAnnotatedExcerpt = excerpts.some((excerpt) => excerpt.note);

    const submitMessage = (
        query: string,
        skill: { id: string; title: string } | null,
    ) => {
        // An annotated excerpt already says what is being asked about it.
        if ((!query && !hasAnnotatedExcerpt) || isLoading) return;
        if (!model) {
            setModelRequiredWarning(true);
            return;
        }
        if (
            apiKeys &&
            !isModelAvailable(model, apiKeys, configuredModelIds)
        ) {
            setApiKeyModalProvider(getModelProvider(model));
            return;
        }
        setValue("");
        if (textareaRef.current) {
            textareaRef.current.style.height = "auto";
        }

        const files = attachedDocs.map((d) => ({
            filename: d.filename,
            document_id: d.id,
            ...(d.current_version_id
                ? { version_id: d.current_version_id }
                : {}),
            ...(d.active_version_number != null
                ? { version_number: d.active_version_number }
                : {}),
        }));
        setAttachedDocs([]);
        setSelectedSkill(null);
        setSelectedPlaybook(null);
        setExcerpts([]);

        onSubmit?.({
            role: "user",
            content: serializeExcerpts(excerpts, query),
            files: files.length > 0 ? files : undefined,
            skill: skill ?? undefined,
            playbook: selectedPlaybook ?? undefined,
            model,
            reasoning: reasoningLevel,
        });
    };

    const selectSlashSkill = (skill: Skill) => {
        if (!skillSlashCommand(skill)) return;
        setSelectedSkill({
            id: skill.id,
            title: skill.metadata.title,
        });
        setValue((current) => withoutSlashCommand(current));
        setSlashMenuDismissed(true);
        if (textareaRef.current) {
            textareaRef.current.style.height = "auto";
            textareaRef.current.focus();
        }
    };

    const handleSubmit = () => {
        const query = value.trim();
        if (!composerOpen || slashCommandsLoading) return;
        const slashSkill = slashQuery
            ? exactSlashSkill(slashSkills ?? [], slashQuery)
            : undefined;
        if (slashSkill) {
            selectSlashSkill(slashSkill);
            return;
        }
        submitMessage(query, selectedSkill);
    };

    const handleActionClick = () => {
        if (isLoading) {
            onCancel();
        } else {
            handleSubmit();
        }
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (slashMenuOpen && matchingSkills.length > 0) {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveSlashIndex(
                    (resolvedSlashIndex + 1) % matchingSkills.length,
                );
                return;
            }
            if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveSlashIndex(
                    (resolvedSlashIndex - 1 + matchingSkills.length) %
                        matchingSkills.length,
                );
                return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                selectSlashSkill(matchingSkills[resolvedSlashIndex]);
                return;
            }
        }
        if (slashMenuOpen && e.key === "Escape") {
            e.preventDefault();
            setSlashMenuDismissed(true);
            return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            handleSubmit();
        }
    };

    return (
        <>
            <div className="relative w-full">
                {slashMenuOpen && (
                    <SkillSlashMenu
                        skills={matchingSkills}
                        activeIndex={resolvedSlashIndex}
                        onSelect={selectSlashSkill}
                    />
                )}
                <div
                    className={cn(
                        "rounded-[21px]",
                        LIQUID_GLASS_TRANSLUCENT_CLASS,
                    )}
                >
                    {/* Attached chips */}
                    {(selectedSkill ||
                        selectedPlaybook ||
                        attachedDocs.length > 0 ||
                        uploadingFiles.length > 0 ||
                        excerpts.length > 0) && (
                        <div className="flex flex-wrap gap-1.5 px-2 pt-2">
                            {selectedSkill && (
                                <div className="inline-flex items-center gap-1 pl-2.5 pr-1 py-0.5 rounded-full text-xs bg-blue-600 text-white border border-white/20 shadow">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setSkillModalInitialId(
                                                selectedSkill.id,
                                            );
                                            setSkillModalOpen(true);
                                        }}
                                        aria-label={`Open skill ${selectedSkill.title}`}
                                        className="inline-flex min-w-0 items-center gap-1 rounded-full transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                                    >
                                        <SkillSkeuoIcon className="h-3.5 w-3.5 shrink-0" />
                                        <span className="max-w-[140px] truncate">
                                            {selectedSkill.title}
                                        </span>
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setSelectedSkill(null)
                                        }
                                        className="rounded-full p-0.5 ml-0.5 text-white/60 hover:text-white hover:bg-white/20 transition-colors"
                                    >
                                        <X className="h-2.5 w-2.5" />
                                    </button>
                                </div>
                            )}
                            {selectedPlaybook && (
                                <PlaybookPillUI
                                    title={selectedPlaybook.title}
                                    icon={<PlaybookSkeuoIcon className="h-3.5 w-3.5" />}
                                    onOpen={() => {
                                        setPlaybookModalInitialId(
                                            selectedPlaybook.id,
                                        );
                                        setPlaybookModalOpen(true);
                                    }}
                                    onRemove={() => setSelectedPlaybook(null)}
                                />
                            )}
                            {attachedDocs.map((doc) => (
                                <DocumentPill
                                    key={doc.id}
                                    filename={doc.filename}
                                    fileType={doc.file_type}
                                    onOpen={
                                        onDocumentClick
                                            ? () => onDocumentClick(doc)
                                            : undefined
                                    }
                                    onRemove={() =>
                                        setAttachedDocs((prev) =>
                                            prev.filter((d) => d.id !== doc.id),
                                        )
                                    }
                                />
                            ))}
                            {/* Still uploading: in the same row as the
                                attached documents, side by side. */}
                            {uploadingFiles.map((upload) => (
                                <DocumentPill
                                    key={upload.clientId}
                                    filename={upload.filename}
                                    status={ADDING_WORD}
                                    loading
                                />
                            ))}
                            {excerpts.map((excerpt, index) => (
                                <ExcerptPillUI
                                    key={`${index}-${excerpt.text}`}
                                    excerpt={excerpt}
                                    onOpen={() => setOpenExcerpt(excerpt)}
                                    onRemove={() =>
                                        setExcerpts((prev) =>
                                            prev.filter((_, i) => i !== index),
                                        )
                                    }
                                />
                            ))}
                        </div>
                    )}

                    {/* Input */}
                    <div className="px-4 pt-4">
                        <textarea
                            ref={textareaRef}
                            rows={1}
                            disabled={!composerOpen}
                            placeholder={placeholderFor({
                                canSend,
                                chatLoading,
                                isLoading,
                            })}
                            value={value}
                            onChange={(event) => updateInput(event.target)}
                            onPaste={handlePaste}
                            onKeyDown={handleKeyDown}
                            role="combobox"
                            aria-autocomplete="list"
                            aria-controls={
                                slashMenuOpen
                                    ? SKILL_SLASH_MENU_ID
                                    : undefined
                            }
                            aria-expanded={slashMenuOpen}
                            aria-activedescendant={
                                slashMenuOpen && matchingSkills.length > 0
                                    ? `${SKILL_SLASH_MENU_ID}-${resolvedSlashIndex}`
                                    : undefined
                            }
                            className="w-full resize-none text-sm overflow-x-hidden overflow-y-auto border-0 text-base p-0 bg-transparent outline-none placeholder:text-gray-400 leading-6 max-h-48"
                        />
                    </div>

                    {/* Controls */}
                    <div
                        ref={controlsRef}
                        className="flex items-center justify-between py-2 pr-2 pl-1.5"
                    >
                        <div className="flex items-center gap-1">
                            {!hideAddDocButton && composerOpen && (
                                <AddDocButton
                                    onLocalFiles={() => localFileInputRef.current?.click()}
                                    onBrowseAll={() => {
                                        setDocSelectorInitialTab("files");
                                        setDocSelectorOpen(true);
                                    }}
                                    onSkills={
                                        hideSkillButton
                                            ? undefined
                                            : () => {
                                                  setSkillModalInitialId(
                                                      undefined,
                                                  );
                                                  setSkillModalOpen(true);
                                              }
                                    }
                                    onPlaybooks={
                                        hideSkillButton
                                            ? undefined
                                            : () => {
                                                  setPlaybookModalInitialId(
                                                      undefined,
                                                  );
                                                  setPlaybookModalOpen(true);
                                              }
                                    }
                                />
                            )}
                        </div>

                        <div className="flex items-center gap-1">
                            {!chatSettingsLoading && (
                                <ModelToggle
                                    value={model}
                                    onChange={handleModelChange}
                                    apiKeys={apiKeys}
                                    apiKeysLoading={
                                        profileLoading && !profile
                                    }
                                    routerSelections={savedRouterSelections}
                                    compact={compactControls}
                                    triggerClassName={cn(
                                        "h-7.5",
                                        compactControls && "w-7.5",
                                    )}
                                    onNoModelsClick={setNoModelsWarning}
                                    reasoningLevel={reasoningLevel}
                                    onReasoningChange={handleReasoningChange}
                                />
                            )}
                            <button
                                type="button"
                                aria-label={
                                    isLoading ? "Stop response" : "Send message"
                                }
                                className={cn(
                                    COMPOSER_SEND_BUTTON_CLASS,
                                    "h-7.5 w-7.5 rounded-full",
                                )}
                                onClick={handleActionClick}
                                disabled={
                                    !isLoading &&
                                    (!composerOpen ||
                                        (!value.trim() &&
                                            !hasAnnotatedExcerpt) ||
                                        slashCommandsLoading)
                                }
                            >
                                {isLoading ? (
                                    <Square
                                        className="h-4 w-4"
                                        fill="currentColor"
                                        strokeWidth={0}
                                    />
                                ) : (
                                    <ArrowRight className="h-4 w-4" />
                                )}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            <input
                ref={localFileInputRef}
                type="file"
                accept={SUPPORTED_DOCUMENT_ACCEPT}
                multiple
                hidden
                aria-label={`${ADD_WORD} Documents`}
                disabled={!composerOpen}
                onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? []);
                    event.currentTarget.value = "";
                    if (files.length) void handleDroppedFiles(files);
                }}
            />
            <ExcerptModalUI
                excerpt={openExcerpt}
                onClose={() => setOpenExcerpt(null)}
            />
            <AddDocumentsModal
                open={docSelectorOpen}
                keepMounted
                onClose={() => setDocSelectorOpen(false)}
                onSelect={handleAddDocsFromSelector}
                initialSelectedDocuments={attachedDocs}
                externalUploadedDocuments={droppedDocuments}
                initialTab={docSelectorInitialTab}
                projectId={dropUploadsToProject ? projectId : undefined}
                uploadStateId={`assistant-chat:${projectId ?? "standalone"}`}
                breadcrumb={
                    selectedSkill
                        ? ["Assistant", selectedSkill.title, "Add Documents"]
                        : ["Assistant", "Add Documents"]
                }
            />
            <AssistantSkillModal
                open={skillModalOpen}
                onClose={() => setSkillModalOpen(false)}
                onSelect={(picked) => {
                    setSelectedSkill({
                        id: picked.id,
                        title: picked.metadata.title,
                    });
                    setSkillModalOpen(false);
                }}
                projectName={projectName}
                projectCmNumber={projectCmNumber}
                initialSkillId={skillModalInitialId}
            />
            <PlaybookPickerModal
                open={playbookModalOpen}
                onClose={() => setPlaybookModalOpen(false)}
                onSelect={(playbook) =>
                    setSelectedPlaybook({
                        id: playbook.id,
                        title: playbook.name || "Untitled playbook",
                    })
                }
                breadcrumbs={
                    projectName
                        ? ["Projects", projectName, "Assistant", "Add playbook"]
                        : ["Assistant", "Add playbook"]
                }
                initialPlaybookId={playbookModalInitialId}
            />
            <ApiKeyMissingPopup
                open={apiKeyModalProvider !== null}
                onClose={() => setApiKeyModalProvider(null)}
            />
            <NoModelsWarningPopup
                reason={noModelsWarning}
                onClose={() => setNoModelsWarning(null)}
            />
            <WarningPopup
                open={modelRequiredWarning}
                onClose={() => setModelRequiredWarning(false)}
                title="Select a model"
                message="Choose a model before sending your message."
            />
            <UploadOverlay
                open={isDraggingFiles}
                warning={uploadWarning}
                onWarningClose={() => setUploadWarning(null)}
            />
        </>
    );
}

const ChatInputForChat = forwardRef<ChatInputHandle, Props>(ChatInputForChatImpl);

/**
 * Chat composer whose draft and asynchronous uploads belong to one chat key.
 * Changing the key remounts the stateful implementation; its layout cleanup
 * invalidates callbacks before the replacement composer can be displayed.
 */
export const ChatInput = forwardRef<ChatInputHandle, Props>(function ChatInput(
    props,
    ref,
) {
    const identity = useWorkspaceIdentity();
    return (
        <ChatInputForChat
            key={`${identity}:${props.chatKey ?? "new-chat"}`}
            {...props}
            ref={ref}
        />
    );
});
