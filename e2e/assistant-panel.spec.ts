import { expect, test } from "./fixtures";

// Synthetic: every /api call is answered in the browser (see the "synthetic"
// project in playwright.config.ts), so this needs no backend or account.
test.use({ storageState: { cookies: [], origins: [] }, actionTimeout: 30_000 });

type Controls = Window & {
    sentBodies?: Record<string, unknown>[];
};

/**
 * The assistant's side panel is part of the app shell: it opens beside any
 * page, and what it does to the workspace shows on that page without a
 * reload. Creating a project runs at once; deleting one waits for approval.
 */
test("the assistant panel manages projects beside the page it is on", async ({
    page,
}) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        const json = (body: unknown, status = 200) =>
            Promise.resolve(
                new Response(JSON.stringify(body), {
                    status,
                    headers: { "Content-Type": "application/json" },
                }),
            );
        const at = "2026-12-01T10:00:00Z";
        const project = (id: string, name: string, cm: string | null) => ({
            id,
            user_id: "panel-user",
            name,
            cm_number: cm,
            practice: "Corporate",
            memory_enabled: false,
            created_at: at,
            updated_at: at,
            is_owner: true,
            access_role: "owner",
            document_count: 4,
            chat_count: 0,
            review_count: 0,
        });
        let projects = [
            project("p1", "Acme acquisition", "100-2"),
            project("p2", "Harbour lease renewal", "214-7"),
        ];
        const chat = {
            id: "panel-chat",
            title: "Project housekeeping",
            user_id: "panel-user",
            project_id: null,
            model: "test-model",
            created_at: at,
            updated_at: at,
            is_owner: true,
            access_role: "owner",
        };
        let chatExists = false;
        const sent: Record<string, unknown>[] = [];
        (window as Controls).sentBodies = sent;

        // What the server would stream for each message, in order.
        const turns: (() => Record<string, unknown>[])[] = [
            () => {
                projects = [project("p9", "Zenith merger", "300-1"), ...projects];
                return [
                    { type: "tool_call_start", name: "create_project" },
                    {
                        type: "workspace_action",
                        resource: "project",
                        action: "create",
                        status: "ok",
                        resource_id: "p9",
                        name: "Zenith merger",
                    },
                    { type: "content_delta", text: "Created Zenith merger." },
                ];
            },
            // Deleting pauses for approval: nothing is deleted yet.
            () => [
                { type: "tool_call_start", name: "delete_project" },
                {
                    type: "ask_inputs",
                    event_id: "ask-1",
                    items: [
                        {
                            kind: "approval",
                            id: "approve-delete",
                            connector_name: "Mike",
                            tool_name: "delete_project",
                            title: "Delete project",
                            arguments: {
                                name: "Harbour lease renewal",
                                cm_number: "214-7",
                                documents: 4,
                            },
                            binding: {
                                type: "workspace",
                                resource: "project",
                                action: "delete",
                                resource_id: "p2",
                            },
                        },
                    ],
                },
            ],
            () => {
                projects = projects.filter((entry) => entry.id !== "p2");
                return [
                    {
                        type: "workspace_action",
                        resource: "project",
                        action: "delete",
                        status: "ok",
                        resource_id: "p2",
                        name: "Harbour lease renewal",
                        approval_id: "approve-delete",
                    },
                    {
                        type: "content_delta",
                        text: "Harbour lease renewal is deleted.",
                    },
                ];
            },
        ];

        window.fetch = (input, init) => {
            const url = input instanceof Request ? input.url : String(input);
            const path = new URL(url, location.href).pathname;
            const method = init?.method ?? "GET";
            if (!path.startsWith("/api/")) return originalFetch(input, init);
            if (path === "/api/auth/session")
                return json({
                    user: { id: "panel-user", email: "synthetic@example.com" },
                });
            if (path === "/api/user/profile")
                return json({
                    onboardingComplete: true,
                    displayName: "Synthetic",
                    lastSelectedChatModel: "test-model",
                    apiKeyStatus: {},
                    creditsRemaining: 100,
                });
            if (path === "/api/models/configured")
                return json({
                    models: [
                        {
                            id: "test-model",
                            label: "Test model",
                            source: "Configured",
                        },
                    ],
                });
            if (path.startsWith("/api/models/")) return json({ models: [] });
            if (path === "/api/projects/filter-options")
                return json({ practices: ["Corporate"], owners: [] });
            if (path === "/api/workflows/filter-options")
                return json({ practices: [], languages: [], jurisdictions: [] });
            if (path === "/api/projects" && method === "GET")
                return json(projects);
            if (path === "/api/chat/panel-chat" && method === "GET")
                return chatExists
                    ? json({
                          chat,
                          is_owner: true,
                          access_role: "owner",
                          messages: [],
                      })
                    : json({ detail: "Not found" }, 404);
            if (path === "/api/chat" && method === "POST") {
                const body = JSON.parse(String(init?.body));
                sent.push(body);
                const events = turns[sent.length - 1]?.() ?? [];
                chatExists = true;
                const encoder = new TextEncoder();
                const response = body.ask_inputs_response as
                    | { assistant_message_id?: string }
                    | undefined;
                const stream = new ReadableStream({
                    start(controller) {
                        const send = (event: unknown) =>
                            controller.enqueue(
                                encoder.encode(
                                    `data: ${JSON.stringify(event)}\n\n`,
                                ),
                            );
                        send({
                            type: "chat_id",
                            chatId: chat.id,
                            // An approval's answer continues the message
                            // that asked for it.
                            assistantMessageId:
                                response?.assistant_message_id ??
                                `answer-${sent.length}`,
                        });
                        if (sent.length === 1)
                            send({
                                type: "chat_title",
                                chatId: chat.id,
                                title: chat.title,
                            });
                        events.forEach(send);
                        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                        controller.close();
                    },
                });
                return Promise.resolve(
                    new Response(stream, {
                        headers: { "Content-Type": "text/event-stream" },
                    }),
                );
            }
            if (path === "/api/chat") return json(chatExists ? [chat] : []);
            return json([]);
        };
    });

    await page.goto("/projects");
    const projectsPage = page.getByRole("main");
    await expect(projectsPage.getByText("Acme acquisition")).toBeVisible();
    await expect(projectsPage.getByText("Harbour lease renewal")).toBeVisible();
    const panel = page.getByRole("complementary", { name: "Assistant" });
    await expect(panel).toHaveCount(0);

    // Opened from the sidebar, it docks beside the page: the page narrows
    // rather than being covered.
    const toggle = page.getByRole("button", { name: "Ask Mike" });
    await toggle.click();
    await expect(panel).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    const panelBox = (await panel.boundingBox())!;
    const pageBox = (await projectsPage.boundingBox())!;
    expect(pageBox.x + pageBox.width).toBeLessThanOrEqual(panelBox.x + 1);
    const viewport = page.viewportSize()!;
    // A full-height sheet: the window's 12px above, below and to the right.
    expect(panelBox.y).toBeCloseTo(12, 0);
    expect(panelBox.height).toBeCloseTo(viewport.height - 24, 0);
    expect(panelBox.x + panelBox.width).toBeCloseTo(viewport.width - 12, 0);

    const input = panel.getByPlaceholder("How can I help?");
    await expect(
        panel.getByRole("button", { name: "Choose model", exact: true }),
    ).toHaveAttribute("title", "Choose model — Test model");

    // Creating runs at once, and the page beside the panel shows it.
    await input.fill("Create a project called Zenith merger, CM 300-1");
    await input.press("Enter");
    await expect(panel.getByText("Created Zenith merger.")).toBeVisible();
    await expect(projectsPage.getByText("Zenith merger")).toBeVisible();
    await expect(
        page.getByRole("button", { name: "Project housekeeping" }).first(),
    ).toBeVisible();

    // Deleting waits for the user: the project is still there while it asks.
    await input.fill("Delete the Harbour lease renewal project");
    await input.press("Enter");
    await expect(
        panel.getByRole("heading", { name: "Delete project" }),
    ).toBeVisible();
    await expect(
        panel.getByText(
            "This permanently deletes the project and everything in it",
        ),
    ).toBeVisible();
    await expect(projectsPage.getByText("Harbour lease renewal")).toBeVisible();

    await panel.getByRole("button", { name: "Approve" }).click();
    await expect(
        panel.getByText("Harbour lease renewal is deleted."),
    ).toBeVisible();
    await expect(projectsPage.getByText("Harbour lease renewal")).toHaveCount(0);
    await expect(projectsPage.getByText("Zenith merger")).toBeVisible();

    const sent = await page.evaluate(() => (window as Controls).sentBodies);
    expect(sent).toHaveLength(3);
    // Only the decision travels; the server deletes the project it stored.
    expect(sent!.at(-1)).toMatchObject({
        chat_id: "panel-chat",
        ask_inputs_response: {
            ask_event_id: "ask-1",
            responses: [
                { id: "approve-delete", kind: "approval", decision: "approve" },
            ],
        },
    });

    // The same panel, and the same conversation, on another page.
    await page.getByRole("button", { name: "Workflows", exact: true }).click();
    await expect(page).toHaveURL(/\/workflows/);
    await expect(panel).toBeVisible();
    await expect(
        panel.getByText("Harbour lease renewal is deleted."),
    ).toBeVisible();

    await panel.getByRole("button", { name: "Close chat panel" }).click();
    await expect(panel).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-pressed", "false");

    expect(errors).toEqual([]);
});
