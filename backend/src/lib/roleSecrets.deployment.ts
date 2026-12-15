// Secrets that only one deployment's own code reads, and the roles that read
// them, in the same form as SECRET_GRANTS in roleSecrets.ts.
//
// The open-source tree has none. A fork or a hosted deployment that adds a
// secret lists it here rather than in roleSecrets.ts, so the shared table
// merges cleanly with upstream. The same contract test covers both.
//
// Keep this file free of imports, like the table it extends.

export const DEPLOYMENT_SECRET_GRANTS = {} as const;
