"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import {
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import {
  authInputUIClassName,
  InputUI,
  TextButtonUI,
  Dropdown,
  DropdownCheckboxItem,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownRadioGroup,
  DropdownRadioItem,
  DropdownTrigger,
} from "@mike/ui";
import { FieldLabel } from "@/app/components/ui/form-field";
import { cn } from "@/app/lib/utils";
import type { PersonalisationDetails } from "@/app/lib/mikeApi";
import {
  COUNTRY_OPTIONS,
  MAX_PRACTICE_AREAS,
  OTHER_JURISDICTION_OPTION,
  PRACTICE_AREA_OPTIONS,
  PRACTICE_SETTING_OPTIONS,
  PROFESSIONAL_TITLE_OPTIONS,
  type PracticeSetting,
  type ProfessionalTitle,
} from "@/app/onboarding/options";

const COMMON_PRACTICE_AREAS = PRACTICE_AREA_OPTIONS.filter(
  (area) => area !== "Other",
);
const NOT_SET_OPTION = "__not_set__";

/**
 * Stored practice areas as the field holds them: a listed area in the list's
 * own spelling, whatever capitals it was stored with, and every area once.
 * A stored "litigation" is then the ticked Litigation, not a typed area
 * beside it that typing "Litigation" again would double.
 */
function splitPracticeAreas(areas: readonly string[]) {
  const listed: string[] = [];
  const other: string[] = [];
  for (const stored of areas) {
    const area = stored.trim();
    if (!area) continue;
    const same = (candidate: string) =>
      candidate.toLowerCase() === area.toLowerCase();
    const common = COMMON_PRACTICE_AREAS.find(same);
    if (common) {
      if (!listed.includes(common)) listed.push(common);
    } else if (!other.some(same)) {
      other.push(area);
    }
  }
  return { listed, other };
}

export type PersonalisationField =
  | "professionalTitle"
  | "practiceSetting"
  | "jurisdiction"
  | "practiceAreas";

export type PersonalisationFieldGroup =
  "professionalTitle" | "practiceSetting" | "jurisdiction" | "practiceAreas";

export interface PersonalisationInitialValues {
  jurisdiction: string;
  practiceSetting: PracticeSetting | null;
  professionalTitle: ProfessionalTitle | null;
  practiceAreas: string[];
}

export function personalisationInitialValues(profile: {
  jurisdiction: string | null;
  practiceSetting: PracticeSetting | null;
  professionalTitle: ProfessionalTitle | null;
  practiceAreas: string[];
}): PersonalisationInitialValues {
  return {
    jurisdiction: profile.jurisdiction ?? "",
    practiceSetting: profile.practiceSetting ?? null,
    professionalTitle: profile.professionalTitle ?? null,
    practiceAreas: profile.practiceAreas,
  };
}

