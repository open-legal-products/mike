import { describe, expect, it } from "vitest";
import { oauthClientInput } from "../a2a.agents";

describe("oauthClientInput", () => {
    it("leaves the client alone when the input does not name one", () => {
        expect(oauthClientInput(undefined, undefined)).toBeUndefined();
    });

    it("takes a client ID, with or without a secret, and keeps the stored secret when none is given", () => {
        expect(oauthClientInput(" mike ", undefined)).toEqual({ clientId: "mike" });
        expect(oauthClientInput("mike", "s3cret")).toEqual({ clientId: "mike", clientSecret: "s3cret" });
        expect(oauthClientInput("mike", "")).toEqual({ clientId: "mike", clientSecret: null });
    });

    it("goes back to Mike registering itself for an empty client ID", () => {
        expect(oauthClientInput("", undefined)).toBeNull();
        expect(oauthClientInput(null, null)).toBeNull();
    });

    it("refuses a secret without a client ID, and malformed values", () => {
        expect(oauthClientInput(undefined, "s3cret")).toEqual({ error: "A client secret needs a client ID." });
        expect(oauthClientInput("", "s3cret")).toEqual({ error: "A client secret needs a client ID." });
        expect(oauthClientInput("two words", undefined)).toEqual({ error: "The client ID is not valid." });
        expect(oauthClientInput("x".repeat(513), undefined)).toEqual({ error: "The client ID is not valid." });
        expect(oauthClientInput(42, undefined)).toEqual({ error: "The client ID is not valid." });
        expect(oauthClientInput("mike", 42)).toEqual({ error: "The client secret is not valid." });
    });
});
