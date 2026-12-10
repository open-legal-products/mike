"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { ByokProviderModal } from "@/app/components/settings/ByokProviderModal";
import { ConnectorCard } from "@/app/components/settings/ConnectorCard";
import {
    MODEL_API_KEY_FIELDS,
    ModelProviderIcon,
    type ModelApiKeyField,
} from "@/app/components/settings/modelProviders";
import {
    authInputUIClassName,
    Dropdown,
    DropdownContent,
    DropdownItem,
    DropdownTrigger,
    PillButtonUI,
    ToggleSwitchUI,
} from "@mike/ui";
import { WarningPopup } from "@/app/components/popups/WarningPopup";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { FieldLabel } from "@/app/components/ui/form-field";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { type ApiKeyProvider } from "@/app/lib/mikeApi";
import { isProviderOffered } from "@/app/lib/offeredProviders";
import { reportFault } from "@/app/lib/userFacingError";

/**
 * A provider is listed as saved once the user has saved their own key for it. It
 * stays there while switched off, so the switch does not move under the
 * pointer and the provider can be switched back on.
 */
const PROVIDER_SECTIONS = [
    {
        id: "active",
        active: true,
        title: "Saved Providers",
        empty: "No saved providers yet. Add an API key to one of the providers below.",
    },
    {
        id: "available",
        active: false,
        title: "Available Providers",
        empty: "Every provider has a key saved.",
    },
] as const;

/**
 * The caller's own model provider keys: the Saved and Available providers,
 * the provider dialog and its on/off switches. Rendered by Settings →
 * API Keys and by the last onboarding step, so a key saved in
 * either place goes through the same checks.
 */
