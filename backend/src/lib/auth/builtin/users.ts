import type { AuthFactor, AuthUser } from "../types";

/** Whether these ways to sign in (auth.accounts.provider_id) are its company's alone. */
export const onlyCompanyLogin = (providers: string[]) =>
  providers.length > 0 && !providers.some((provider) => provider === "credential" || provider === "google");

/** An account of the built-in sign-in, in the shape GoTrue gives one. */
export type BuiltinUser = Omit<AuthUser, "email" | "factors"> & {
  email: string;
  /** The address it is to have once the link mailed there is used. */
  new_email: string | null;
  user_metadata: Record<string, unknown>;
  /** How it first signed in: "email", "google", or the name of a company login. */
  app_metadata: { provider: string };
  password_set?: boolean;
  /** Only its company's login signs in to it. */
  sso_only?: boolean;
  factors: (AuthFactor & { id: string; friendly_name: string })[];
};
