import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ConnectorActionCard } from "./ConnectorActionCard";

it("renders prototype-named MCP argument keys literally at every depth", () => {
    render(<ConnectorActionCard item={{
        id: "approval", kind: "approval", title: "Custom action", connector_name: "MCP",
        tool_name: "custom", binding: { type: "mcp", connector_id: "c", tool_id: "t" },
        arguments: JSON.parse('{"constructor":"outer","toString":"text","__proto__":{"constructor":"nested","toString":"inner","__proto__":"literal"}}'),
    }} />);
    expect(screen.getByText("constructor", { selector: "dt" })).toBeInTheDocument();
    expect(screen.getByText("toString", { selector: "dt" })).toBeInTheDocument();
    expect(screen.getByText("__proto__", { selector: "dt" })).toBeInTheDocument();
    expect(screen.getByText(/constructor: nested/)).toHaveTextContent("toString: inner");
    expect(screen.getByText(/constructor: nested/)).toHaveTextContent("__proto__: literal");
});

it("says what approving a project delete destroys, and which project", () => {
    render(<ConnectorActionCard item={{
        id: "approval", kind: "approval", title: "Delete project", connector_name: "Mike",
        tool_name: "delete_project",
        binding: { type: "workspace", resource: "project", action: "delete", resource_id: "p1" },
        arguments: { name: "Acme acquisition", cm_number: "100-2", documents: 3 },
    }} />);
    expect(screen.getByRole("article", { name: "Delete project on Mike" })).toBeInTheDocument();
    expect(screen.getByText(/permanently deletes the project and everything in it/)).toHaveTextContent(
        "This cannot be undone.",
    );
    expect(screen.getByText("Name", { selector: "dt" }).nextElementSibling).toHaveTextContent("Acme acquisition");
    expect(screen.getByText("Client-matter number", { selector: "dt" }).nextElementSibling).toHaveTextContent("100-2");
    expect(screen.getByText("Documents", { selector: "dt" }).nextElementSibling).toHaveTextContent("3");
});
