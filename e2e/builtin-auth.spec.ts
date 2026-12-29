/**
 * What is different on the screens of a deployment that signs people in itself
 * (AUTH_DRIVER=builtin, docs/plain-postgres.md): a password is changed in place,
 * an authenticator app works from enrolment to login, and links that are mailed
 * open its own pages. Without a mail server, nothing is offered that needs one.
 * Run with
 *
 *   npm run test:e2e:pg-direct -- --auth=builtin
 *
 * which sets E2E_SMTP_PORT, where the API expects the mail server that is started
 * here, and at the end runs the one test for an API without one.
 */
import { createHmac } from "crypto";
import { test, expect, type Page } from "./fixtures";
import { completeOnboardingIfRequired } from "./onboarding";
import { ensureUser, usesBuiltinAuth } from "./users";
import { startSmtpSink } from "../backend/scripts/lib/smtp-sink.mjs";

const smtpPort = Number(process.env.E2E_SMTP_PORT ?? 0);

test.skip(!usesBuiltinAuth(), "This deployment signs in through Supabase Auth");
// Its own accounts: these tests end sessions that others would share.
test.use({ storageState: { cookies: [], origins: [] } });

async function logIn(page: Page, email: string, password: string) {
    await page.goto("/login");
    await page.fill("#email", email);
    await page.fill("#password", password);
    await page.click('button[type="submit"]');
}

/** What the authenticator app shows for the setup key. */
function authenticatorCode(secret: string): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bits = [...secret].map((letter) => alphabet.indexOf(letter).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const digest = createHmac("sha1", key).update(counter).digest();
    const code = digest.readUInt32BE(digest[digest.length - 1] & 15) & 0x7fffffff;
    return String(code % 1_000_000).padStart(6, "0");
}

async function enterCode(page: Page, secret: string) {
    const code = authenticatorCode(secret);
    for (const [index, digit] of [...code].entries()) {
        await page.getByLabel(`Verification code digit ${index + 1}`).fill(digit);
    }
    await page.getByRole("button", { name: "Verify", exact: true }).click();
}