export function usePersonalisationFields(
  initial: PersonalisationInitialValues,
  onFieldChange?: (field: PersonalisationField) => void,
) {
  const [initialAreas] = useState(() =>
    splitPracticeAreas(initial.practiceAreas),
  );
  // A listed country, or one the person typed under Other.
  const [jurisdiction, setJurisdictionState] = useState(initial.jurisdiction);
  const [practiceSetting, setPracticeSettingState] =
    useState<PracticeSetting | null>(initial.practiceSetting);
  const [professionalTitle, setProfessionalTitleState] =
    useState<ProfessionalTitle | null>(initial.professionalTitle);
  const [selectedAreas, setSelectedAreas] = useState(initialAreas.listed);
  // The areas the person typed under Other.
  const [otherAreas, setOtherAreas] = useState(initialAreas.other);

  const practiceAreas = useMemo(
    () => [...selectedAreas, ...otherAreas],
    [otherAreas, selectedAreas],
  );
  const details = useMemo<PersonalisationDetails>(
    () => ({
      jurisdiction: jurisdiction || null,
      practiceSetting,
      professionalTitle,
      practiceAreas,
    }),
    [jurisdiction, practiceAreas, practiceSetting, professionalTitle],
  );

  const changed = (field: PersonalisationField) => onFieldChange?.(field);
  // Listed and typed areas count together: the server refuses a longer list
  // whole, and with it every later save that resends the list.
  const areasFull = practiceAreas.length >= MAX_PRACTICE_AREAS;

  return {
    jurisdiction,
    practiceSetting,
    professionalTitle,
    selectedAreas,
    otherAreas,
    practiceAreas,
    /** No further area can be chosen until one is removed. */
    areasFull,
    details,
    /**
     * A listed country (one typed under Other is matched to it, whatever
     * its capitals), one typed under Other, or "" for not set.
     */
    setJurisdiction(value: string) {
      const typed = value.trim();
      setJurisdictionState(
        COUNTRY_OPTIONS.find(
          (country) => country.toLowerCase() === typed.toLowerCase(),
        ) ?? typed,
      );
      changed("jurisdiction");
    },
    setPracticeSetting(value: PracticeSetting | null) {
      setPracticeSettingState(value);
      changed("practiceSetting");
    },
    setProfessionalTitle(value: ProfessionalTitle | null) {
      setProfessionalTitleState(value);
      changed("professionalTitle");
    },
    toggleArea(area: string) {
      if (areasFull && !selectedAreas.includes(area)) return;
      setSelectedAreas((current) =>
        current.includes(area)
          ? current.filter((item) => item !== area)
          : [...current, area],
      );
      changed("practiceAreas");
    },
    /**
     * Adds an area typed under Other. One already in the list is ticked
     * instead of added twice, whatever its capitals; one already chosen, or
     * one past the most a profile holds, changes nothing.
     */
    addOtherArea(value: string) {
      const area = value.trim();
      if (!area) return;
      const same = (candidate: string) =>
        candidate.toLowerCase() === area.toLowerCase();
      const listed = COMMON_PRACTICE_AREAS.find(same);
      const chosen = listed
        ? selectedAreas.includes(listed)
        : otherAreas.some(same);
      if (chosen || areasFull) return;
      if (listed) {
        setSelectedAreas((current) =>
          current.includes(listed) ? current : [...current, listed],
        );
      } else {
        setOtherAreas((current) =>
          current.some(same) ? current : [...current, area],
        );
      }
      changed("practiceAreas");
    },
    removeOtherArea(area: string) {
      setOtherAreas((current) => current.filter((item) => item !== area));
      changed("practiceAreas");
    },
  };
}

export type PersonalisationFieldsState = ReturnType<
  typeof usePersonalisationFields
>;

export function PersonalisationFields({
  form,
  order = [
    "professionalTitle",
    "practiceSetting",
    "jurisdiction",
    "practiceAreas",
  ],
  statusFor,
  practiceAreasAriaLabel,
  className,
  renderGroup,
}: {
  form: PersonalisationFieldsState;
  order?: readonly PersonalisationFieldGroup[];
  statusFor?: (field: PersonalisationField) => string | null;
  practiceAreasAriaLabel?: string;
  className?: string;
  renderGroup?: (
    group: PersonalisationFieldGroup,
    content: ReactNode,
  ) => ReactNode;
}) {
  const groups: Record<PersonalisationFieldGroup, ReactNode> = {
    professionalTitle: (
      <ProfileDropdown
        id="professional-title"
        label="Title"
        status={statusFor?.("professionalTitle")}
        value={form.professionalTitle}
        placeholder="Select a title"
        options={PROFESSIONAL_TITLE_OPTIONS.map((title) => ({
          value: title,
          label: title,
        }))}
        onChange={(value) =>
          form.setProfessionalTitle(value ? (value as ProfessionalTitle) : null)
        }
      />
    ),
    practiceSetting: (
      <ProfileDropdown
        id="practice-setting"
        label="Professional setting"
        status={statusFor?.("practiceSetting")}
        value={form.practiceSetting}
        placeholder="Select a professional setting"
        options={PRACTICE_SETTING_OPTIONS}
        onChange={(value) =>
          form.setPracticeSetting(value ? (value as PracticeSetting) : null)
        }
      />
    ),
    jurisdiction: (
      <JurisdictionDropdown
        jurisdiction={form.jurisdiction}
        status={statusFor?.("jurisdiction")}
        onChange={form.setJurisdiction}
      />
    ),
    practiceAreas: (
      <div>
        <FieldLabelRow
          label="Practice areas"
          status={statusFor?.("practiceAreas")}
        />
        <PracticeAreasDropdown
          form={form}
          ariaLabel={practiceAreasAriaLabel}
        />
      </div>
    ),
  };

  return (
    <div className={className}>
      {order.map((group) => (
        <Fragment key={group}>
          {renderGroup ? (
            renderGroup(group, groups[group])
          ) : (
            <div>{groups[group]}</div>
          )}
        </Fragment>
      ))}
    </div>
  );
}

