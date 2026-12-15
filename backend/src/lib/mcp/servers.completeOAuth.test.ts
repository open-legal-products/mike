import { expect, it, vi } from "vitest";

const { completeAuthorization } = vi.hoisted(() => ({
    completeAuthorization: vi.fn(),
}));

vi.mock("./oauth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./oauth")>()),
    completeMcpConnectorOAuthAuthorization: completeAuthorization,
}));

import { completeUserMcpConnectorOAuth } from "./servers";
import type { Db } from "./types";

// Every argument is a string, so the compiler cannot tell the completing
// user from the state or the code. The route tests replace this wrapper,
// so the order is pinned here.
it("hands the completing user, state and code to the completion in that order", async () => {
    const db = {} as Db;
    completeAuthorization.mockRejectedValue(new Error("stop before the tool refresh"));

    await expect(
        completeUserMcpConnectorOAuth("completing-user", "the-state", "the-code", db),
    ).rejects.toThrow("stop before the tool refresh");

    expect(completeAuthorization).toHaveBeenCalledExactlyOnceWith(
        "completing-user",
        "the-state",
        "the-code",
        db,
    );
});
