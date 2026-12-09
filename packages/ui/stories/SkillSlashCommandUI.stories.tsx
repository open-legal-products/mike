import { SkillSlashCommandUI } from "../src/SkillSlashCommandUI";

const meta = { title: "Shared UI / SkillSlashCommand" };
export default meta;

export const GeneratedCommand = () => (
    <SkillSlashCommandUI title="Review limitation of liability" />
);

export const UnicodeTitle = () => (
    <SkillSlashCommandUI title="合同をレビュー" />
);

export const EmptyTitle = () => <SkillSlashCommandUI title="" />;
