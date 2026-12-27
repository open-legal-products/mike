export type TabularReviewSortKey = "name" | "columns" | "documents" | "created" | "updated";
export type TabularReviewSortDirection = "asc" | "desc";

export interface TabularReviewSort {
    key: TabularReviewSortKey;
    direction: TabularReviewSortDirection;
}

const SUPPORTED_KEYS: TabularReviewSortKey[] = [
  "name",
  "columns",
  "documents",
  "created",
  "updated",
];

export function parseTabularReviewSort(
  value: Record<string, unknown>,
): TabularReviewSort {
    const rawKey = typeof value.sort_key === "string"
        ? value.sort_key
        : typeof value.key === "string"
            ? value.key
            : null;
    const key = rawKey && SUPPORTED_KEYS.includes(rawKey as TabularReviewSortKey)
        ? (rawKey as TabularReviewSortKey)
        : "created";
    const direction = value.sort_direction === "asc" || value.direction === "asc" ? "asc" : "desc";

    return { key, direction };
}

export type ProjectSortKey =
  | "name"
  | "cm"
  | "files"
  | "chats"
  | "reviews"
  | "created"
  | "updated";
export type ProjectSortDirection = "asc" | "desc";

export interface ProjectSort {
    key: ProjectSortKey;
    direction: ProjectSortDirection;
}

const PROJECT_SUPPORTED_KEYS: ProjectSortKey[] = [
  "name",
  "cm",
  "files",
  "chats",
  "reviews",
  "created",
  "updated",
];

export function parseProjectSort(value: Record<string, unknown>): ProjectSort {
    const rawKey = typeof value.sort_key === "string"
        ? value.sort_key
        : typeof value.key === "string"
            ? value.key
            : null;
    const key = rawKey && PROJECT_SUPPORTED_KEYS.includes(rawKey as ProjectSortKey)
        ? (rawKey as ProjectSortKey)
        : "created";
    const direction = value.sort_direction === "asc" || value.direction === "asc" ? "asc" : "desc";

    return { key, direction };
}

export type SkillSortKey = "name" | "type" | "created";
export type SkillSortDirection = "asc" | "desc";

export interface SkillSort {
    key: SkillSortKey;
    direction: SkillSortDirection;
}

const SKILL_SUPPORTED_KEYS: SkillSortKey[] = ["name", "type", "created"];

export function parseSkillSort(
  value: Record<string, unknown>,
): SkillSort {
    const rawKey = typeof value.sort_key === "string"
        ? value.sort_key
        : typeof value.key === "string"
            ? value.key
            : null;
    const key = rawKey && SKILL_SUPPORTED_KEYS.includes(rawKey as SkillSortKey)
        ? (rawKey as SkillSortKey)
        : "created";
    const direction = value.sort_direction === "asc" || value.direction === "asc" ? "asc" : "desc";

    return { key, direction };
}
