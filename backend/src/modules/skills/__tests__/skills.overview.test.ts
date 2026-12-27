import { describe, expect, it } from "vitest";
import {
    buildSkillIdsOverviewRpcArgs,
    buildSkillsOverviewRpcArgs,
    parseSkillScope,
} from "../skills.overview";

describe("buildSkillsOverviewRpcArgs", () => {
    it("builds the full RPC payload when the paginated signature is requested", () => {
        expect(
            buildSkillsOverviewRpcArgs({
                userId: "user-1",
                userEmail: " User@Example.com ",
                type: "tabular",
                scope: "owned",
                pagination: { limit: 25, offset: 10 },
                searchTerm: "merger",
                sort: { key: "name", direction: "asc" },
                practice: "Litigation",
                language: "English",
                jurisdiction: "NSW",
            }),
        ).toEqual({
            p_user_id: "user-1",
            p_user_email: "user@example.com",
            p_type: "tabular",
            p_scope: "owned",
            p_limit: 25,
            p_offset: 10,
            p_search_term: "merger",
            p_sort_key: "name",
            p_sort_direction: "asc",
            p_practice: "Litigation",
            p_language: "English",
            p_jurisdiction: "NSW",
        });
    });

    it("uses default pagination, sort, and filter values when omitted", () => {
        expect(
            buildSkillsOverviewRpcArgs({
                userId: "user-1",
                userEmail: undefined,
            }),
        ).toEqual({
            p_user_id: "user-1",
            p_user_email: null,
            p_type: null,
            p_scope: "all",
            p_limit: 20,
            p_offset: 0,
            p_search_term: null,
            p_sort_key: "created",
            p_sort_direction: "desc",
            p_practice: null,
            p_language: null,
            p_jurisdiction: null,
        });
    });
});

describe("buildSkillIdsOverviewRpcArgs", () => {
    it("builds the ids-only RPC payload with no sort but with pagination", () => {
        expect(
            buildSkillIdsOverviewRpcArgs({
                userId: "user-1",
                userEmail: " User@Example.com ",
                type: "assistant",
                scope: "shared",
                searchTerm: "merger",
                practice: "Litigation",
                language: "English",
                jurisdiction: "NSW",
                pagination: { limit: 1000, offset: 2000 },
            }),
        ).toEqual({
            p_user_id: "user-1",
            p_user_email: "user@example.com",
            p_type: "assistant",
            p_scope: "shared",
            p_search_term: "merger",
            p_practice: "Litigation",
            p_language: "English",
            p_jurisdiction: "NSW",
            p_limit: 1000,
            p_offset: 2000,
        });
    });

    it("uses default scope and filter values when omitted", () => {
        expect(
            buildSkillIdsOverviewRpcArgs({
                userId: "user-1",
                userEmail: undefined,
                pagination: { limit: 1000, offset: 0 },
            }),
        ).toEqual({
            p_user_id: "user-1",
            p_user_email: null,
            p_type: null,
            p_scope: "all",
            p_search_term: null,
            p_practice: null,
            p_language: null,
            p_jurisdiction: null,
            p_limit: 1000,
            p_offset: 0,
        });
    });
});

describe("parseSkillScope", () => {
    it("accepts supported skill scopes", () => {
        expect(parseSkillScope("owned")).toBe("owned");
        expect(parseSkillScope("shared")).toBe("shared");
        expect(parseSkillScope("private")).toBe("private");
        expect(parseSkillScope("collaborative")).toBe("collaborative");
        // The Access column's Public and Private filter.
        expect(parseSkillScope("public")).toBe("public");
        expect(parseSkillScope("nonpublic")).toBe("nonpublic");
    });

    it("falls back to all for missing or unsupported scopes", () => {
        expect(parseSkillScope(undefined)).toBe("all");
        expect(parseSkillScope("mine")).toBe("all");
    });
});