test.describe("with a mail server", () => {
    test.skip(!smtpPort, "This run's API has no mail server");
    let mail: Awaited<ReturnType<typeof startSmtpSink>>;
    test.beforeAll(async () => {
        if (smtpPort) mail = await startSmtpSink({ port: smtpPort });
    });
    test.afterAll(() => mail?.close());
    /** Do something, and take the message that comes of it. */
    async function mailedBy(address: string, act: () => Promise<unknown>) {
        const after = mail.messages.length;
        await act();
        return mail.waitFor(address, "", { after });
    }

    test("someone signs up, opens the mailed link and chooses a password", async ({ page, browser }) => {
        const [email, password] = ["e2e-newcomer@mike.local", "E2eFirstPass1!"];
        const signUp = async () => {
            await page.goto("/login");
            await page.getByRole("link", { name: "Sign up" }).click();
            await page.waitForURL(/\/signup$/);
            await page.fill("#email", email);
            await page.getByRole("button", { name: "Sign up", exact: true }).click();
            await page.waitForURL(/\/signup\/check-email/);
        };
        const { link, text } = await mailedBy(email, signUp);
        expect(text).toContain("24 hours");
        await logIn(page, email, password);
        await expect(page.getByRole("alert").filter({ hasText: "The email or password is incorrect." })).toBeVisible();

        // On another device than the one that asked.
        const other = await browser.newPage({ storageState: undefined });
        const confirm = async () => {
            await other.goto(link!);
            await expect(other).toHaveURL(/\/signup\/password$/);
            await other.getByLabel("Password", { exact: true }).fill(password);
            await other.getByLabel("Confirm password").fill(password);
            await other.getByRole("button", { name: "Set password" }).click();
        };
        await confirm();
        await completeOnboardingIfRequired(other);
        await other.context().clearCookies();
        await confirm();
        await expect(other.getByRole("heading", { name: "Confirmation link unavailable" })).toBeVisible();
        await other.close();

        await logIn(page, email, password);
        await page.waitForURL(/\/assistant/);
        // Asking again says the same on the screen, and the rest to the mailbox.
        await page.context().clearCookies();
        expect((await mailedBy(email, signUp)).text).toContain("already");
    });

    test("a forgotten password is replaced through the mailbox, and ends every session", async ({ page, browser }) => {
        const [email, first, second] = ["e2e-forgetful@mike.local", "E2eFirstPass1!", "E2eSecondPass1!"];
        await ensureUser(email, first);
        const other = await browser.newPage({ storageState: undefined });
        await logIn(other, email, first);
        await completeOnboardingIfRequired(other);

        const { link } = await mailedBy(email, async () => {
            await page.goto("/login");
            await page.getByRole("link", { name: "Forgot password?" }).click();
            await page.waitForURL(/\/forgot-password$/);
            await page.fill("#email", email);
            await page.getByRole("button", { name: "Send reset link" }).click();
            await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
        });
        const choose = async () => {
            await page.goto(link!);
            await expect(page).toHaveURL(/\/reset-password$/);
            await page.getByLabel("New password", { exact: true }).fill(second);
            await page.getByLabel("Confirm new password").fill(second);
            await page.getByRole("button", { name: "Update password" }).click();
        };
        await choose();
        await expect(page.getByText("Password updated")).toBeVisible();
        await other.goto("/settings");
        await expect(other).toHaveURL(/\/login/);
        await other.close();
        await choose();
        await expect(page.getByRole("heading", { name: "Reset link unavailable" })).toBeVisible();

        await logIn(page, email, first);
        await expect(page.getByRole("alert").filter({ hasText: "The email or password is incorrect." })).toBeVisible();
        await logIn(page, email, second);
        await page.waitForURL(/\/assistant/);
    });

    test("an address changes when the link sent to the new one is confirmed", async ({ page }) => {
        const [email, next, password] = ["e2e-mover@mike.local", "e2e-moved@mike.local", "E2eFirstPass1!"];
        await ensureUser(email, password);
        await logIn(page, email, password);
        await completeOnboardingIfRequired(page);

        await page.goto("/settings/account");
        const save = page.getByRole("button", { name: "Save" });
        const { link } = await mailedBy(next, async () => {
            await page.getByLabel("Email address").fill(next);
            await page.getByLabel("Current password").fill("not the password");
            await save.last().click();
            await expect(page.getByText("Your current password is incorrect.")).toBeVisible();
            await page.getByLabel("Current password").fill(password);
            await save.last().click();
            await expect(page.getByText(`We sent a link to ${next}.`)).toBeVisible();
        });
        expect((await mail.waitFor(email)).token).toBeNull();

        await page.goto(link!);
        await expect(page).toHaveURL(/\/auth\/confirm-email$/);
        await expect(page.getByText(`Your account ${email} will use ${next} instead.`)).toBeVisible();
        await page.getByRole("button", { name: "Confirm email address" }).click();
        await expect(page.getByRole("heading", { name: "Email address changed" })).toBeVisible();
        await page.goto("/settings/account");
        await expect(page.getByLabel("Email address")).toHaveValue(next);

        await page.context().clearCookies();
        await logIn(page, next, password);
        await page.waitForURL(/\/assistant/);
    });
});

