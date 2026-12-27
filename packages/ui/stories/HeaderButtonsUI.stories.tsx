import { Plus, Search, Settings } from "lucide-react";
import {
    HeaderButtonUI,
    HeaderButtonsUI,
} from "../src/HeaderButtonsUI";

const meta = { title: "Shared UI / HeaderButtons" };
export default meta;

export const Actions = () => (
    <HeaderButtonsUI>
        <HeaderButtonUI aria-label="New">
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">New</span>
        </HeaderButtonUI>
        <HeaderButtonUI aria-label="Search">
            <Search aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Search</span>
        </HeaderButtonUI>
        <HeaderButtonUI iconOnly aria-label="Settings">
            <Settings aria-hidden="true" className="h-3.5 w-3.5" />
        </HeaderButtonUI>
    </HeaderButtonsUI>
);

/** Scroll the text under the buttons to see the glass blur and bend it. */
export const OverContent = () => (
    <div className="relative h-48 w-80">
        <div className="absolute right-3 top-3 z-10">
            <HeaderButtonsUI>
                <HeaderButtonUI iconOnly aria-label="New">
                    <Plus aria-hidden="true" className="h-4 w-4" />
                </HeaderButtonUI>
                <HeaderButtonUI iconOnly aria-label="Search">
                    <Search aria-hidden="true" className="h-4 w-4" />
                </HeaderButtonUI>
            </HeaderButtonsUI>
        </div>
        <div className="h-full overflow-y-auto font-serif">
            {Array.from({ length: 12 }, (_, index) => (
                <p key={index} className="mb-2">
                    Claims must be notified within 18 months of completion, or
                    seven years for tax claims.
                </p>
            ))}
        </div>
    </div>
);

export const Disabled = () => (
    <HeaderButtonsUI>
        <HeaderButtonUI aria-label="New" disabled>
            <Plus aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">New</span>
        </HeaderButtonUI>
    </HeaderButtonsUI>
);
