import { FileText } from "lucide-react";
import { UserAvatar, type UserAvatarSize } from "@/app/components/ui/user-avatar";
import { FileTypeIcon } from "@/app/components/shared/FileTypeIcon";
import {
  ChatSkeuoIcon,
  LibrarySkeuoIcon,
  OrganizationSkeuoIcon,
  PlaybookSkeuoIcon,
  TabularReviewSkeuoIcon,
  SkillSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import {
  AccountSkeuoIcon,
  KeysSkeuoIcon,
  MemorySkeuoIcon,
} from "@/app/components/shared/SettingsSkeuoIcons";
import { ClosedProjectSvgIcon } from "@/app/components/shared/FolderSvgIcon";
import type { AuditEvent } from "@/app/lib/mikeApi";
import { auditSubject, auditSubjectEmail } from "./auditPresentation";

export function HistorySubjectIcon({ event, avatarSize }: { event: AuditEvent; avatarSize?: UserAvatarSize }) {
  const { type, name } = auditSubject(event);
  const className = "h-4 w-4 shrink-0";
  if (type === "Document")
    return (
      <FileTypeIcon
        fileType={
          typeof event.detail?.file_type === "string"
            ? event.detail.file_type
            : name
        }
        className={className}
      />
    );
  if (type === "Chat" || type === "Chats")
    return <ChatSkeuoIcon className={className} />;
  if (type === "Organization")
    return <OrganizationSkeuoIcon className={className} />;
  if (type === "Review" || type === "Tabular Review")
    return <TabularReviewSkeuoIcon className={className} />;
  // One skill, or an export of all of them ("Skills").
  if (type === "Skill" || type === "Skills")
    return <SkillSkeuoIcon className={className} />;
  // A playbook and its runs ("Playbook run" from playbook.run events,
  // "Playbook Run" from an item's kind) take the sidebar's Playbooks icon.
  if (
    type === "Playbook" ||
    type === "Playbooks" ||
    type.toLowerCase() === "playbook run"
  )
    return <PlaybookSkeuoIcon className={className} />;
  if (type === "Project" || type === "Projects")
    return <ClosedProjectSvgIcon className={className} />;
  if (type === "Library") return <LibrarySkeuoIcon className={className} />;
  // Recipients without an authorized roster photo use the same monogram as
  // new share recipients. Never look up photos by an arbitrary event email.
  if (type === "Member" || type === "Recipient")
    return (
      <UserAvatar
        size={avatarSize}
        name={name === "-" || name.includes("@") ? null : name}
        email={auditSubjectEmail(event)}
      />
    );
  // The same icons as the matching settings pages.
  if (type === "Account") return <AccountSkeuoIcon className={className} />;
  if (type === "Provider") return <KeysSkeuoIcon className={className} />;
  if (type === "Memory") return <MemorySkeuoIcon className={className} />;
  return <FileText aria-hidden="true" className={className} />;
}
