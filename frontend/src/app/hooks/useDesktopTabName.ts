import { useEffect } from "react";
import { offerDesktopTabName } from "@/app/lib/desktopTab";

/**
 * Names the desktop app's tab after what this page shows, such as a project.
 * Pass nothing until the name is known, and a higher `specificity` from a
 * page inside another, such as a review in a project. In a browser it does
 * nothing anyone sees.
 */
export function useDesktopTabName(name: string | null | undefined, specificity = 0) {
    useEffect(() => {
        if (!name) return;
        return offerDesktopTabName(name, specificity);
    }, [name, specificity]);
}