function ProfileDropdown({
  id,
  label,
  status,
  value,
  placeholder,
  options,
  onChange,
}: {
  id: string;
  label: string;
  status?: string | null;
  value: string | null;
  placeholder: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div>
      <FieldLabelRow label={label} htmlFor={id} status={status} />
      <Dropdown>
        <DropdownTrigger asChild>
          <button
            id={id}
            type="button"
            aria-label={label}
            className={cn(
              "flex h-9 w-full items-center justify-between text-left text-sm outline-none",
              authInputUIClassName,
              !value && "text-gray-400",
            )}
          >
            <span className="truncate">
              {options.find((option) => option.value === value)?.label ??
                placeholder}
            </span>
            <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" />
          </button>
        </DropdownTrigger>
        <DropdownContent
          align="start"
          sideOffset={6}
          className="w-[var(--radix-dropdown-menu-trigger-width)]"
        >
          <DropdownRadioGroup
            value={value ?? ""}
            onValueChange={(nextValue) =>
              onChange(nextValue === NOT_SET_OPTION ? "" : nextValue)
            }
          >
            <DropdownRadioItem value={NOT_SET_OPTION}>
              Not set
            </DropdownRadioItem>
            {options.map((option) => (
              <DropdownRadioItem key={option.value} value={option.value}>
                {option.label}
              </DropdownRadioItem>
            ))}
          </DropdownRadioGroup>
        </DropdownContent>
      </Dropdown>
    </div>
  );
}

function FieldLabelRow({
  label,
  htmlFor,
  status,
}: {
  label: string;
  htmlFor?: string;
  status?: string | null;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      {htmlFor ? (
        <FieldLabel htmlFor={htmlFor}>{label}</FieldLabel>
      ) : (
        <FieldLabel as="p">{label}</FieldLabel>
      )}
      {status !== undefined && (
        <span className="text-xs text-gray-400" aria-live="polite">
          {status ?? ""}
        </span>
      )}
    </div>
  );
}

/** "3 practice areas" */
export function practiceAreaCount(count: number): string {
  return count === 1 ? "1 practice area" : `${count} practice areas`;
}

/**
 * The practice areas, chosen in one dropdown: the field says how many are
 * chosen. Other turns the dropdown to a screen of its own, with a box for
 * the person's own area, added with Enter or the arrow in the box. Each area
 * added this way joins the list ticked, above Other, and unticking it
 * removes it; Other stays, for the next one.
 */
function PracticeAreasDropdown({
  form,
  ariaLabel,
}: {
  form: PersonalisationFieldsState;
  ariaLabel?: string;
}) {
  const [screen, setScreen] = useState<"areas" | "other">("areas");
  const count = form.practiceAreas.length;

  return (
    <Dropdown
      onOpenChange={(open) => {
        if (!open) setScreen("areas");
      }}
    >
      <DropdownTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            "flex h-9 w-full items-center justify-between text-left text-sm outline-none",
            authInputUIClassName,
            count === 0 && "text-gray-400",
          )}
        >
          <span className="truncate">
            {count ? practiceAreaCount(count) : "Select practice areas"}
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" />
        </button>
      </DropdownTrigger>
      <DropdownContent
        align="start"
        sideOffset={6}
        className="max-h-72 w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
      >
        {screen === "other" ? (
          <OtherEntryScreen
            placeholder="Other practice area"
            addLabel="Add practice area"
            onBack={() => setScreen("areas")}
            onAdd={(area) => {
              form.addOtherArea(area);
              setScreen("areas");
            }}
          />
        ) : (
          <>
            {form.areasFull ? (
              <DropdownLabel className="whitespace-normal text-xs normal-case tracking-normal text-gray-500">
                {practiceAreaCount(MAX_PRACTICE_AREAS)} is the most. Untick
                one to choose another.
              </DropdownLabel>
            ) : null}
            {COMMON_PRACTICE_AREAS.map((area) => {
              const checked = form.selectedAreas.includes(area);
              return (
                <DropdownCheckboxItem
                  key={area}
                  checked={checked}
                  disabled={form.areasFull && !checked}
                  onCheckedChange={() => form.toggleArea(area)}
                  onSelect={(event) => event.preventDefault()}
                >
                  {area}
                </DropdownCheckboxItem>
              );
            })}
            {form.otherAreas.map((area) => (
              <DropdownCheckboxItem
                key={area}
                checked
                onCheckedChange={() => form.removeOtherArea(area)}
                onSelect={(event) => event.preventDefault()}
              >
                {area}
              </DropdownCheckboxItem>
            ))}
            <DropdownItem
              disabled={form.areasFull}
              onSelect={(event) => {
                event.preventDefault();
                setScreen("other");
              }}
            >
              Other
              <ChevronRight
                aria-hidden="true"
                className="ml-auto h-3.5 w-3.5 text-gray-400"
              />
            </DropdownItem>
          </>
        )}
      </DropdownContent>
    </Dropdown>
  );
}