export function PersonalProviderKeys({
    intro = null,
    variant = "page",
}: {
    /** A sentence above the grids, where the page needs one. */
    intro?: ReactNode;
    /**
     * "page" is the two grids on the settings page. "step" is the list as
     * fields of a form card (the last onboarding step): the providers still
     * to add are a dropdown instead of a grid, and the saved ones are rows
     * above it once there are any. Both open the same dialog.
     */
    variant?: "page" | "step";
}) {
    const { profile, loading, offeredProviders, updateApiKeyEnabled } =
        useUserProfile();
    const addMenuId = useId();
    const savedLabelId = useId();
    const [busyProvider, setBusyProvider] = useState<ApiKeyProvider | null>(null);
    const [toggleError, setToggleError] = useState<string | null>(null);
    const [selectedProvider, setSelectedProvider] = useState<string | null>(
        null,
    );
    const selected = MODEL_API_KEY_FIELDS.find(
        (field) => field.provider === selectedProvider,
    );

    async function toggleProvider(provider: ApiKeyProvider, enabled: boolean) {
        setBusyProvider(provider);
        setToggleError(null);
        try {
            const saved = await updateApiKeyEnabled(provider, enabled);
            if (!saved) setToggleError("The provider could not be updated. Please try again.");
        } catch (error) {
            // The message is fixed; the report keeps the fault's identity.
            reportFault(error, { operation: "settings.keys" });
            setToggleError("The provider could not be updated. Please try again.");
        } finally {
            setBusyProvider(null);
        }
    }

    const renderToggle = (field: ModelApiKeyField, label: string) => (
        <ToggleSwitchUI
            checked={profile?.apiKeys[field.provider]?.enabled !== false}
            disabled={busyProvider !== null}
            aria-busy={busyProvider === field.provider}
            aria-label={label}
            onCheckedChange={(enabled) =>
                void toggleProvider(field.provider, enabled)
            }
        />
    );

    const renderCard = (field: ModelApiKeyField) => {
        const hasSavedKey =
            profile?.apiKeys[field.provider]?.source === "user";
        const blocked = loading || busyProvider === field.provider;
        const open = () => {
            if (!blocked) setSelectedProvider(field.provider);
        };
        return (
            <ConnectorCard
                key={field.provider}
                kind="provider"
                name={field.name}
                icon={<ModelProviderIcon field={field} loading={loading} />}
                // Like connectors: a saved provider opens from anywhere on
                // its card, an available one only from its Add button.
                onOpen={hasSavedKey ? open : undefined}
                action={
                    hasSavedKey ? (
                        renderToggle(field, `${field.name} provider`)
                    ) : (
                        <PillButtonUI
                            tone="blue"
                            size="sm"
                            disabled={blocked}
                            aria-label={`Add ${field.name}`}
                            aria-haspopup="dialog"
                            onClick={open}
                        >
                            Add
                        </PillButtonUI>
                    )
                }
            />
        );
    };

    // A provider picked from the "Add a provider" menu opens its dialog while
    // the menu is still closing. The menu would then hand focus back to its
    // button, behind the open dialog, so that hand-back is skipped for a
    // pick and made when the dialog closes instead. A menu closed without a
    // pick still returns focus to its button itself.
    const addButtonRef = useRef<HTMLButtonElement | null>(null);
    const pickedFromMenu = useRef(false);
    const returnFocusToMenu = useRef(false);
    useEffect(() => {
        if (selectedProvider !== null || !returnFocusToMenu.current) return;
        returnFocusToMenu.current = false;
        addButtonRef.current?.focus();
    }, [selectedProvider]);

    const dialogs = (
        <>
            <ByokProviderModal
                provider={selected ?? null}
                enabledToggle={
                    selected &&
                    profile?.apiKeys[selected.provider]?.source === "user"
                        ? renderToggle(selected, `Use ${selected.name}`)
                        : undefined
                }
                onClose={() => setSelectedProvider(null)}
            />
            <WarningPopup
                open={toggleError !== null}
                title="Provider update failed"
                message={toggleError}
                onClose={() => setToggleError(null)}
            />
        </>
    );

    if (variant === "step") {
        const offered = MODEL_API_KEY_FIELDS.filter((field) =>
            isProviderOffered(field.provider, offeredProviders),
        );
        // While the profile loads, which providers are saved is not known
        // yet: none is listed as saved, and the menu waits.
        const isSaved = (field: ModelApiKeyField) =>
            !loading && profile?.apiKeys[field.provider]?.source === "user";
        const saved = offered.filter(isSaved);
        const available = offered.filter((field) => !isSaved(field));
        return (
            <div className="space-y-4">
                {saved.length > 0 && (
                    <section aria-labelledby={savedLabelId}>
                        <FieldLabel as="p" id={savedLabelId}>
                            Saved providers
                        </FieldLabel>
                        {/* Rows, not cards: the step is already one card. */}
                        <ul className="space-y-1">
                            {saved.map((field) => (
                                <li
                                    key={field.provider}
                                    className="flex items-center gap-3"
                                >
                                    <button
                                        type="button"
                                        disabled={
                                            busyProvider === field.provider
                                        }
                                        aria-label={`Manage ${field.name}`}
                                        aria-haspopup="dialog"
                                        onClick={() =>
                                            setSelectedProvider(field.provider)
                                        }
                                        className="-ml-2 flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-gray-700 transition-colors hover:bg-gray-100 hover:text-gray-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed"
                                    >
                                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                            <ModelProviderIcon
                                                field={field}
                                                size="sm"
                                            />
                                        </span>
                                        <span className="min-w-0 break-words">
                                            {field.name}
                                        </span>
                                    </button>
                                    <span className="flex shrink-0">
                                        {renderToggle(
                                            field,
                                            `${field.name} provider`,
                                        )}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                <div>
                    <FieldLabel htmlFor={addMenuId}>Add a provider</FieldLabel>
                    {available.length === 0 ? (
                        <SettingsDescription>
                            Every provider has a key saved.
                        </SettingsDescription>
                    ) : (
                        <Dropdown>
                            <DropdownTrigger asChild>
                                <button
                                    ref={addButtonRef}
                                    id={addMenuId}
                                    type="button"
                                    disabled={loading}
                                    className={`flex h-9 w-full items-center justify-between text-left text-sm text-gray-400 outline-none disabled:cursor-not-allowed disabled:opacity-60 ${authInputUIClassName}`}
                                >
                                    <span className="truncate">
                                        Select a provider
                                    </span>
                                    <ChevronDown
                                        aria-hidden="true"
                                        className="h-4 w-4 shrink-0 text-gray-400"
                                    />
                                </button>
                            </DropdownTrigger>
                            <DropdownContent
                                align="start"
                                sideOffset={6}
                                className="max-h-72 w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
                                onCloseAutoFocus={(event) => {
                                    if (!pickedFromMenu.current) return;
                                    pickedFromMenu.current = false;
                                    event.preventDefault();
                                }}
                            >
                                {available.map((field) => (
                                    <DropdownItem
                                        key={field.provider}
                                        onSelect={() => {
                                            pickedFromMenu.current = true;
                                            returnFocusToMenu.current = true;
                                            setSelectedProvider(field.provider);
                                        }}
                                    >
                                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                                            <ModelProviderIcon
                                                field={field}
                                                size="sm"
                                            />
                                        </span>
                                        <span className="min-w-0 truncate">
                                            {field.name}
                                        </span>
                                    </DropdownItem>
                                ))}
                            </DropdownContent>
                        </Dropdown>
                    )}
                </div>
                {dialogs}
            </div>
        );
    }

    return (
        <div className="@container space-y-8">
            {intro}
            {PROVIDER_SECTIONS.map((section) => {
                // While the profile loads, which providers are active is not
                // known yet: every card waits in the second section.
                const fields = MODEL_API_KEY_FIELDS.filter(
                    (field) =>
                        isProviderOffered(field.provider, offeredProviders) &&
                        (!loading &&
                            profile?.apiKeys[field.provider]?.source ===
                                "user") === section.active,
                );
                const headingId = `byok-${section.id}-providers`;
                return (
                    <section
                        key={section.id}
                        aria-labelledby={headingId}
                        className="space-y-3"
                    >
                        <SettingsHeading id={headingId}>
                            {section.title}
                        </SettingsHeading>
                        {loading && section.active ? (
                            <span className="block h-5 w-56 max-w-full animate-pulse rounded bg-gray-200" />
                        ) : fields.length === 0 ? (
                            <SettingsDescription>
                                {section.empty}
                            </SettingsDescription>
                        ) : (
                            <div
                                className="grid grid-cols-1 gap-3 @min-[32rem]:grid-cols-2"
                                aria-busy={loading}
                            >
                                {fields.map(renderCard)}
                            </div>
                        )}
                    </section>
                );
            })}
            {dialogs}
        </div>
    );
}
