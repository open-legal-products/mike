// Print the environment variables a role must not be started with, one per
// line, for scripts/run-role.sh:
//
//   node dist/roleEnvironment.js api,worker
//
// Names only, never values. An unknown role is an error, so a typo cannot
// start a process with every secret.

import { parseRoles, withheldSecrets } from "./lib/roleSecrets";

try {
  const roles = parseRoles(process.argv[2] ?? "");
  const names = withheldSecrets(roles);
  if (names.length > 0) process.stdout.write(`${names.join("\n")}\n`);
} catch (error) {
  process.stderr.write(
    `roleEnvironment: ${error instanceof Error ? error.message : "failed"}\n`,
  );
  process.exit(2);
}
