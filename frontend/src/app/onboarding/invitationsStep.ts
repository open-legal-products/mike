"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { listMyOrgInvitations } from "@/app/lib/mikeApi";

export const INVITATIONS_STEP_PATH = "/onboarding/invitations";

const STORAGE_PREFIX = "mike.onboardingInvitationsStep.";
const SHOWN = "shown";
const SKIPPED = "skipped";

/**
 * Whether this run of onboarding has an invitations step: only for someone
 * with invitations to answer when it was first asked. The answer is kept for
 * the person in this tab's session storage, so the step count on every step
 * and the way between the steps agree, even after a reload or once the
 * invitations have been answered. A failed lookup is not kept, and counts as
 * a step to show: the step says it could not load them and offers a retry.
 */
function readAnswer(userId: string): boolean | null {
    try {
        const stored = window.sessionStorage.getItem(STORAGE_PREFIX + userId);
        return stored === SHOWN ? true : stored === SKIPPED ? false : null;
    } catch {
        return null;
    }
}

function storeAnswer(userId: string, hasStep: boolean) {
    try {
        window.sessionStorage.setItem(
            STORAGE_PREFIX + userId,
            hasStep ? SHOWN : SKIPPED,
        );
    } catch {
        // Storage unavailable: the next step asks again.
    }
}

const pending = new Map<string, Promise<boolean>>();

function hasInvitationsStep(userId: string): Promise<boolean> {
    const known = readAnswer(userId);
    if (known !== null) return Promise.resolve(known);
    const inFlight = pending.get(userId);
    if (inFlight) return inFlight;
    const answer = listMyOrgInvitations().then(
        (invitations) => {
            const hasStep = invitations.length > 0;
            storeAnswer(userId, hasStep);
            return hasStep;
        },
        () => true,
    );
    pending.set(userId, answer);
    void answer.finally(() => {
        if (pending.get(userId) === answer) pending.delete(userId);
    });
    return answer;
}

/**
 * Records that the invitations step is part of this run, for the person who
 * has reached it: the steps after it then count it and lead back to it.
 */
export function rememberInvitationsStep(userId: string) {
    storeAnswer(userId, true);
}

/** For tests: forget every answer. */
export function resetInvitationsStepForTests() {
    pending.clear();
    try {
        for (const key of Object.keys(window.sessionStorage)) {
            if (key.startsWith(STORAGE_PREFIX)) {
                window.sessionStorage.removeItem(key);
            }
        }
    } catch {
        // Nothing stored.
    }
}

/**
 * The onboarding steps' count and the invitations step's place among them.
 * `stepCount` is null until the answer is known (on the first step, for a
 * moment); `invitationsStepOr(skipTo)` resolves to the invitations step, or
 * to `skipTo` when there is none. It resolves to null when the person left
 * the step that asked while the answer was on its way: the router's `push`
 * outlives the page, so a late answer would otherwise take them forward
 * again from wherever they went.
 */
export function useInvitationsStep(userId: string) {
    const [hasStep, setHasStep] = useState<boolean | null>(() =>
        typeof window === "undefined" ? null : readAnswer(userId),
    );
    useEffect(() => {
        let live = true;
        void hasInvitationsStep(userId).then((answer) => {
            if (live) setHasStep(answer);
        });
        return () => {
            live = false;
        };
    }, [userId]);
    // This showing of the step: gone once the step is left, and another one
    // if the person comes back to it.
    const visit = useRef<object | null>(null);
    useEffect(() => {
        const current = {};
        visit.current = current;
        return () => {
            if (visit.current === current) visit.current = null;
        };
    }, []);
    const invitationsStepOr = useCallback(
        async (skipTo: string): Promise<string | null> => {
            const asked = visit.current;
            const hasStep = await hasInvitationsStep(userId);
            if (asked === null || visit.current !== asked) return null;
            return hasStep ? INVITATIONS_STEP_PATH : skipTo;
        },
        [userId],
    );
    return {
        stepCount: hasStep === null ? null : hasStep ? 4 : 3,
        invitationsStepOr,
    };
}

/**
 * "Step 2 of 4"; null while the count is not known, which the shell shows as
 * an empty line of the same height.
 */
export function onboardingStepLabel(
    step: number,
    count: number | null,
): string | null {
    return count === null ? null : `Step ${step} of ${count}`;
}
