/**
 * E2E tests for Skills and Settings features.
 *
 * Test user: this worker's account (e2eAccount; e2e@mike.local on worker 0)
 *
 * Key source facts used by these selectors:
 *  - SkillList.tsx: h1 "Skills"; Plus icon button (no aria-label) opens NewSkillModal
 *  - NewSkillModal.tsx: placeholder "Skill name"; submit button text "Create skill"
 *  - New accounts receive editable default skills, including "Proofread"
 *  - markdown-editor.tsx: editorProps class = "markdown-editor-content" on the ProseMirror div
 *  - SkillDetailPage save status: text "Saving…" → "Saved" rendered in a plain <span>
 *  - settings/page.tsx: h2 "Profile"; display name autosaves on blur
 *  - settings/layout.tsx: h1 "Settings" in layout header
 *  - settings/byok/page.tsx: provider cards open dialogs with individually labelled key fields.
 */
import { test, expect, type Page } from "./fixtures";

/**
 * Create an assistant skill from an already-open NewSkillModal and wait
 * for the post-create navigation to /skills/<id>.
 */
async function createSkillAndOpenDetail(page: Page, title: string) {
    const nameInput = page.getByPlaceholder("Skill name");
    await expect(nameInput).toBeVisible({ timeout: 5_000 });
    await nameInput.fill(title);

    // New assistant skills are created only after the three-step wizard:
    // Details -> Access -> Add Assets.
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Access" })).toBeVisible();
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(
        page.getByRole("dialog", { name: "Add Assets" }),
    ).toBeVisible();

    // Match the submit button in BOTH states: its label is "Create skill" when
    // idle and "Creating…" while the request is in flight.
    const createBtn = page.getByRole("button", {
        name: /create skill|creating/i,
    });
    await expect(createBtn).toBeEnabled({ timeout: 10_000 });
    await createBtn.click();
    await expect(page).toHaveURL(/\/skills\/.+/, { timeout: 15_000 });
}

/* ─────────────────────────────────────────────────────────────────────────────
   SKILLS
───────────────────────────────────────────────────────────────────────────── */