test("without a mail server, the screens offer only what works", async ({ page }) => {
    test.skip(!!smtpPort, "This run's API has a mail server");
    await ensureUser("e2e-unmailed@mike.local", "E2eFirstPass1!");
    await page.goto("/login");
    await expect(page.getByText("Ask the person who runs this Mike deployment")).toBeVisible();
    await expect(page.getByRole("link", { name: "Forgot password?" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Sign up" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Continue with/ })).toHaveCount(0);

    await page.goto("/signup");
    await expect(page.getByRole("heading", { name: "Accounts are created for you" })).toBeVisible();
    await expect(page.locator("#email")).toHaveCount(0);

    // Someone may still have the address.
    await page.goto("/forgot-password");
    await page.fill("#email", "e2e@mike.local");
    await page.click('button[type="submit"]');
    await expect(page.getByRole("alert").filter({ hasText: "This Mike deployment can't send email." })).toBeVisible();
    await expect(page.getByText("Check your email")).toHaveCount(0);

    await logIn(page, "e2e-unmailed@mike.local", "E2eFirstPass1!");
    await completeOnboardingIfRequired(page);
    await page.goto("/settings/account");
    await expect(page.getByLabel("Email address")).toBeDisabled();
    await expect(page.getByText("Ask the person who runs this Mike deployment to change your email address.")).toBeVisible();
});

test("a password is changed in place, and ends the other sessions", async ({ page, browser }) => {
    const email = "e2e-password@mike.local";
    await ensureUser(email, "E2eFirstPass1!");
    await logIn(page, email, "E2eFirstPass1!");
    await completeOnboardingIfRequired(page);
    const other = await browser.newPage({ storageState: undefined });
    await logIn(other, email, "E2eFirstPass1!");
    await other.waitForURL(/\/assistant/);

    await page.goto("/settings/security");
    await page.getByRole("button", { name: "Change password" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("New password", { exact: true }).fill("E2eSecondPass1!");
    await dialog.getByLabel("Confirm new password").fill("E2eSecondPass1!");
    // Being signed in is not enough: the session may be someone else's copy.
    await dialog.getByLabel("Current password").fill("not the password");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Your current password is incorrect.");
    await dialog.getByLabel("Current password").fill("E2eFirstPass1!");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByText("Password changed. Your other sessions were logged out.")).toBeVisible();

    await page.reload();
    await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();
    await other.goto("/settings");
    await expect(other).toHaveURL(/\/login/);
    await logIn(other, email, "E2eFirstPass1!");
    await expect(other.getByRole("alert").filter({ hasText: "The email or password is incorrect." })).toBeVisible();
    await logIn(other, email, "E2eSecondPass1!");
    await other.waitForURL(/\/assistant/);
    await other.close();
});

test("an authenticator app is set up, and asked for at login", async ({ page, browser }) => {
    // Codes are good once, so the login waits for the one after enrolment's.
    test.setTimeout(90_000);
    const [email, password] = ["e2e-authenticator@mike.local", "E2eFirstPass1!"];
    await ensureUser(email, password);
    await logIn(page, email, password);
    await completeOnboardingIfRequired(page);
    await page.goto("/settings/security");
    await page.getByRole("button", { name: "Set up" }).click();
    await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
    await page.getByLabel("Current password").fill(password);
    await page.getByRole("button", { name: "Continue" }).click();

    // The picture is drawn: a browser that refused it would have no size for it.
    const picture = page.getByAltText("MFA QR code");
    await expect(picture).toBeVisible();
    await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth)).toBeGreaterThan(0);
    const secret = (await page.getByText(/^[A-Z2-7]{32,}$/).textContent())!.trim();
    await enterCode(page, secret);
    const enrolledAt = Date.now();
    await expect(page.getByText("Sensitive actions are unlocked for this session.")).toBeVisible();
    await page.getByRole("switch", { name: "Login verification" }).click();
    await expect(page.getByRole("switch", { name: "Login verification" })).toBeChecked();

    const other = await browser.newPage({ storageState: undefined });
    await logIn(other, email, password);
    await other.waitForURL(/\/verify-mfa/);
    // No other page opens before the code is entered.
    await other.goto("/projects");
    await other.waitForURL(/\/verify-mfa/);
    await other.waitForTimeout(30_100 - (enrolledAt % 30_000));
    await enterCode(other, secret);
    await other.waitForURL(/\/(projects|assistant)/);
    await other.close();
});
