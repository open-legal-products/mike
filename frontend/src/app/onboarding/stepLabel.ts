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