test.describe("Skills", () => {
    /* ── Test 1: list page loads and shows default skills ─────────────── */

    test("skill list page loads and shows default skills", async ({
        page,
    }) => {
        await page.goto("/skills");

        // REGRESSION: fails if the /skills route or page component is broken
        await expect(page).toHaveURL(/\/skills/, { timeout: 10_000 });

        // The SkillList renders an h1 heading
        await expect(
            page.getByRole("heading", { name: "Skills" }),
        ).toBeVisible({ timeout: 10_000 });

        // Default skills are installed as user-owned rows on first use.
        // REGRESSION: fails if default installation or skill rendering breaks.
        await expect(page.getByText("Proofread", { exact: true })).toBeVisible({
            timeout: 10_000,
        });
    });

    /* ── Test 2: create a custom skill ──────────────────────────────────── */

    test("create a custom assistant skill and navigate to its detail page", async ({
        page,
    }) => {
        await page.goto("/skills");
        await expect(
            page.getByRole("heading", { name: "Skills" }),
        ).toBeVisible({ timeout: 10_000 });

        // The Plus icon button (no aria-label) is the last button inside the div
        // that directly contains the h1 "Skills" heading.  The only other button
        // in that container is the HeaderSearchBtn search toggle, which comes first.
        // TODO: verify selector if the page header layout changes
        const newSkillBtn = page
            .locator("div:has(> h1:has-text('Skills')) button")
            .last();
        await expect(newSkillBtn).toBeVisible({ timeout: 5_000 });
        await newSkillBtn.click();

        // The NewSkillModal opens — its breadcrumb reads "New skill"
        await expect(page.getByText("New skill")).toBeVisible({
            timeout: 5_000,
        });

        // Fill the title, submit, and wait for the post-create router.push to
        // /skills/<id>. Type defaults to "Assistant" — no change needed.
        // REGRESSION: a broken skill-create API never navigates, so the
        // helper's toHaveURL assertion fails.
        const skillTitle = `E2E Skill ${Date.now()}`;
        await createSkillAndOpenDetail(page, skillTitle);

        // The detail page shows the newly created skill's title
        await expect(
            page
                .getByText(skillTitle, { exact: true })
                .filter({ visible: true })
                .first(),
        ).toBeVisible({ timeout: 10_000 });
    });

    /* ── Test 3: installed default skills remain editable ──────────────── */

    test("installed default skill opens as an editable user skill", async ({
        page,
    }) => {
        await page.goto("/skills");
        const defaultSkill = page.getByText("Proofread", { exact: true });
        await expect(defaultSkill).toBeVisible({ timeout: 10_000 });
        await defaultSkill.click();
        await page.getByRole("button", { name: "Edit", exact: true }).click();

        await expect(page).toHaveURL(/\/skills\/assistant\/.+/, {
            timeout: 10_000,
        });
        await expect(
            page.getByRole("main").getByText("Proofread", { exact: true }).first(),
        ).toBeVisible();

        // Defaults are ordinary user-owned skill rows, so their prompt can be edited.
        const editorDiv = page.locator(".ProseMirror");
        await expect(editorDiv).toBeVisible({ timeout: 15_000 });
        await expect(editorDiv).toHaveAttribute("contenteditable", "true", {
            timeout: 5_000,
        });
    });

    /* ── Test 4: custom skill prompt auto-saves on change ───────────────── */

    test("editing a custom skill prompt triggers auto-save", async ({
        page,
    }) => {
        /* Step 1: create a fresh custom skill to edit */
        await page.goto("/skills");
        await expect(
            page.getByRole("heading", { name: "Skills" }),
        ).toBeVisible({ timeout: 10_000 });

        // TODO: verify selector if the page header layout changes
        const newSkillBtn = page
            .locator("div:has(> h1:has-text('Skills')) button")
            .last();
        await newSkillBtn.click();

        const skillTitle = `E2E Edit Skill ${Date.now()}`;
        await createSkillAndOpenDetail(page, skillTitle);
        /* No "networkidle" wait: the editor is dynamically imported, so network
           quiet says nothing about whether it has mounted. The expect() below
           waits on the editor itself, which is what this test types into. */

        /* Step 2: type into the skill prompt editor */
        // The editor is dynamically imported; wait until it is ready.
        // When readOnly=false (custom skill), contenteditable="true".
        const editorDiv = page.locator(".ProseMirror");
        await expect(editorDiv).toBeVisible({ timeout: 15_000 });
        await expect(editorDiv).toHaveAttribute("contenteditable", "true", {
            timeout: 5_000,
        });

        await editorDiv.click();
        await page.keyboard.type("This is an E2E test prompt.");

        /* Step 3: the debounced auto-save (800 ms) fires and the save-status
           span transitions: "" → "Saving…" → "Saved".

           save() (skills/[id]/page.tsx:122-138) sets "Saving…" synchronously
           on every edit, then PATCHes prompt_md and sets "Saved" (which
           auto-reverts to idle after ~2 s).

           REGRESSION: a removed/broken update API or save wiring shows NEITHER
           "Saving…" (guard #1, save() never fires) NOR "Saved" (guard #2, the
           PATCH never resolves), so this fails for a genuine break. */
        // Guard #1: the save() handler must run (sets "Saving…" synchronously).
        // PageHeader renders its actions twice — a desktop inline copy and a
        // portal-mounted mobile copy — so an unscoped text locator resolves to
        // two nodes and trips strict mode. Filter to the visible instance.
        await expect(
            page
                .getByText(/^(Saving…|Saved)$/)
                .filter({ visible: true })
                .first(),
        ).toBeVisible({ timeout: 10_000 });
        // Guard #2: the PATCH must resolve to "Saved".
        await expect(
            page.getByText("Saved").filter({ visible: true }).first(),
        ).toBeVisible({ timeout: 10_000 });
    });
});

/* ─────────────────────────────────────────────────────────────────────────────
   SETTINGS
───────────────────────────────────────────────────────────────────────────── */

