/** The db_jobs dedupe key of the job that runs a review. */
export function playbookReviewJobKey(runId: string): string {
  return `playbook.review:${runId}`;
}

/** The db_jobs dedupe key of the job that compiles an import. */
export function playbookImportJobKey(importId: string): string {
  return `playbook.import:${importId}`;
}
