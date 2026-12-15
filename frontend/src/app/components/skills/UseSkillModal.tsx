"use client";

import { useDocumentWorkspace } from "@/app/contexts/WorkspaceContext";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Document, Skill } from "../shared/types";
import { createTabularReview, listSkills } from "@/app/lib/mikeApi";
import { useRouter } from "next/navigation";
import { useDirectoryData } from "../shared/useDirectoryData";
import { FileDirectory } from "../shared/FileDirectory";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import { useWorkspaceOrgId } from "@/app/contexts/WorkspaceContext";
import { Modal } from "../modals/Modal";
import { FieldLabel } from "../ui/form-field";
import { ModalSegmentedToggle } from "../modals/ModalSegmentedToggle";
import { ModalSelect } from "../modals/ModalSelect";
import { ModalTextarea } from "../modals/ModalTextarea";
import { SkillPickerContent } from "./SkillPickerContent";
import { skillDetailPath } from "./skillRoutes";
import { ModelToggle } from "../assistant/ModelToggle";
import {
    isRouterModelSelected,
    type NoModelsReason,
} from "@mike/client";
import { NoModelsWarningPopup } from "../popups/NoModelsWarningPopup";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useWorkspacePreferences } from "@/app/hooks/useWorkspacePreferences";
import { useModelApiKeys } from "@/app/hooks/useModelApiKeys";
import { useModelRouterSelections } from "@/app/hooks/useModelRouterSelections";
import { isModelAvailable } from "@/app/lib/modelAvailability";
import { useConfiguredModels } from "@/app/hooks/useConfiguredModels";
import { roleFrom } from "@/app/lib/permissions";

interface Props {
    skill: Skill | null;
    onClose: () => void;
    skipSelect?: boolean;
}

function SelectedSkillSummary({ skill }: { skill: Skill }) {
    return (
        <div className="mb-3 flex shrink-0 items-center justify-between gap-3">
            <span className="shrink-0 text-xs font-medium text-gray-700">
                Selected skill
            </span>
            <span className="min-w-0 flex-1 truncate text-right text-xs text-gray-500">
                {skill.metadata.title}
            </span>
        </div>
    );
}