test.describe("Settings", () => {
    /* ── Test 5: settings page loads with user info ────────────────────────── */

    test("settings page loads and shows user email", async ({
        page,
        e2eAccount,
    }) => {
        await page.goto("/settings/account");

        // Account, under the settings layout's "Settings" h1 (for assistive
        // tech; the page header's breadcrumbs are its visible title)
        // REGRESSION: fails if the settings page or its layout is broken
        await expect(
            page.getByRole("heading", { name: "Settings" }),
        ).toBeAttached({ timeout: 10_000 });

        // The Profile section has its own h2
        await expect(
            page.getByRole("heading", { name: "Profile" }),
        ).toBeVisible({ timeout: 10_000 });

        // The email is rendered in the (editable) Email input, so assert its
        // value rather than page text.
        // REGRESSION: fails if user auth context is not propagated to the settings page
        await expect(page.getByPlaceholder("Enter your email")).toHaveValue(
            e2eAccount.email,
            { timeout: 10_000 },
        );
    });

    /* ── Test 6: update display name ─────────────────────────────────────── */

    test("updating display name saves and persists across navigation", async ({
        page,
    }) => {
        // This test bounds-retries its mutation + persistence steps to converge
        // past a real client-side hydration race (see below), so give it more
        // headroom than the 30 s default.
        test.setTimeout(120_000);
        await page.goto("/settings/account");
        await expect(
            page.getByRole("heading", { name: "Settings" }),
        ).toBeAttached({ timeout: 10_000 });

        // The Display Name Input has placeholder "Enter your name"
        const nameInput = page.getByPlaceholder("Enter your name");
        await expect(nameInput).toBeVisible({ timeout: 10_000 });

        const newName = `E2E Test User ${Date.now()}`;

        const nameStatus = nameInput
            .locator("xpath=../..")
            .locator('[aria-live="polite"]');

        // Robustly save the new name and verify it persists. This retry exists
        // for a real client-side hazard, independent of infrastructure:
        //
        //  Async hydration race. The settings page hydrates this input from a profile
        //  fetch (UserProfileContext → `if (profile?.displayName) setDisplayName(...)`).
        //  Under cold-start the auth state can settle late and trigger a SECOND profile
        //  fetch that overwrites the field AFTER we type. We therefore (re)fill
        //  immediately before blurring and re-verify the persisted value; if a
        //  late overwrite slipped a stale value in, the persist check fails and
        //  the block re-runs after auth has settled.
        //
        // REGRESSION: a broken profile PATCH / save handler never reaches "Saved" and never
        // persists newName, so every attempt fails and toPass exhausts → the test fails.
        await expect(async () => {
            // Reload at the START of each attempt so a failed or stale profile GET
            // (which leaves the input empty via the null-displayName fallback, with no
            // client-side refetch) is retried with a fresh fetch rather than looping on a
            // permanently-empty page.
            //
            // Hydration signal: wait for the profile GET itself, not for a non-empty
            // input. A fresh e2e user (fresh database) has displayName=null, so
            // "input pre-filled with the stored name" can never happen on the
            // first-ever run — the old not.toHaveValue("") wait deadlocked there.
            const profileLoaded = page.waitForResponse(
                (resp) =>
                    resp.url().endsWith("/user/profile") &&
                    resp.request().method() === "GET" &&
                    resp.ok(),
                { timeout: 10_000 },
            );
            await page.goto("/settings/account");
            await profileLoaded;
            await nameInput.fill(newName);
            await expect(nameInput).toHaveValue(newName, { timeout: 2_000 });

            await nameInput.press("Tab");
            await expect(nameStatus).toHaveText("Saved", { timeout: 8_000 });

            // Navigate away and back; the freshly fetched profile must show newName.
            await page.goto("/assistant");
            await page.goto("/settings/account");
            await expect(nameInput).toHaveValue(newName, { timeout: 8_000 });
        }).toPass({ timeout: 90_000 });
    });

    /* ── Test 7: BYOK provider cards and key dialogs ── */

    test("API keys page shows provider cards and opens key dialogs", async ({
        page,
    }) => {
        // API keys were split out of /settings/models into their own settings
        // page (the "API Keys" sidebar entry) — /settings/models now holds only
        // model preferences.
        await page.goto("/settings/byok");

        // The shared settings layout still renders "Settings"
        await expect(
            page.getByRole("heading", { name: "Settings" }),
        ).toBeAttached({ timeout: 10_000 });

        // The h2 "Saved Providers" and "Available Providers" sections are present
        // REGRESSION: fails if the /settings/byok page is broken or its provider sections are removed
        await expect(
            page.getByRole("heading", { name: "Saved Providers" }),
        ).toBeVisible({ timeout: 10_000 });

        for (const [provider, label] of [
            ["Anthropic (Claude)", "Anthropic (Claude) API Key"],
            ["Google (Gemini)", "Google (Gemini) API Key"],
            ["OpenAI", "OpenAI API Key"],
            ["Amazon Bedrock", "Amazon Bedrock API Key"],
            ["Azure OpenAI", "Azure OpenAI API Key"],
            ["Azure AI Foundry", "Azure AI Foundry API Key"],
            ["Google Vertex AI", "Google Vertex AI service-account key"],
            ["xAI", "xAI API Key"],
            ["OpenAI-compatible endpoint", "OpenAI-compatible endpoint API Key"],
        ]) {
            // No key is saved here, so each provider opens from its Add
            // button. Exact: "Add OpenAI" is also the start of the
            // OpenAI-compatible endpoint's button name.
            const card = page.getByRole("button", {
                name: `Add ${provider}`,
                exact: true,
            });
            await expect(card).toBeVisible();
            await card.click();
            const dialog = page.getByRole("dialog", {
                name: provider,
                exact: true,
            });
            await expect(dialog).toBeVisible();
            await expect(dialog.getByLabel(label, { exact: true })).toBeVisible();
            await page.keyboard.press("Escape");
            await expect(dialog).toBeHidden();
            await expect(card).toBeFocused();
        }

    });
});
