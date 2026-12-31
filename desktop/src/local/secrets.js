// Per-install secrets for the local services, minted once on first run.
//
// Nothing secret ships in the app: every install makes its own database
// passwords, signing secrets and local account, so one computer's values say
// nothing about another's.
//
// Stored as a plain JSON file inside userData/local (same trust boundary as
// pgdata itself, which sits beside it — an attacker who can read one can
// read both).

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const VERSION = 2;
const secret = (bytes = 32) => crypto.randomBytes(bytes).toString("hex");

function mintSecrets() {
  return {
    version: VERSION,
    // The owner of the schema, and the three logins the backend connects
    // with (backend/scripts/plain-postgres-prelude.sql).
    dbOwnerPassword: secret(24),
    dbAppPassword: secret(24),
    dbAuthPassword: secret(24),
    dbAccountsPassword: secret(24),
    authSessionSecret: secret(48),
    downloadSigningSecret: secret(),
    userApiKeysEncryptionSecret: secret(),
    // The one person this install belongs to. The backend keeps its work
    // under an account, so the app makes one and signs in to it itself;
    // nobody is asked for either value.
    accountEmail: "you@mike.local",
    accountPassword: crypto.randomBytes(24).toString("base64url"),
  };
}

const REQUIRED = Object.keys(mintSecrets()).filter((key) => key !== "version");

// Write-then-rename so a crash or power loss mid-write can never leave a
// truncated secrets file behind.
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadOrCreateSecrets(secretsFile) {
  let raw = null;
  try {
    raw = fs.readFileSync(secretsFile, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (raw !== null) {
    // Never silently replace an existing file: pgdata was initialised with
    // its passwords and stored API keys are encrypted with its secret, so
    // fresh secrets would lock the user out of their own workspace. Fail
    // loudly instead and leave the old values recoverable.
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Local secrets file ${secretsFile} is not valid JSON`);
    }
    if (parsed?.version !== VERSION || REQUIRED.some((key) => typeof parsed[key] !== "string" || !parsed[key])) {
      throw new Error(`Local secrets file ${secretsFile} is invalid`);
    }
    return parsed;
  }
  const secrets = mintSecrets();
  fs.mkdirSync(path.dirname(secretsFile), { recursive: true });
  writeAtomic(secretsFile, secrets);
  return secrets;
}

module.exports = { loadOrCreateSecrets };