// ---------------------------------------------------------------------------
// UseSkillModal
// ---------------------------------------------------------------------------
function UseSkillModalForWorkspace({ skill, onClose, skipSelect = false }: Props) {
    const workspace = useDocumentWorkspace();
    const active = useRef(true);
    useLayoutEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    const [screen, setScreen] = useState<"select" | "details" | "documents">("select");
    const [selected, setSelected] = useState<Skill | null>(skill);
    const [listSearch, setListSearch] = useState("");
    // Self-fetched rather than received from the parent's (now paginated,
    // partial) skill list — mirrors SkillPickerModal.tsx's existing
    // independent fetch pattern. Merges both types since this modal's
    // "switch skill" screen supports any skill, unlike
    // SkillPickerModal which is always scoped to one type.
    const [pickerSkills, setPickerSkills] = useState<Skill[]>([]);
    const [pickerLoadedSkillId, setPickerLoadedSkillId] = useState<
        string | null
    >(null);
    const pickerLoading =
        skill !== null && pickerLoadedSkillId !== skill.id;

    useEffect(() => {
        if (!skill) return;
        let cancelled = false;
        listSkills(undefined, workspace ?? "personal")
            .then((skills) => {
                if (cancelled) return;
                setPickerSkills(skills);
                const fullSelected = skills.find((candidate) => candidate.id === skill.id);
                if (fullSelected) setSelected(fullSelected);
            })
            .catch(() => {
                if (!cancelled) setPickerSkills([]);
            })
            .finally(() => {
                if (!cancelled) setPickerLoadedSkillId(skill.id);
            });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [skill?.id, workspace]);

    // Configure screen state
    const [inProject, setInProject] = useState(false);
    const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
    const [selectedDocuments, setSelectedDocuments] = useState<Document[]>([]);
    const [assistantPrompt, setAssistantPrompt] = useState("");
    const [saving, setSaving] = useState(false);
    const [selectedModel, setSelectedModel] = useState("");
    const [noModelsWarning, setNoModelsWarning] =
        useState<NoModelsReason | null>(null);
    const { profile, loading: profileLoading } = useUserProfile();
    // The model the workspace preselects: the caller's in Personal, the
    // organization's in its workspace.
    const { tabularModel: workspaceTabularModel } = useWorkspacePreferences();
    const apiKeys = useModelApiKeys();
    const modelRouterSelections = useModelRouterSelections();
    const configuredModels = useConfiguredModels();
    const configuredModelIds = useMemo(
        () => configuredModels.map((model) => model.id),
        [configuredModels],
    );

    const router = useRouter();
    const { saveChat, setNewChatMessages } = useChatHistoryContext();
    const workspaceOrgId = useWorkspaceOrgId();
    const {
        loading: dirLoading,
        projects,
        loadProjectLevel,
        loadedProjectLevels,
        loadingProjectLevels,
        projectDocumentsHasMoreByLevel,
        loadMoreProjectDocuments,
    } = useDirectoryData(
        screen === "details" || screen === "documents",
        "projects",
    );

    useEffect(() => {
        if (skill) {
            setSelected(
                pickerSkills.find(
                    (candidate) => candidate.id === skill.id,
                ) ?? skill,
            );
            setScreen(skipSelect ? "details" : "select");
            setListSearch("");
        } else {
            setSelected(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [skill?.id, workspace]);

    useEffect(() => {
        const activeSkill = selected ?? skill;
        if (
            screen !== "details" ||
            activeSkill?.metadata.type !== "tabular" ||
            !workspaceTabularModel
        ) {
            return;
        }
        const defaultModel = workspaceTabularModel;
        // Unknown lists (an organization's, still loading) preselect nothing.
        const routerSelectionValid =
            !!modelRouterSelections &&
            isRouterModelSelected(defaultModel, modelRouterSelections);
        if (
            routerSelectionValid &&
            (!apiKeys ||
                isModelAvailable(defaultModel, apiKeys, configuredModelIds))
        ) {
            setSelectedModel((current) => current || defaultModel);
        }
    }, [
        apiKeys,
        configuredModelIds,
        modelRouterSelections,
        screen,
        selected,
        skill,
        workspaceTabularModel,
    ]);

    // Reset configure state on back
    useEffect(() => {
        if (screen === "select") {
            resetConfigureState();
        }
    }, [screen]);

    function resetConfigureState() {
        setInProject(false);
        setSelectedProjectId(null);
        setSelectedDocuments([]);
        setAssistantPrompt("");
        setSelectedModel("");
        setNoModelsWarning(null);
    }

    function handleClose() {
        setSelected(null);
        setScreen("select");
        resetConfigureState();
        onClose();
    }

    if (!skill) return null;
    const chosenSkill = selected ?? skill;

    // ---------------------------------------------------------------------------
    // Handlers
    // ---------------------------------------------------------------------------
    async function handleStartChat() {
        setSaving(true);
        try {
            const projectId = inProject ? selectedProjectId! : undefined;
            // A project chat inherits the caller's role on the project, so
            // the optimistic sidebar row must carry that role rather than
            // assume the creator owns it. The picker rows already carry the
            // server-computed role; absent one the context falls back to
            // editor, which is the minimum this action required anyway.
            const projectRow = projectId
                ? projects.find((candidate) => candidate.id === projectId)
                : undefined;
            const chatId = await saveChat(
                projectId,
                projectRow ? roleFrom(projectRow) : null,
            );
            if (!chatId || !active.current) return;
            const files = selectedDocuments.map((document) => ({
                filename: document.filename,
                document_id: document.id,
                ...(document.current_version_id
                    ? { version_id: document.current_version_id }
                    : {}),
                ...(document.active_version_number != null
                    ? { version_number: document.active_version_number }
                    : {}),
            }));
            const content = assistantPrompt.trim()
                ? `implement skill\n${assistantPrompt.trim()}`
                : "implement skill";
            setNewChatMessages([
                {
                    role: "user",
                    content,
                    files: files.length > 0 ? files : undefined,
                    skill: { id: chosenSkill.id, title: chosenSkill.metadata.title },
                },
            ]);
            handleClose();
            router.push(projectId ? `/projects/${projectId}/assistant/chat/${chatId}` : `/assistant/chat/${chatId}`);
        } finally {
            setSaving(false);
        }
    }

    async function handleCreateReview() {
        if (!selectedModel) return;
        const docIds = selectedDocuments.map((document) => document.id);
        const projectId = inProject ? selectedProjectId! : undefined;

        setSaving(true);
        try {
            const review = await createTabularReview({
                title: chosenSkill.metadata.title,
                document_ids: docIds,
                columns_config: chosenSkill.columns_config || [],
                skill_id: chosenSkill.is_system ? undefined : chosenSkill.id,
                project_id: projectId,
                // On its own, the review belongs to the workspace it is
                // started in; in a project, the project decides.
                org_id: projectId ? undefined : workspaceOrgId,
                model: selectedModel,
            });
            if (!active.current) return;
            handleClose();
            router.push(
                projectId ? `/projects/${projectId}/tabular-reviews/${review.id}` : `/tabular-reviews/${review.id}`,
            );
        } finally {
            setSaving(false);
        }
    }

    const selectedProject = projects.find((p) => p.id === selectedProjectId);
    const projectDocs = selectedProject?.documents ?? [];
    const projectOptions = projects.map((project) => ({
        value: project.id,
        label: project.name + (project.cm_number ? ` (#${project.cm_number})` : ""),
    }));
    const location = inProject ? "project" : "workspace";
    const locationOptions =
        chosenSkill.metadata.type === "assistant"
            ? [
                  { value: "workspace" as const, label: "Assistant" },
                  { value: "project" as const, label: "Project assistant" },
              ]
            : [
                  { value: "workspace" as const, label: "Tabular reviews" },
                  {
                      value: "project" as const,
                      label: "Project tabular reviews",
                  },
              ];

    const breadcrumbs =
        screen === "select"
            ? ["Skills", "Select skill"]
            : [
                  <button
                      key="skills"
                      type="button"
                      onClick={() => setScreen("select")}
                      className="transition-colors hover:text-gray-700"
                  >
                      Skills
                  </button>,
                  chosenSkill.metadata.title,
                  chosenSkill.metadata.type === "assistant" ? "New Chat" : "New Review",
                  screen === "details" ? "Details" : "Attach Documents",
              ];

    const selectPageAction = () => {
        router.push(skillDetailPath(chosenSkill));
        handleClose();
    };

    // ---------------------------------------------------------------------------
    // Render
    // ---------------------------------------------------------------------------
    return (
        <Modal
            open={!!skill}
            onClose={handleClose}
            size={screen === "select" ? "xl" : "lg"}
            breadcrumbs={breadcrumbs}
            secondaryAction={
                screen === "select"
                    ? {
                          label:
                              (chosenSkill.allow_edit ?? chosenSkill.is_owner !== false)
                                  ? "Edit"
                                  : "View",
                          onClick: selectPageAction,
                      }
                    : screen === "details"
                      ? {
                            label: "Back",
                            onClick: () => setScreen("select"),
                            disabled: saving,
                        }
                      : {
                            label: "Back",
                            onClick: () => setScreen("details"),
                            disabled: saving,
                        }
            }
            primaryAction={
                screen === "select"
                    ? {
                          label: "Use",
                          onClick: () => setScreen("details"),
                      }
                    : screen === "details"
                      ? {
                            label: "Next",
                            onClick: () => setScreen("documents"),
                            disabled:
                                saving ||
                                (chosenSkill.metadata.type === "tabular" &&
                                    !selectedModel) ||
                                (inProject &&
                                    (!selectedProjectId ||
                                        !loadedProjectLevels.has(`${selectedProjectId}:root`) ||
                                        loadingProjectLevels.has(`${selectedProjectId}:root`))),
                        }
                      : chosenSkill.metadata.type === "assistant"
                        ? {
                              label: saving ? "Starting…" : "Start Chat",
                              onClick: handleStartChat,
                              disabled: saving || (inProject && !selectedProjectId),
                          }
                        : {
                              label: saving ? "Creating…" : "Create Review",
                              onClick: handleCreateReview,
                              disabled:
                                  saving ||
                                  !selectedModel ||
                                  selectedDocuments.length === 0 ||
                                  (inProject && !selectedProjectId),
                          }
            }
            cancelAction={false}
        >
            {/* ── SELECT SCREEN ── */}
            {screen === "select" && (
                <SkillPickerContent
                    skills={pickerSkills}
                    selected={chosenSkill}
                    onSelect={(next) => {
                        if (next) setSelected(next);
                    }}
                    search={listSearch}
                    onSearchChange={setListSearch}
                    skillType="all"
                    loading={pickerLoading}
                    previewLoading={pickerLoading}
                    previewMode="auto"
                    showTypeIcon
                    allowClearPreview={false}
                />
            )}

            {/* ── DETAILS SCREEN ── */}
            {screen === "details" && (
                <div className="flex min-h-0 flex-1 flex-col">
                    <SelectedSkillSummary skill={chosenSkill} />

                    <div className="space-y-6">
                        <div>
                            <FieldLabel as="p">Use in</FieldLabel>
                            <ModalSegmentedToggle
                                value={location}
                                onChange={(value) => {
                                    setInProject(value === "project");
                                    setSelectedProjectId(null);
                                    setSelectedDocuments([]);
                                }}
                                options={locationOptions}
                            />
                        </div>

                        {inProject && (
                            <div>
                                <FieldLabel htmlFor="skill-project">Project</FieldLabel>
                                <ModalSelect
                                    id="skill-project"
                                    value={selectedProjectId ?? ""}
                                    options={projectOptions}
                                    onChange={(value) => {
                                        setSelectedProjectId(value || null);
                                        setSelectedDocuments([]);
                                        if (value) {
                                            void loadProjectLevel(value, null);
                                        }
                                    }}
                                    placeholder={
                                        dirLoading
                                            ? "Loading projects..."
                                            : projects.length
                                              ? "Select project..."
                                              : "No projects found"
                                    }
                                    disabled={dirLoading || projects.length === 0}
                                />
                            </div>
                        )}

                        {chosenSkill.metadata.type === "assistant" && (
                            <div>
                                <FieldLabel htmlFor="skill-additional-message">
                                    Additional message
                                </FieldLabel>
                                <ModalTextarea
                                    id="skill-additional-message"
                                    value={assistantPrompt}
                                    onChange={(e) => setAssistantPrompt(e.target.value)}
                                    placeholder="Add any additional instructions..."
                                    rows={4}
                                />
                            </div>
                        )}

                        {chosenSkill.metadata.type === "tabular" && (
                            <div>
                                <FieldLabel as="p">Model</FieldLabel>
                                <ModelToggle
                                    value={selectedModel}
                                    onChange={setSelectedModel}
                                    apiKeys={apiKeys}
                                    apiKeysLoading={profileLoading && !profile}
                                    routerSelections={modelRouterSelections}
                                    onNoModelsClick={setNoModelsWarning}
                                />
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* ── DOCUMENTS SCREEN ── */}
            {screen === "documents" && (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <div className="flex min-h-0 flex-1 flex-col">
                        <FileDirectory
                            documents={inProject ? projectDocs : undefined}
                            folders={inProject ? selectedProject?.folders : undefined}
                            selectedDocuments={selectedDocuments}
                            onChange={setSelectedDocuments}
                            showTabs={!inProject}
                            onExpandFolder={
                                inProject && selectedProjectId
                                    ? (folderId) => loadProjectLevel(selectedProjectId, folderId)
                                    : undefined
                            }
                            documentsHasMoreByFolder={
                                inProject && selectedProjectId
                                    ? Object.fromEntries(
                                          Object.entries(projectDocumentsHasMoreByLevel).flatMap(([key, value]) => {
                                              const prefix = `${selectedProjectId}:`;
                                              return key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : [];
                                          }),
                                      )
                                    : undefined
                            }
                            loadingFolderIds={
                                inProject && selectedProjectId
                                    ? new Set(
                                          [...loadingProjectLevels]
                                              .filter(
                                                  (key) =>
                                                      key.startsWith(`${selectedProjectId}:`) &&
                                                      !key.startsWith("more:"),
                                              )
                                              .map((key) => key.slice(selectedProjectId.length + 1)),
                                      )
                                    : undefined
                            }
                            loadedFolderIds={
                                inProject && selectedProjectId
                                    ? new Set(
                                          [...loadedProjectLevels]
                                              .filter((key) => key.startsWith(`${selectedProjectId}:`))
                                              .map((key) => key.slice(selectedProjectId.length + 1)),
                                      )
                                    : undefined
                            }
                            loadingMoreFolderIds={
                                inProject && selectedProjectId
                                    ? new Set(
                                          [...loadingProjectLevels]
                                              .filter((key) => key.startsWith(`more:${selectedProjectId}:`))
                                              .map((key) => key.slice(`more:${selectedProjectId}:`.length)),
                                      )
                                    : undefined
                            }
                            onLoadMoreFolderDocuments={
                                inProject && selectedProjectId
                                    ? (folderId) => loadMoreProjectDocuments(selectedProjectId, folderId)
                                    : undefined
                            }
                            rootDocumentsHasMore={
                                inProject && selectedProjectId
                                    ? !!projectDocumentsHasMoreByLevel[`${selectedProjectId}:root`]
                                    : false
                            }
                            loadingMoreRootDocuments={
                                !!(
                                    inProject &&
                                    selectedProjectId &&
                                    loadingProjectLevels.has(`more:${selectedProjectId}:root`)
                                )
                            }
                            onLoadMoreRootDocuments={
                                inProject && selectedProjectId
                                    ? () => loadMoreProjectDocuments(selectedProjectId, null)
                                    : undefined
                            }
                        />
                    </div>
                </div>
            )}
            <NoModelsWarningPopup
                reason={noModelsWarning}
                onClose={() => setNoModelsWarning(null)}
            />
        </Modal>
    );
}

export function UseSkillModal(props: Props) {
    const identity = useWorkspaceIdentity();
    const workspace = useDocumentWorkspace() ?? "personal";
    const skill = props.skill;
    const inWorkspace = skill?.is_system || (skill?.org_id ?? "personal") === workspace;
    return <UseSkillModalForWorkspace key={identity} {...props} skill={inWorkspace ? skill : null} />;
}
