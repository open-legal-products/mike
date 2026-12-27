import React, { useCallback, useEffect, useState } from "react";
import { useAuth } from "./auth/useAuth";
import { LoginPage } from "./auth/LoginPage";
import { ApiKeyBanner } from "./components/shell/ApiKeyBanner";
import { ChatPanel } from "./components/assistant/ChatPanel";
import { DocumentActions } from "./components/quick-actions/DocumentActions";
import { ChatHistoryPage } from "./components/history/ChatHistoryPage";
import { SkillPicker } from "./components/skills/SkillPicker";
import { Spinner } from "../shared/ui/spinner";
import type { Message, Skill } from "./types";
import {
  FloatingHeader,
  type AddinSection,
} from "./components/shell/FloatingHeader";
import { SkillDetailsModal } from "./components/skills/SkillDetailsModal";
import { NewSkillModal } from "./components/skills/NewSkillModal";
import { SettingsPage } from "./components/settings/SettingsPage";
import {
  useWordChatStoragePreference,
  useWordEditApplyMode,
} from "./lib/wordChatSettings";
import { useWordDocumentIdentity } from "./lib/wordDocumentIdentity";
import { clearLocalWordChats } from "./lib/localWordChats";
import type {
  ReasoningLevel,
  WordChatOpenHandler,
} from "./lib/wordChatTypes";
import { setReportingUser } from "./lib/errorReporting";
import {
  AddinWorkspaceProvider,
  useAddinWorkspace,
} from "./lib/addinWorkspace";
import type {
  WordChatStorageMode,
  WordEditApplyMode,
} from "./lib/wordChatSettings";

const OPENING_LABEL = "Opening document chats…";

export default function App(): React.ReactElement {
  const { user, loading, error, logout } = useAuth();
  const pendingOwnerId = user?.id ?? null;
  // Error reports carry the user id (never the email); cleared on sign-out.
  useEffect(() => {
    setReportingUser(pendingOwnerId ? { id: pendingOwnerId } : null);
  }, [pendingOwnerId]);
  const wordChatStorage = useWordChatStoragePreference(pendingOwnerId);
  const editApply = useWordEditApplyMode();
  const wordDocument = useWordDocumentIdentity();
  const [selectedSection, setSelectedSection] = useState<AddinSection>("chat");

  // Show a minimal spinner while the token is being read from storage
  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner label="Loading…" />
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  if (wordChatStorage.loading || wordDocument.loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner label={OPENING_LABEL} />
      </div>
    );
  }

  if (!wordDocument.documentId) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-sm text-red-600">
        {wordDocument.error ?? "Could not identify this Word document."}
      </div>
    );
  }

  return (
    <AddinWorkspaceProvider userId={user.id}>
      <WorkspaceGate
        section={selectedSection}
        onSectionChange={setSelectedSection}
        authError={error}
        onSignOut={() => void logout()}
        wordDocumentId={wordDocument.documentId}
        wordChatOwnerId={user.id}
        wordChatStorage={wordChatStorage.mode}
        onStorageModeChange={wordChatStorage.setMode}
        editApplyMode={editApply.mode}
        onEditApplyModeChange={editApply.setMode}
      />
    </AddinWorkspaceProvider>
  );
}

interface TaskPaneProps {
  section: AddinSection;
  onSectionChange: (section: AddinSection) => void;
  authError: string | null;
  onSignOut: () => void;
  wordDocumentId: string;
  wordChatOwnerId: string;
  wordChatStorage: WordChatStorageMode;
  onStorageModeChange: (mode: WordChatStorageMode) => Promise<void>;
  editApplyMode: WordEditApplyMode;
  onEditApplyModeChange: (mode: WordEditApplyMode) => void;
}

/**
 * Waits for the remembered workspace, then shows the pane for it. The pane
 * is keyed by the workspace: what it holds (the open chat, a chosen
 * skill, the lists it loaded) belongs to one workspace and is dropped,
 * never carried across, when the person switches.
 */
function WorkspaceGate(props: TaskPaneProps): React.ReactElement {
  const { workspaceId, ready } = useAddinWorkspace();
  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner label={OPENING_LABEL} />
      </div>
    );
  }
  return <TaskPane key={workspaceId} {...props} />;
}