/**
 * The jurisdiction, one of the listed countries or one the person types:
 * Other turns the dropdown to a screen of its own, as the practice areas'
 * does, and what is typed there becomes the jurisdiction, shown ticked in
 * the list above Other.
 */
function JurisdictionDropdown({
  jurisdiction,
  status,
  onChange,
}: {
  jurisdiction: string;
  status?: string | null;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [screen, setScreen] = useState<"countries" | "other">("countries");
  const typed =
    jurisdiction &&
    !COUNTRY_OPTIONS.includes(jurisdiction as (typeof COUNTRY_OPTIONS)[number])
      ? jurisdiction
      : null;

  return (
    <div>
      <FieldLabelRow
        label="Jurisdiction of practice"
        htmlFor="jurisdiction"
        status={status}
      />
      <Dropdown
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setScreen("countries");
        }}
      >
        <DropdownTrigger asChild>
          <button
            id="jurisdiction"
            type="button"
            aria-label="Jurisdiction of practice"
            className={cn(
              "flex h-9 w-full items-center justify-between text-left text-sm outline-none",
              authInputUIClassName,
              !jurisdiction && "text-gray-400",
            )}
          >
            <span className="truncate">{jurisdiction || "Select a country"}</span>
            <ChevronDown className="h-4 w-4 shrink-0 text-gray-400" />
          </button>
        </DropdownTrigger>
        <DropdownContent
          align="start"
          sideOffset={6}
          className="max-h-72 w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
        >
          {screen === "other" ? (
            <OtherEntryScreen
              placeholder="Other jurisdiction"
              addLabel="Use this jurisdiction"
              onBack={() => setScreen("countries")}
              onAdd={(value) => {
                onChange(value);
                setOpen(false);
                setScreen("countries");
              }}
            />
          ) : (
            <>
              <DropdownRadioGroup
                value={jurisdiction || NOT_SET_OPTION}
                onValueChange={(next) =>
                  onChange(next === NOT_SET_OPTION ? "" : next)
                }
              >
                <DropdownRadioItem value={NOT_SET_OPTION}>
                  Not set
                </DropdownRadioItem>
                {COUNTRY_OPTIONS.map((country) => (
                  <DropdownRadioItem key={country} value={country}>
                    {country}
                  </DropdownRadioItem>
                ))}
                {typed ? (
                  <DropdownRadioItem value={typed}>{typed}</DropdownRadioItem>
                ) : null}
              </DropdownRadioGroup>
              <DropdownItem
                onSelect={(event) => {
                  event.preventDefault();
                  setScreen("other");
                }}
              >
                {OTHER_JURISDICTION_OPTION}
                <ChevronRight
                  aria-hidden="true"
                  className="ml-auto h-3.5 w-3.5 text-gray-400"
                />
              </DropdownItem>
            </>
          )}
        </DropdownContent>
      </Dropdown>
    </div>
  );
}

/**
 * A dropdown's Other screen, in place of its list: Back to the list, and a
 * box for the person's own value, given with Enter or the arrow in the box.
 */
function OtherEntryScreen({
  placeholder,
  addLabel,
  onBack,
  onAdd,
}: {
  /** Also the box's name. */
  placeholder: string;
  /** The arrow's name. */
  addLabel: string;
  onBack: () => void;
  /** Called with the trimmed value, never an empty one. */
  onAdd: (value: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const value = draft.trim();
  const add = () => {
    if (value) onAdd(value);
  };
  return (
    // The menu reads letters as a search of its items, and arrows as moves
    // between them: on this screen they belong to the box. Escape still
    // closes the menu.
    <div
      className="space-y-1.5 p-1"
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
      }}
    >
      <TextButtonUI size="xs" className="-ml-0.5 min-h-7 pr-2" onClick={onBack}>
        <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
        Back
      </TextButtonUI>
      <div className="relative">
        <InputUI
          autoFocus
          aria-label={placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // Enter that picks an input method's candidate finishes the
            // word, not the entry. 229 is what browsers that do not set
            // isComposing on that keydown report instead.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            add();
          }}
          maxLength={100}
          placeholder={placeholder}
          className={cn("w-full pr-9", authInputUIClassName)}
        />
        <button
          type="button"
          aria-label={addLabel}
          disabled={!value}
          onClick={add}
          className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-gray-500 transition-colors hover:text-gray-950 focus-visible:outline-none focus-visible:text-gray-950 disabled:cursor-default disabled:text-gray-300"
        >
          <ArrowRight aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
