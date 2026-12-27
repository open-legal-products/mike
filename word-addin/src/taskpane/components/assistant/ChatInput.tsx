import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { X } from "lucide-react";
import playbookIcon from "@icons/features/playbook.svg";
import skillIcon from "@icons/features/skill.svg";
import {
  ExcerptModalUI,
  ExcerptPillUI,
  PlaybookPillUI,
  slashCommandQueryFromValue,
  withoutSlashCommand,
  skillSlashCommandFromTitle,
} from "@mike/ui";
import {
  serializeExcerpts,
  type MessageExcerpt,
  NO_MODELS_MESSAGES,
  routerSelections as routerSelectionsFromProfile,
  type RouterSelections,
} from "@mike/client";
import { SkillModal } from "../skills/SkillModal";
import { PlaybookModal, playbookTitle } from "../playbooks/PlaybookModal";
import { ChatInput as ChatInputShell } from "../../../shared/chat/ChatInput";
import {
  getApiKeyStatus,
  failedUploadMessage,
  getUserProfile,
  listSkills,
  uploadStandaloneDocuments,
  UploadBatchError,
  type ApiKeyStatus,
  type UploadOutcome,
  type UploadProgress,
} from "../../api/mikeApi";
import { useSelectedModel } from "../../hooks/useSelectedModel";
import type { Document, Skill } from "../../types";
import {
  partitionSupportedDocumentFiles,
  SUPPORTED_DOCUMENT_ACCEPT,
} from "../../lib/documentUpload";
import { EditApplyModeMenu } from "./EditApplyModeMenu";
import type { WordEditApplyMode } from "../../lib/wordChatSettings";
import { AddDocumentsModal } from "../documents/AddDocumentsModal";
import { FileTypeIcon } from "../documents/DirectoryIcons";
import { DocumentSourceMenu } from "../documents/DocumentSourceMenu";
import { ModelToggle } from "./ModelToggle";
import type {
  PlaybookAttachment,
  SkillAttachment,
  ReasoningLevel,
  WordChatSubmission,
  WordChatSubmitOptions,
} from "../../lib/wordChatTypes";
import {
  isModelAvailable,
  noModelsReason,
  unavailableModelMessage,
} from "../../lib/modelCatalog";
import { reportFault, notifyError } from "../../lib/notify";
import { loadWithRetry } from "../../lib/composerPreflight";
import {
  WORD_SKILL_SLASH_MENU_ID,
  SkillSlashMenu,
} from "./SkillSlashMenu";
import { useAddinWorkspace } from "../../lib/addinWorkspace";

export interface ChatInputHandle {
  setDraft: (prompt: string) => void;
  requestDocuments: () => void;
  /** Quotes a passage of an assistant response above the next message. */
  addExcerpt: (excerpt: MessageExcerpt) => void;
}

