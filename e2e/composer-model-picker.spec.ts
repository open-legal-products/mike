import { test, expect, type Page } from "./fixtures";

test.use({ storageState: { cookies: [], origins: [] } });

const MESSAGE = "The period of the agreement is three years from the effective date.";

async function openComposer(page: Page) {
    await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/auth/session") return route.fulfill({ json: { user: { id: "picker-test", email: "picker@example.test" } } });
        if (path === "/api/user/profile") return route.fulfill({ json: { onboardingComplete: true, displayName: "Picker test", apiKeyStatus: {}, creditsRemaining: 100 } });
        if (path === "/api/models/configured") return route.fulfill({ json: { models: [
            { id: "test-model", label: "Test model", source: "Configured", group: "Configured" },
            { id: "test-model-2", label: "Second model", source: "Configured", group: "Configured" },
        ] } });
        if (path.startsWith("/api/models/")) return route.fulfill({ json: { models: [] } });
        return route.fulfill({ json: [] });
    });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto("/assistant");
    const input = page.getByPlaceholder("How can I help?");
    const trigger = page.getByRole("button", { name: "Choose model", exact: true }).last();
    await expect(trigger).toBeEnabled();
    // The open menu is modal and hides the rest of the page from role
    // queries, so the clicks below go to fixed points.
    const triggerBox = (await trigger.boundingBox())!;
    const inputBox = (await input.boundingBox())!;
    return {
        errors,
        input,
        clickTrigger: () => page.mouse.click(triggerBox.x + triggerBox.width / 2, triggerBox.y + triggerBox.height / 2),
        clickInput: () => page.mouse.click(inputBox.x + 20, inputBox.y + 10),
    };
}

// Typing straight after the picker closes, while its menu is still animating
// out, used to re-render the menu on every keystroke. Each re-render queued an
// update in the menu items that fast input kept from running, until React
// reported "Maximum update depth exceeded" and dropped a character.
test("typing fast right after closing the model picker keeps every character", async ({ page }) => {
    const { errors, input, clickTrigger, clickInput } = await openComposer(page);
    await clickTrigger();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await clickInput();
    await input.pressSequentially(MESSAGE, { delay: 0 });
    await expect(input).toHaveValue(MESSAGE);
    expect(errors).toEqual([]);
});

// Focus the reader moved to the composer while the menu closed stays there,
// instead of jumping back to the picker when the menu finishes unmounting.
test("the composer keeps focus when it is clicked while the model picker closes", async ({ page }) => {
    const { errors, input, clickTrigger, clickInput } = await openComposer(page);
    await clickTrigger();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await clickInput();
    await input.pressSequentially(MESSAGE, { delay: 30 });
    await expect(input).toHaveValue(MESSAGE);
    await expect(input).toBeFocused();
    expect(errors).toEqual([]);
});
