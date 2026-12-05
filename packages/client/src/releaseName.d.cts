export const UNVERSIONED: "0.0.0";
export const PLATFORM_COMMIT_VARIABLES: readonly string[];
export function normalizeVersion(raw: string | undefined): string;
export function normalizeCommit(raw: string | undefined): string;
export function firstVersion(...candidates: (string | undefined)[]): string;
export function firstCommit(...candidates: (string | undefined)[]): string;
export function releaseName(
    explicit: string | undefined,
    version: string | undefined,
    gitSha: string | undefined,
): string;
export function readGitHead(root: string): string;
export function resolveBuildIdentity(
    env?: Record<string, string | undefined>,
    root?: string,
): { version: string; gitSha: string };