interface ChatInputProps {
  sessionKey: number;
  chatModel?: string | null;
  lastSelectedModel?: string | null;
  chatReasoningLevel?: ReasoningLevel | null;
  lastSelectedReasoningLevel: ReasoningLevel;
  onModelSelected: (model: string) => Promise<void>;
  onReasoningSelected: (level: ReasoningLevel) => Promise<void>;
  isResponseLoading: boolean;
  requestError: string | null;
  selectedSkill: SkillAttachment | null;
  onSelectedSkillChange: (skill: SkillAttachment | null) => void;
  onSubmit: (
    submission: WordChatSubmission,
    options?: WordChatSubmitOptions,
  ) => Promise<void>;
  onCancel: () => void;
  onDismissRequestError: () => void;
  onTurnReady: () => void;
  containerRef: React.Ref<HTMLDivElement>;
  editApplyMode: WordEditApplyMode;
  onEditApplyModeChange: (mode: WordEditApplyMode) => void;
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  function ChatInput(
    {
      sessionKey,
      chatModel,
      lastSelectedModel,
      chatReasoningLevel,
      lastSelectedReasoningLevel,
      onModelSelected,
      onReasoningSelected,
      isResponseLoading,
      requestError,
      selectedSkill,
      onSelectedSkillChange,
      onSubmit,
      onCancel,
      onDismissRequestError,
      onTurnReady,
      containerRef,
      editApplyMode,
      onEditApplyModeChange,
    },
    ref,
  ): React.ReactElement {
    const { workspaceId } = useAddinWorkspace();
    const [input, setInput] = useState("");
    const [attachedDocuments, setAttachedDocuments] = useState<Document[]>([]);
    const [excerpts, setExcerpts] = useState<MessageExcerpt[]>([]);
    const [openExcerpt, setOpenExcerpt] = useState<MessageExcerpt | null>(null);
    // An annotated excerpt already says what is being asked about it.
    const hasAnnotatedExcerpt = excerpts.some((excerpt) => excerpt.note);
    const [documentsModalOpen, setDocumentsModalOpen] = useState(false);
    const [skillModalOpen, setSkillModalOpen] = useState(false);
    // A playbook picked to run on the next message, as the web composer
    // keeps it: local to the composer, cleared once the message is accepted.
    const [selectedPlaybook, setSelectedPlaybook] =
      useState<PlaybookAttachment | null>(null);
    const [playbookModalOpen, setPlaybookModalOpen] = useState(false);
    const [playbookModalInitialId, setPlaybookModalInitialId] = useState<
      string | undefined
    >(undefined);
    const [uploadingLocalFiles, setUploadingLocalFiles] = useState(false);
    const [documentUploadError, setDocumentUploadError] = useState<
      string | null
    >(null);
    const [keyStatus, setKeyStatus] = useState<ApiKeyStatus | null>(null);
    const [keyStatusLoading, setKeyStatusLoading] = useState(true);
    // Null until the profile loads: stored router selections cannot be
    // checked against saved Model Selections before then.
    const [routerSelections, setRouterSelections] =
      useState<RouterSelections | null>(null);
    const [preflightAttempt, setPreflightAttempt] = useState(0);
    const [profileLastSelectedModel, setProfileLastSelectedModel] = useState<
      string | null
    >(null);
    const [profileLoaded, setProfileLoaded] = useState(false);
    const [model, setModel, modelSettingsResolved] = useSelectedModel({
      sessionKey,
      chatModel,
      lastSelectedModel: lastSelectedModel ?? profileLastSelectedModel,
      routerSelections: profileLoaded ? routerSelections : null,
      apiKeyStatus: keyStatus,
    });
    const [modelError, setModelError] = useState<string | null>(null);
    const [profileLastSelectedReasoningLevel, setProfileLastSelectedReasoningLevel] =
      useState<ReasoningLevel>(lastSelectedReasoningLevel);
    const [reasoningLevel, setReasoningLevel] = useState<ReasoningLevel>(
      chatReasoningLevel ?? lastSelectedReasoningLevel ?? "high",
    );
    const [slashSkills, setSlashSkills] = useState<Skill[] | null>(
      null,
    );
    const [activeSlashIndex, setActiveSlashIndex] = useState(0);
    const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
    const localFileInputRef = useRef<HTMLInputElement>(null);
    const composerRef = useRef<HTMLDivElement>(null);
    const [compactControls, setCompactControls] = useState(false);
    const mountedRef = useRef(true);
    const uploadGenerationRef = useRef(0);
    const modelSelectionSaveRef = useRef<Promise<void>>(Promise.resolve());
    const reasoningManuallySelectedRef = useRef(false);
    const resolvedReasoningLevel = reasoningManuallySelectedRef.current
      ? reasoningLevel
      : (chatReasoningLevel ??
        lastSelectedReasoningLevel ??
        profileLastSelectedReasoningLevel ??
        "high");
    const chatSettingsLoading =
      chatModel === undefined ||
      chatReasoningLevel === undefined ||
      !modelSettingsResolved;

    const slashQuery = slashCommandQueryFromValue(input);
    const matchingSlashSkills = (slashSkills ?? []).filter((skill) =>
      skillSlashCommandFromTitle(skill.metadata.title)?.startsWith(
        slashQuery ?? "",
      ),
    );
    const slashCommandsLoading = slashQuery !== null && slashSkills === null;
    const slashMenuOpen =
      !slashMenuDismissed &&
      !selectedSkill &&
      slashQuery !== null &&
      matchingSlashSkills.length > 0;
    const resolvedSlashIndex = Math.min(
      activeSlashIndex,
      Math.max(0, matchingSlashSkills.length - 1),
    );

    useImperativeHandle(
      ref,
      () => ({
        setDraft: (prompt: string): void => setInput(prompt),
        requestDocuments: (): void => setDocumentsModalOpen(true),
        addExcerpt: (excerpt: MessageExcerpt): void =>
          setExcerpts((current) =>
            current.some(
              (item) => item.text === excerpt.text && item.note === excerpt.note,
            )
              ? current
              : [...current, excerpt],
          ),
      }),
      [],
    );

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        uploadGenerationRef.current += 1;
      };
    }, []);

    useEffect(() => {
      if (!slashCommandsLoading) return;
      let cancelled = false;
      void listSkills("assistant", workspaceId)
        .then((skills) => {
          if (!cancelled) setSlashSkills(skills);
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          // The user typed "/" and expects a menu. An empty list here is
          // indistinguishable from "you have no skills", so say so.
          setSlashSkills([]);
          notifyError(reason, {
            action: "load your skills",
            dedupeKey: "slash-skills",
            page: "Assistant",
            operation: "word_chat.turn",
            onRetry: () => {
              setSlashSkills(null);
            },
          });
        });
      return () => {
        cancelled = true;
      };
    }, [slashCommandsLoading, workspaceId]);

    useEffect(() => {
      const composer = composerRef.current;
      if (!composer || typeof ResizeObserver === "undefined") return;
      const update = (): void => setCompactControls(composer.offsetWidth < 430);
      update();
      const observer = new ResizeObserver(update);
      observer.observe(composer);
      return () => observer.disconnect();
    }, []);

    useEffect(() => {
      let cancelled = false;
      // Three-state preflight: while it runs the model toggle stays neutral
      // (no premature "No Models"); each request retries once with backoff; after a
      // final failure keyStatus stays null and availability FAILS OPEN (the
      // backend still authoritatively rejects models it cannot serve).
      void Promise.all([
        loadWithRetry(getApiKeyStatus, {
          onFinalFailure: (error) => {
            if (cancelled) return;
            // Availability fails open (the backend still rejects models it
            // cannot serve), but the toggle will look wrong until this
            // succeeds, so the user is told rather than left guessing.
            notifyError(error, {
              action: "load your models",
              dedupeKey: "model-preflight",
              page: "Assistant",
              operation: "word_chat.turn",
              onRetry: () => {
                setKeyStatusLoading(true);
                setPreflightAttempt((count) => count + 1);
              },
            });
          },
        }),
        loadWithRetry(getUserProfile, {
          onFinalFailure: (error) =>
            console.warn(
              "[word-addin] user profile unavailable after retry; router models hidden this session",
              error,
            ),
        }),
      ]).then(([status, profile]) => {
        if (cancelled) return;
        setKeyStatus(status);
        if (profile) {
          setRouterSelections(routerSelectionsFromProfile(profile));
          setProfileLastSelectedModel(profile.lastSelectedChatModel ?? null);
          setProfileLastSelectedReasoningLevel(
            profile.lastSelectedReasoningLevel ?? "high",
          );
          setProfileLoaded(true);
        }
        setKeyStatusLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }, [preflightAttempt]);

    useEffect(() => {
      uploadGenerationRef.current += 1;
      setInput("");
      setAttachedDocuments([]);
      setDocumentsModalOpen(false);
      setSkillModalOpen(false);
      setSelectedPlaybook(null);
      setPlaybookModalOpen(false);
      setUploadingLocalFiles(false);
      setDocumentUploadError(null);
      setModelError(null);
      reasoningManuallySelectedRef.current = false;
      setReasoningLevel(
        chatReasoningLevel ??
          lastSelectedReasoningLevel ??
          profileLastSelectedReasoningLevel ??
          "high",
      );
    }, [sessionKey]);

    useEffect(() => {
      if (reasoningManuallySelectedRef.current) return;
      setReasoningLevel(
        chatReasoningLevel ??
          lastSelectedReasoningLevel ??
          profileLastSelectedReasoningLevel ??
          "high",
      );
    }, [
      chatReasoningLevel,
      lastSelectedReasoningLevel,
      profileLastSelectedReasoningLevel,
    ]);

    const handleLocalFiles = async (
      event: React.ChangeEvent<HTMLInputElement>,
    ): Promise<void> => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length === 0) return;

      const generation = uploadGenerationRef.current;
      const { supported, unsupported } = partitionSupportedDocumentFiles(files);
      if (supported.length === 0) {
        setDocumentUploadError(
          "Only PDF, Word, Excel, and PowerPoint files can be uploaded.",
        );
        return;
      }

      setUploadingLocalFiles(true);
      setDocumentUploadError(
        unsupported.length > 0 ? "Unsupported files were skipped." : null,
      );
      // Documents that finished are kept even when the batch as a whole did
      // not: attach them as they land, and again from whatever accounting the
      // upload returns (or carries on an UploadBatchError).
      const attachDocuments = (documents: Document[]): void => {
        if (documents.length === 0) return;
        if (!mountedRef.current || generation !== uploadGenerationRef.current) {
          return;
        }
        setAttachedDocuments((current) => {
          const existing = new Set(current.map((document) => document.id));
          return [
            ...current,
            ...documents.filter((document) => !existing.has(document.id)),
          ];
        });
      };
      const completedDocuments = (
        outcomes: UploadOutcome<Document>[],
      ): Document[] =>
        outcomes.flatMap((outcome) =>
          outcome.status === "completed" && outcome.result
            ? [outcome.result]
            : [],
        );

      try {
        const outcomes = await uploadStandaloneDocuments(supported, {
          workspace: workspaceId,
          onProgress: (progress: UploadProgress<Document>) => {
            if (progress.status === "completed" && progress.result) {
              attachDocuments([progress.result]);
            }
          },
        });

        if (!mountedRef.current || generation !== uploadGenerationRef.current) {
          return;
        }
        attachDocuments(completedDocuments(outcomes));
        if (outcomes.some((outcome) => outcome.status === "error")) {
          setDocumentUploadError(failedUploadMessage(outcomes));
        }
      } catch (reason) {
        if (!mountedRef.current || generation !== uploadGenerationRef.current) {
          return;
        }
        if (reason instanceof UploadBatchError) {
          const outcomes = reason.outcomes as UploadOutcome<Document>[];
          attachDocuments(completedDocuments(outcomes));
          setDocumentUploadError(
            failedUploadMessage(outcomes, reason.message),
          );
        } else {
          setDocumentUploadError(
            reportFault(reason, {
              fallback: "Documents could not be uploaded. Try again.",
              operation: "documents.upload",
            }).message,
          );
        }
      } finally {
        if (
          mountedRef.current &&
          generation === uploadGenerationRef.current
        ) {
          setUploadingLocalFiles(false);
        }
      }
    };

    const selectSlashSkill = (skill: Skill): void => {
      if (!skillSlashCommandFromTitle(skill.metadata.title)) return;
      onSelectedSkillChange({
        id: skill.id,
        title: skill.metadata.title,
      });
      setInput((current) => withoutSlashCommand(current));
      setSlashMenuDismissed(true);
    };

    const submit = (): void => {
      const content = input.trim();
      if (slashCommandsLoading) return;
      const exactSlashSkill = slashQuery
        ? (slashSkills ?? []).find(
            (skill) =>
              skillSlashCommandFromTitle(skill.metadata.title) ===
              slashQuery,
          )
        : undefined;
      if (exactSlashSkill) {
        selectSlashSkill(exactSlashSkill);
        return;
      }
      if ((!content && !hasAnnotatedExcerpt) || isResponseLoading) return;
      if (!model) {
        setModelError("Select a model before sending your message.");
        return;
      }
      if (!isModelAvailable(model, keyStatus)) {
        setModelError(unavailableModelMessage(model, keyStatus));
        return;
      }
      setModelError(null);
      const files = attachedDocuments.map((document) => ({
        filename: document.filename,
        document_id: document.id,
      }));
      void onSubmit(
        {
          content: serializeExcerpts(excerpts, content),
          files: files.length > 0 ? files : undefined,
          skill: selectedSkill ?? undefined,
          playbook: selectedPlaybook ?? undefined,
          model,
          reasoning: resolvedReasoningLevel,
        },
        {
          onAccepted: () => {
            setInput("");
            setAttachedDocuments([]);
            setExcerpts([]);
            onSelectedSkillChange(null);
            setSelectedPlaybook(null);
          },
          onTurnReady,
        },
      );
    };

    const composerError = requestError ?? documentUploadError ?? modelError;

    return (
      <>
        <div
          ref={containerRef}
          data-testid="chat-composer-overlay"
          className="absolute inset-x-0 bottom-0 z-30 p-3 @sm:py-4"
        >
          <input
            ref={localFileInputRef}
            type="file"
            accept={SUPPORTED_DOCUMENT_ACCEPT}
            multiple
            className="hidden"
            aria-label="Upload desktop files"
            onChange={(event) => void handleLocalFiles(event)}
          />
          {composerError && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-red-100 bg-red-50/95 px-3 py-2 text-xs text-gray-700 shadow-sm backdrop-blur-xl"
            >
              <span>{composerError}</span>
              <button
                type="button"
                onClick={() => {
                  onDismissRequestError();
                  setDocumentUploadError(null);
                  setModelError(null);
                }}
                aria-label="Dismiss error"
                className="shrink-0 rounded p-0.5 text-gray-400 hover:bg-gray-900/5 hover:text-gray-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <div ref={composerRef} className="relative">
            {slashMenuOpen && (
              <SkillSlashMenu
                skills={matchingSlashSkills}
                activeIndex={resolvedSlashIndex}
                onSelect={selectSlashSkill}
              />
            )}
            <ChatInputShell
              value={input}
              onValueChange={(value) => {
                setInput(value);
                setActiveSlashIndex(0);
                setSlashMenuDismissed(false);
              }}
              onSubmit={submit}
              onKeyDown={(event) => {
                if (slashMenuOpen && matchingSlashSkills.length > 0) {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setActiveSlashIndex(
                      (resolvedSlashIndex + 1) %
                        matchingSlashSkills.length,
                    );
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveSlashIndex(
                      (resolvedSlashIndex -
                        1 +
                        matchingSlashSkills.length) %
                        matchingSlashSkills.length,
                    );
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    const skill =
                      matchingSlashSkills[resolvedSlashIndex];
                    if (skill) selectSlashSkill(skill);
                    return;
                  }
                }
                if (slashMenuOpen && event.key === "Escape") {
                  event.preventDefault();
                  setSlashMenuDismissed(true);
                }
              }}
              combobox={{
                controls: slashMenuOpen
                  ? WORD_SKILL_SLASH_MENU_ID
                  : undefined,
                expanded: slashMenuOpen,
                activeDescendant:
                  slashMenuOpen && matchingSlashSkills.length > 0
                    ? `${WORD_SKILL_SLASH_MENU_ID}-${resolvedSlashIndex}`
                    : undefined,
              }}
              isLoading={isResponseLoading}
              onCancel={onCancel}
              disabled={false}
              placeholder="How can I help?"
              canSubmitEmpty={hasAnnotatedExcerpt}
              attachments={
                selectedSkill ||
                selectedPlaybook ||
                attachedDocuments.length > 0 ||
                excerpts.length > 0 ? (
                  <>
                    {selectedSkill && (
                      <div className="inline-flex items-center gap-1 rounded-full border border-white/20 bg-blue-600 py-0.5 pl-2.5 pr-1 text-xs text-white shadow">
                        <img src={skillIcon} alt="" className="h-3.5 w-3.5 shrink-0" />
                        <span className="max-w-[140px] truncate">
                          {selectedSkill.title}
                        </span>
                        <button
                          type="button"
                          onClick={() => onSelectedSkillChange(null)}
                          aria-label={`Remove skill ${selectedSkill.title}`}
                          className="ml-0.5 rounded-full p-0.5 text-white/60 transition-colors hover:bg-white/20 hover:text-white"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    )}
                    {selectedPlaybook && (
                      <PlaybookPillUI
                        title={selectedPlaybook.title}
                        icon={<img src={playbookIcon} alt="" className="h-3.5 w-3.5" />}
                        onOpen={() => {
                          setPlaybookModalInitialId(selectedPlaybook.id);
                          setPlaybookModalOpen(true);
                        }}
                        onRemove={() => setSelectedPlaybook(null)}
                      />
                    )}
                    {attachedDocuments.map((document) => (
                      <div
                        key={document.id}
                        className="inline-flex items-center gap-1 rounded-[10px] border border-white/70 bg-white py-0.5 pl-2 pr-1 text-xs text-gray-800 shadow-sm"
                      >
                        <FileTypeIcon
                          fileType={document.file_type ?? document.filename}
                          className="h-2.5 w-2.5"
                        />
                        <span className="max-w-[140px] truncate">
                          {document.filename}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setAttachedDocuments((current) =>
                              current.filter((item) => item.id !== document.id),
                            )
                          }
                          aria-label={`Remove document ${document.filename}`}
                          className="ml-0.5 rounded-full p-0.5 text-gray-400 transition-colors hover:bg-gray-900/5 hover:text-gray-700"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    ))}
                    {excerpts.map((excerpt, index) => (
                      <ExcerptPillUI
                        key={`${index}-${excerpt.text}`}
                        excerpt={excerpt}
                        onOpen={() => setOpenExcerpt(excerpt)}
                        onRemove={() =>
                          setExcerpts((current) =>
                            current.filter((_, i) => i !== index),
                          )
                        }
                      />
                    ))}
                  </>
                ) : undefined
              }
              leftSlot={
                <div className="flex min-w-0 items-center gap-1">
                  <DocumentSourceMenu
                    disabled={isResponseLoading}
                    uploading={uploadingLocalFiles}
                    attachedCount={attachedDocuments.length}
                    onLocalFiles={() => localFileInputRef.current?.click()}
                    onWebFiles={() => setDocumentsModalOpen(true)}
                    onSkills={() => setSkillModalOpen(true)}
                    onPlaybooks={() => {
                      setPlaybookModalInitialId(undefined);
                      setPlaybookModalOpen(true);
                    }}
                  />
                  <EditApplyModeMenu
                    mode={editApplyMode}
                    onModeChange={onEditApplyModeChange}
                  />
                </div>
              }
              rightSlot={
                chatSettingsLoading ? undefined : (
                  <ModelToggle
                    value={model}
                    onChange={(next) => {
                      setModelError(null);
                      setModel(next);
                      modelSelectionSaveRef.current =
                        modelSelectionSaveRef.current
                          // Remembering the last model is a convenience the
                          // user never asked for; the choice already applies
                          // to this chat, so a failed save stays quiet.
                          .catch(() => undefined)
                          .then(() => onModelSelected(next));
                    }}
                    keyStatus={keyStatus}
                    keyStatusLoading={keyStatusLoading}
                    routerSelections={routerSelections}
                    compact={compactControls}
                    reasoningLevel={resolvedReasoningLevel}
                    onReasoningChange={(next) => {
                      reasoningManuallySelectedRef.current = true;
                      setReasoningLevel(next);
                      modelSelectionSaveRef.current =
                        modelSelectionSaveRef.current
                          // Same as the model above: a preference, not the
                          // action the user is waiting on.
                          .catch(() => undefined)
                          .then(() => onReasoningSelected(next));
                    }}
                    onNoModelsClick={() => {
                      setModelError(
                        NO_MODELS_MESSAGES[
                          noModelsReason(keyStatus, routerSelections ?? {})
                        ],
                      );
                    }}
                  />
                )
              }
            />
          </div>
        </div>
        <ExcerptModalUI
          excerpt={openExcerpt}
          onClose={() => setOpenExcerpt(null)}
        />
        <AddDocumentsModal
          open={documentsModalOpen}
          onClose={() => setDocumentsModalOpen(false)}
          initialSelectedDocuments={attachedDocuments}
          onSelect={setAttachedDocuments}
        />
        <SkillModal
          open={skillModalOpen}
          onClose={() => setSkillModalOpen(false)}
          initialSkillId={selectedSkill?.id}
          onSelect={(skill) =>
            onSelectedSkillChange({
              id: skill.id,
              title: skill.metadata.title,
            })
          }
        />
        <PlaybookModal
          open={playbookModalOpen}
          onClose={() => setPlaybookModalOpen(false)}
          initialPlaybookId={playbookModalInitialId}
          onSelect={(playbook) =>
            setSelectedPlaybook({
              id: playbook.id,
              title: playbookTitle(playbook),
            })
          }
        />
      </>
    );
  },
);
