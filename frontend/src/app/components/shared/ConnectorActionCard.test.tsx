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

it("warns about attendee notices for a Calendar change but not for a Calendar read set to Ask", () => {
    const binding = { type: "google", provider: "google-calendar", grant_id: "g" } as const;
    const { rerender } = render(<ConnectorActionCard item={{
        id: "a", kind: "approval", title: "Update event", connector_name: "Google Calendar",
        tool_name: "google_calendar_update_event", binding, arguments: { event_id: "e" },
    }} />);
    expect(screen.getByText(/notify attendees/)).toBeInTheDocument();
    rerender(<ConnectorActionCard item={{
        id: "b", kind: "approval", title: "List events", connector_name: "Google Calendar",
        tool_name: "google_calendar_list_events", binding, arguments: { calendar_id: "primary" },
    }} />);
    expect(screen.queryByText(/notify attendees/)).not.toBeInTheDocument();
});