function TaskPane({
  section: selectedSection,
  onSectionChange: setSelectedSection,
  authError: error,
  onSignOut,
  wordDocumentId,
  wordChatOwnerId,
  wordChatStorage,
  onStorageModeChange,
  editApplyMode,
  onEditApplyModeChange,
}: TaskPaneProps): React.ReactElement {
  const [chatSessionKey, setChatSessionKey] = useState(0);
  const [chatId, setChatId] = useState<string | null>(null);
  const [chatModel, setChatModel] = useState<string | null>(null);
  const [lastSelectedChatModel, setLastSelectedChatModel] = useState<
    string | null
  >(null);
  const [chatReasoningLevel, setChatReasoningLevel] =
    useState<ReasoningLevel | null>(null);
  const [lastSelectedReasoningLevel, setLastSelectedReasoningLevel] =
    useState<ReasoningLevel>("high");
  const [chatInSession, setChatInSession] = useState(false);
  const [initialMessages, setInitialMessages] = useState<Message[]>([]);
  // The turn the opened chat still has running on the server, if any. The
  // panel attaches to it once its session has mounted; it is per-session, so
  // it travels with `chatSessionKey`.
  const [resumeTurnId, setResumeTurnId] = useState<string | null>(null);
  const [skillPageSelection, setSkillPageSelection] =
    useState<Skill | null>(null);
  const [skillDetailsOpen, setSkillDetailsOpen] = useState(false);
  const [skillDeleteConfirmOpen, setSkillDeleteConfirmOpen] =
    useState(false);
  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [skillListRevision, setSkillListRevision] = useState(0);
  const [newQuickActionOpen, setNewQuickActionOpen] = useState(false);
  const [chatSkill, setChatSkill] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const handleChatIdChange = useCallback((nextChatId: string) => {
    setChatId(nextChatId);
    setChatInSession(true);
  }, []);
  const markChatStarted = useCallback(() => setChatInSession(true), []);

  const renderSection = (): React.ReactElement => {
    switch (selectedSection) {
      case "chat":
        return <></>;
      case "actions":
        return (
          <DocumentActions
            createOpen={newQuickActionOpen}
            onCreateClose={() => setNewQuickActionOpen(false)}
          />
        );
      case "skills":
        return (
          <SkillPicker
            key={skillListRevision}
            selectedSkill={skillPageSelection}
            onSelectedSkillChange={setSkillPageSelection}
          />
        );
      case "history":
        return (
          <ChatHistoryPage
            onSelect={openSelectedChat}
            documentId={wordDocumentId}
            storageMode={wordChatStorage}
            ownerId={wordChatOwnerId}
          />
        );
      case "settings":
        return (
          <SettingsPage
            storageMode={wordChatStorage}
            onStorageModeChange={async (mode) => {
              await onStorageModeChange(mode);
              setChatId(null);
              setChatModel(null);
              setChatReasoningLevel(null);
              setChatInSession(false);
              setInitialMessages([]);
              setResumeTurnId(null);
              setChatSessionKey((current) => current + 1);
            }}
            onClearLocalChats={() => clearLocalWordChats(wordChatOwnerId)}
          />
        );
    }
  };

  const openSelectedChat: WordChatOpenHandler = (
    selectedChatId,
    messages,
    model,
    reasoningLevel,
    activeTurnId,
  ): void => {
    setSelectedSection("chat");
    setSkillPageSelection(null);
    setSkillDetailsOpen(false);
    setSkillDeleteConfirmOpen(false);
    setChatSkill(null);
    setChatId(selectedChatId);
    setChatModel(model);
    setChatReasoningLevel(reasoningLevel);
    setChatInSession(true);
    setInitialMessages(messages);
    setResumeTurnId(activeTurnId ?? null);
    setChatSessionKey((current) => current + 1);
  };

  const changeSection = (section: AddinSection): void => {
    setSelectedSection(section);
    if (section !== "actions") setNewQuickActionOpen(false);
    if (section !== "skills") {
      setSkillPageSelection(null);
      setSkillDetailsOpen(false);
      setSkillDeleteConfirmOpen(false);
    }
  };

  const startNewChat = (): void => {
    setSelectedSection("chat");
    setSkillPageSelection(null);
    setSkillDetailsOpen(false);
    setSkillDeleteConfirmOpen(false);
    setChatSkill(null);
    setChatId(null);
    setChatModel(null);
    setChatReasoningLevel(null);
    setChatInSession(false);
    setInitialMessages([]);
    setResumeTurnId(null);
    setChatSessionKey((current) => current + 1);
  };

  const useSelectedSkill = (): void => {
    if (!skillPageSelection) return;
    setChatSkill({
      id: skillPageSelection.id,
      title: skillPageSelection.metadata.title,
    });
    setSkillDetailsOpen(false);
    setSkillDeleteConfirmOpen(false);
    setSkillPageSelection(null);
    setSelectedSection("chat");
  };

  return (
    <div className="relative h-full overflow-hidden bg-background">
      <FloatingHeader
        section={selectedSection}
        onSectionChange={changeSection}
        onNewChat={startNewChat}
        hasActiveChat={chatInSession}
        currentChatId={chatId}
        onSelectHistoryChat={openSelectedChat}
        skillDetailOpen={
          selectedSection === "skills" && !!skillPageSelection
        }
        onSkillBack={() => {
          setSkillDetailsOpen(false);
          setSkillDeleteConfirmOpen(false);
          setSkillPageSelection(null);
        }}
        onOpenSkillDetails={() => setSkillDetailsOpen(true)}
        onDeleteSkill={() => setSkillDeleteConfirmOpen(true)}
        canDeleteSkill={
          !!skillPageSelection &&
          !skillPageSelection.is_system &&
          skillPageSelection.allow_edit !== false
        }
        onUseSkill={useSelectedSkill}
        onNewSkill={() => setNewSkillOpen(true)}
        onNewQuickAction={() => setNewQuickActionOpen(true)}
        onSignOut={onSignOut}
        wordDocumentId={wordDocumentId}
        wordChatStorage={wordChatStorage}
        wordChatOwnerId={wordChatOwnerId}
      />

      <div className="absolute inset-x-3 top-14 z-30">
        {error && (
          <div
            className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600 shadow-sm"
            role="alert"
          >
            {error}
          </div>
        )}
        <ApiKeyBanner />
      </div>

      <div className="flex h-full flex-col overflow-hidden">
        <div
          className={
            selectedSection === "chat"
              ? "flex min-h-0 flex-1 flex-col"
              : "hidden"
          }
          aria-hidden={selectedSection === "chat" ? undefined : true}
        >
          <ChatPanel
            sessionKey={chatSessionKey}
            chatId={chatId}
            chatModel={chatModel}
            lastSelectedModel={lastSelectedChatModel}
            chatReasoningLevel={chatReasoningLevel}
            lastSelectedReasoningLevel={lastSelectedReasoningLevel}
            initialMessages={initialMessages}
            resumeTurnId={resumeTurnId}
            selectedSkill={chatSkill}
            onSelectedSkillChange={setChatSkill}
            onChatIdChange={handleChatIdChange}
            onChatStarted={markChatStarted}
            onModelSelected={(model) => {
              setChatModel(model);
              setLastSelectedChatModel(model);
            }}
            onReasoningSelected={(level) => {
              setChatReasoningLevel(level);
              setLastSelectedReasoningLevel(level);
            }}
            wordDocumentId={wordDocumentId}
            editApplyMode={editApplyMode}
            onEditApplyModeChange={onEditApplyModeChange}
            wordChatStorage={wordChatStorage}
            wordChatOwnerId={wordChatOwnerId}
          />
        </div>
        {selectedSection !== "chat" && (
          <div className="flex min-h-0 flex-1 flex-col pt-14">
            {renderSection()}
          </div>
        )}
      </div>

      <SkillDetailsModal
        open={skillDetailsOpen && !!skillPageSelection}
        skill={skillPageSelection}
        onClose={() => setSkillDetailsOpen(false)}
        onUpdated={setSkillPageSelection}
        deleteConfirmOpen={skillDeleteConfirmOpen}
        onDeleteConfirmOpenChange={setSkillDeleteConfirmOpen}
        onDeleted={(skillId) => {
          setSkillDetailsOpen(false);
          setSkillDeleteConfirmOpen(false);
          setSkillPageSelection(null);
          setSkillListRevision((current) => current + 1);
          setChatSkill((current) =>
            current?.id === skillId ? null : current
          );
        }}
      />
      <NewSkillModal
        open={newSkillOpen}
        onClose={() => setNewSkillOpen(false)}
        onCreated={(skill) => {
          setSkillDetailsOpen(false);
          setSkillPageSelection(skill);
        }}
      />
    </div>
  );
}
