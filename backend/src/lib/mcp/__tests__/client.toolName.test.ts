import { describe, expect, it } from "vitest";
import { openaiToolName } from "../client";
import type { ConnectorRow } from "../types";

const CONNECTOR: ConnectorRow = {
    id: "12345678-9abc-def0-1234-56789abcdef0",
    user_id: "user-1",
    name: "Legal Data",
    transport: "streamable_http",
    server_url: "https://example.com/mcp",
    auth_type: "none",
    enabled: true,
    tool_policy: null,
    encrypted_auth_config: null,
    auth_config_iv: null,
    auth_config_tag: null,
    created_at: "2025-01-01T00:00:00.000Z",
    updated_at: "2025-01-01T00:00:00.000Z",
};

const LONG_NAMED_CONNECTOR: ConnectorRow = {
    ...CONNECTOR,
    name: "A connector with a very long name",
};

const TOOLS_SHARING_FIRST_30_CHARACTERS = [
    "get_indirect_tax_registration_jurisdictions",
    "get_indirect_tax_registration_conditions",
    "get_business_entity_onboarding_requirements",
    "get_business_entity_onboarding_status",
];

describe("openaiToolName", () => {
    it.each([
        ["get-status", "get_status"],
        ["Search.Docs", "search_docs"],
        ["get__status", "get_status"],
        ["法律", "契約"],
    ])("keeps distinct short tools %s and %s distinct after sanitization", (first, second) => {
        const names = [first, second].map((toolName) =>
            openaiToolName(LONG_NAMED_CONNECTOR, toolName),
        );

        expect(new Set(names).size).toBe(2);
        for (const [index, name] of names.entries()) {
            expect(name).toMatch(/^[a-z0-9_]+$/);
            expect(name.length).toBeLessThanOrEqual(64);
            expect(name).toBe(openaiToolName(LONG_NAMED_CONNECTOR, [first, second][index]));
        }
    });

    it.each([
        ["a".repeat(30), "mcp_legal_data_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_12345678"],
        ["a".repeat(31), "mcp_legal_data_aaaaaaaaaaaaaaaaaaaaaa__61c60b_12345678"],
        ["get_indirect_tax_registration_jurisdictions", "mcp_legal_data_get_indirect_tax_regis__c9ccb2_12345678"],
        ["Search.Docs with an existing very long tool name", "mcp_legal_data_search_docs_with_an_ex__267a89_12345678"],
    ])("preserves the existing boundary or long-name output for %s", (toolName, expected) => {
        expect(openaiToolName(CONNECTOR, toolName)).toBe(expected);
    });

    it("keeps a noncanonical short tool distinct from a literal spelling of its hashed slug", () => {
        const name = openaiToolName(CONNECTOR, "get-status");
        const slug = name.slice("mcp_legal_data_".length, -"_12345678".length);

        expect(openaiToolName(CONNECTOR, slug)).not.toBe(name);
    });

    it("gives tools that share their first 30 characters different names", () => {
        const names = TOOLS_SHARING_FIRST_30_CHARACTERS.map((toolName) =>
            openaiToolName(CONNECTOR, toolName),
        );

        expect(new Set(names).size).toBe(names.length);
    });

    it("gives a long tool name a different name from a short tool name spelled like its shortened form", () => {
        const longToolName = openaiToolName(
            CONNECTOR,
            "get_indirect_tax_registration_jurisdictions",
        );
        const shortenedForm = longToolName.slice(
            "mcp_legal_data_".length,
            -"_12345678".length,
        );

        expect(openaiToolName(CONNECTOR, shortenedForm)).not.toBe(longToolName);
    });

    it("keeps a long tool name on a long-named connector within 64 valid characters", () => {
        const name = openaiToolName(
            LONG_NAMED_CONNECTOR,
            "get_indirect_tax_registration_jurisdictions",
        );

        expect(name.length).toBeLessThanOrEqual(64);
        expect(name).toMatch(/^[a-z0-9_]+$/);
    });

    it("leaves a tool name of 30 characters or fewer unchanged", () => {
        expect(openaiToolName(CONNECTOR, "get_status")).toBe(
            "mcp_legal_data_get_status_12345678",
        );
        expect(openaiToolName(CONNECTOR, "list_indirect_tax_registration")).toBe(
            "mcp_legal_data_list_indirect_tax_registration_12345678",
        );
    });

    it("returns the same name for the same tool every time", () => {
        const toolName = "get_indirect_tax_registration_jurisdictions";

        expect(openaiToolName(CONNECTOR, toolName)).toBe(
            openaiToolName(CONNECTOR, toolName),
        );
    });
});
