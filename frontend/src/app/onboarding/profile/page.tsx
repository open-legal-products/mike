"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { OnboardingShell } from "@/app/components/auth/OnboardingShell";
import { authInputUIClassName, InputUI, PillButtonUI } from "@mike/ui";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { updateUserProfile } from "@/app/lib/mikeApi";
import { FieldLabel } from "@/app/components/ui/form-field";
import { describeError } from "@/app/lib/userFacingError";
import { useInvitationsStep } from "@/app/components/sharing";
import { onboardingStepLabel } from "@/app/onboarding/stepLabel";
import { DESKTOP } from "@/app/lib/target";

export default function OnboardingProfilePage() {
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
        <ProfileDetailsForm
            key={user.id}
            userId={user.id}
            initialName={profile.displayName ?? ""}
            initialOrganisation={profile.organisation ?? ""}
        />
    );
}

function ProfileDetailsForm({
    userId,
    initialName,
    initialOrganisation,
}: {
    userId: string;
    initialName: string;
    initialOrganisation: string;
}) {
    const router = useRouter();
    // Asked here, on the first step, so every step's count is right.
    const { stepCount } = useInvitationsStep(userId);
    const { reloadProfile } = useUserProfile();
    const [name, setName] = useState(initialName);
    const [organisation, setOrganisation] = useState(initialOrganisation);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (submitting) return;
        const displayName = name.trim();

        setSubmitting(true);
        setError(null);
        try {
            await updateUserProfile({
                displayName: displayName || null,
                // The desktop app does not ask for one.
                ...(DESKTOP
                    ? {}
                    : { organisation: organisation.trim() || null }),
            });
            await reloadProfile();
            router.push("/onboarding/practice");
        } catch (submitError) {
            setError(
                describeError(submitError, {
                    action: "save your details",
                    fallback: "Unable to save your details. Try again.",
                }).message,
            );
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <OnboardingShell
            step={onboardingStepLabel(1, stepCount)}
            title="Tell us about you"
            description="Add the details we should use across Mike."
        >
            <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                    <FieldLabel htmlFor="name">
                        Name
                    </FieldLabel>
                    <InputUI
                        id="name"
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                        maxLength={200}
                        autoComplete="name"
                        className={`w-full ${authInputUIClassName}`}
                    />
                </div>

                {DESKTOP ? null : (
                    <div>
                        <FieldLabel htmlFor="organisation">
                            Organisation
                        </FieldLabel>
                        <InputUI
                            id="organisation"
                            value={organisation}
                            onChange={(event) =>
                                setOrganisation(event.target.value)
                            }
                            maxLength={200}
                            autoComplete="organization"
                            className={`w-full ${authInputUIClassName}`}
                        />
                    </div>
                )}

                {error && (
                    <div
                        className="rounded bg-red-50 p-3 text-sm text-red-600"
                        role="alert"
                    >
                        {error}
                    </div>
                )}

                <div className="pt-2">
                    <PillButtonUI
                        type="submit"
                        tone="black"
                        size="normal"
                        disabled={submitting}
                        className="w-full"
                    >
                        {submitting ? "Saving..." : "Continue"}
                    </PillButtonUI>
                </div>
            </form>
        </OnboardingShell>
    );
}
