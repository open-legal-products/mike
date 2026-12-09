"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { OnboardingShell } from "@/app/components/auth/OnboardingShell";
import {
    PersonalisationFields,
    personalisationInitialValues,
    usePersonalisationFields,
} from "@/app/components/settings/PersonalisationFields";
import { PillButtonUI } from "@mike/ui";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { onboardingStepLabel, useInvitationsStep } from "@/app/onboarding/invitationsStep";

export default function OnboardingPracticePage() {
    const router = useRouter();
    const { user, authLoading } = useAuth();
    const { profile, loading } = useUserProfile();

    useEffect(() => {
        if (!authLoading && !user) router.replace("/login");
    }, [authLoading, router, user]);

    if (authLoading || loading || !user || !profile) {
        return <FullScreenLoader />;
    }

    return (
        <PracticeDetailsForm
            key={user.id}
            userId={user.id}
            initial={personalisationInitialValues(profile)}
        />
    );
}

function PracticeDetailsForm({
    userId,
    initial,
}: {
    userId: string;
    initial: ReturnType<typeof personalisationInitialValues>;
}) {
    const router = useRouter();
    const { updatePersonalisation } = useUserProfile();
    const form = usePersonalisationFields(initial);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // The invitations step is skipped when there are none to answer.
    const { stepCount, invitationsStepOr } = useInvitationsStep(userId);
    const goToNextStep = async () =>
        router.push(await invitationsStepOr("/onboarding/models"));

    const savePracticeDetails = async (
        details: Parameters<typeof updatePersonalisation>[0],
    ) => {
        if (submitting) return;
        setSubmitting(true);
        setError(null);
        const saved = await updatePersonalisation(details);
        if (saved) {
            await goToNextStep();
        } else {
            // `updatePersonalisation` already raised the notice with the
            // sentence, Retry and support; an inline line would repeat it.
            setSubmitting(false);
        }
    };

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (form.validationError) {
            setError(form.validationError);
            return;
        }

        await savePracticeDetails({
            ...(form.details.jurisdiction
                ? { jurisdiction: form.details.jurisdiction }
                : {}),
            ...(form.details.practiceSetting
                ? { practiceSetting: form.details.practiceSetting }
                : {}),
            ...(form.details.professionalTitle
                ? { professionalTitle: form.details.professionalTitle }
                : {}),
            ...(form.details.practiceAreas?.length
                ? { practiceAreas: form.details.practiceAreas }
                : {}),
        });
    };

    return (
        <OnboardingShell
            step={onboardingStepLabel(2, stepCount)}
            title="Your legal practice"
            description="Optionally add your professional setting, primary jurisdiction, and the areas you work in."
        >
            <form onSubmit={handleSubmit}>
                <PersonalisationFields
                    form={form}
                    order={[
                        "jurisdiction",
                        "professionalTitle",
                        "practiceSetting",
                        "practiceAreas",
                    ]}
                    className="space-y-4"
                />

                {error && (
                    <div
                        className="mt-4 rounded bg-red-50 p-3 text-sm text-red-600"
                        role="alert"
                    >
                        {error}
                    </div>
                )}

                <div className="flex items-center justify-between gap-3 pt-6">
                    <PillButtonUI
                        type="button"
                        tone="white"
                        size="normal"
                        disabled={submitting}
                        onClick={() => router.push("/onboarding/profile")}
                    >
                        Back
                    </PillButtonUI>
                    <div className="flex items-center gap-4">
                        <button
                            type="button"
                            disabled={submitting}
                            onClick={() => {
                                setSubmitting(true);
                                void goToNextStep();
                            }}
                            className="text-sm font-medium text-gray-500 transition-colors hover:text-gray-950 disabled:cursor-not-allowed disabled:text-gray-300"
                        >
                            Skip
                        </button>
                        <PillButtonUI
                            type="submit"
                            tone="black"
                            size="normal"
                            disabled={submitting}
                        >
                            {submitting ? "Saving..." : "Continue"}
                        </PillButtonUI>
                    </div>
                </div>
            </form>
        </OnboardingShell>
    );
}
