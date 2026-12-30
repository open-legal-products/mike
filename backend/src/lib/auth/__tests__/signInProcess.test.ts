import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signInConfigurationErrors, validateSignInConfiguration } from "../signInProcess";

const login = (name: string) => `postgres://${name}:password@db.example.test:5432/mike`;
const good: NodeJS.ProcessEnv = {
  AUTH_DRIVER: "builtin",
  DB_ACCESS_MODE: "user",
  TRUST_PROXY_HOPS: "1",
  AUTH_SESSION_SECRET: randomBytes(32).toString("hex"),
  MIKE_USER_DATABASE_URL: login("mike_user"),
  MIKE_AUTH_DATABASE_URL: login("mike_auth"),
  MIKE_ACCOUNTS_DATABASE_URL: login("mike_accounts"),
};

describe("the sign-in process's configuration", () => {
  it("accepts the one arrangement it is for, with no login to the data", () => {
    expect(signInConfigurationErrors(good)).toEqual([]);
    expect(() => validateSignInConfiguration(good)).not.toThrow();
  });

  it("refuses to stand in for Supabase Auth, the data API or a backend with its own rights", () => {
    const { AUTH_DRIVER: _driver, ...supabaseAuth } = good;
    expect(signInConfigurationErrors(supabaseAuth).join("\n")).toContain("AUTH_DRIVER=builtin");
    expect(signInConfigurationErrors({ ...good, DB_DRIVER: "supabase" }).join("\n")).toContain("direct database driver");
    const { DB_ACCESS_MODE: _mode, ...service } = good;
    expect(signInConfigurationErrors(service).join("\n")).toContain("DB_ACCESS_MODE=user");
  });

  it("needs the session secret and to be told it stands behind the API", () => {
    const { AUTH_SESSION_SECRET: _secret, ...unsealed } = good;
    expect(signInConfigurationErrors(unsealed).join("\n")).toContain("AUTH_SESSION_SECRET");
    const { TRUST_PROXY_HOPS: _hops, ...unplaced } = good;
    expect(signInConfigurationErrors(unplaced).join("\n")).toContain("TRUST_PROXY_HOPS is required");
    expect(() => validateSignInConfiguration(unplaced)).toThrow(/Invalid sign-in process configuration/);
  });
});
