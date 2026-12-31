"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { DESKTOP } from "@/app/lib/target";

export function OnboardingGate({ children }: { children: ReactNode }) {
    const pathname = usePathname();
    const router = useRouter();
    const { user } = useAuth();
    const { profile, loading } = useUserProfile();
    const isOnboardingRoute = pathname.startsWith("/onboarding");
    // Credential pages must stay reachable even when onboarding is
    // incomplete: a recovery or sign-up confirmation link logs the user in,
    // and bouncing them to onboarding here would take them away before they
    // can set a password (they'd have an account with no password they know).
    const isAuthTransitionRoute =
        pathname === "/login" ||
        pathname === "/login/sso" ||
        pathname === "/signup" ||
        pathname === "/signup/check-email" ||
        pathname === "/signup/password" ||
        pathname === "/setup" ||
        pathname === "/auth/callback" ||
        pathname === "/auth/confirm-email" ||
        pathname === "/forgot-password" ||
        pathname === "/reset-password" ||
        pathname === "/verify-mfa";
    const needsOnboarding = profile?.onboardingComplete === false;

    // Confirmed by email but left /signup/password without choosing one:
    // nothing else is reachable until the account has a password.
    // The desktop app has no passwords and no page to choose one on.
    const needsPassword =
        !DESKTOP && user?.passwordPending === true && !isAuthTransitionRoute;

    useEffect(() => {
        if (needsPassword) {
            router.replace("/signup/password");
            return;
        }
        if (!user || loading || !profile) return;

        if (needsOnboarding && !isOnboardingRoute && !isAuthTransitionRoute) {
            router.replace("/onboarding/profile");
            return;
        }
        if (!needsOnboarding && isOnboardingRoute) {
            router.replace("/assistant");
        }
    }, [
        isOnboardingRoute,
        isAuthTransitionRoute,
        loading,
        needsOnboarding,
        needsPassword,
        profile,
        router,
        user,
    ]);

    if (!user) return <>{children}</>;
    if (needsPassword) return <FullScreenLoader />;
    if (loading || !profile) return <FullScreenLoader />;
    if (needsOnboarding && !isOnboardingRoute && !isAuthTransitionRoute) {
        return <FullScreenLoader />;
    }
    if (!needsOnboarding && isOnboardingRoute) return <FullScreenLoader />;

    return <>{children}</>;
}
