"use client";

import { useEffect, useRef, useState } from "react";
import { CustomInstructionsSection } from "@/app/components/settings/CustomInstructionsSection";
import { ResponseStyleSection } from "@/app/components/settings/ResponseStyleSection";
import { GlassCardUI } from "@mike/ui";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import {
  personalisationInitialValues,
  type PersonalisationField,
  usePersonalisationFields,
} from "@/app/components/settings/PersonalisationFields";
import { SettingsPersonalisationFields } from "@/app/components/settings/SettingsPersonalisationFields";
import { useUserProfile } from "@/app/contexts/UserProfileContext";

function fieldStatus(
  field: PersonalisationField,
  savingField: PersonalisationField | null,
  savedField: PersonalisationField | null,
) {
  if (savingField === field) return "Saving...";
  if (savedField === field) return "Saved";
  return null;
}

export default function PersonalisationPage() {
  const { profile } = useUserProfile();
  if (!profile) return null;

  return (
    <PersonalisationForm initial={personalisationInitialValues(profile)} />
  );
}

function PersonalisationForm({
  initial,
}: {
  initial: ReturnType<typeof personalisationInitialValues>;
}) {
  const { updatePersonalisation } = useUserProfile();
  const [pendingField, setPendingField] = useState<PersonalisationField | null>(
    null,
  );
  const [savingField, setSavingField] = useState<PersonalisationField | null>(
    null,
  );
  const [savedField, setSavedField] = useState<PersonalisationField | null>(
    null,
  );
  const form = usePersonalisationFields(initial, (field) => {
    setPendingField(field);
  });
  const initialSnapshot = JSON.stringify({
    jurisdiction: initial.jurisdiction || null,
    practiceSetting: initial.practiceSetting,
    professionalTitle: initial.professionalTitle,
    practiceAreas: initial.practiceAreas,
  });
  const persistedSnapshotRef = useRef(initialSnapshot);
  const latestSnapshotRef = useRef(initialSnapshot);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    // An Other value is added whole from its dropdown screen, so the
    // details are never half-finished: the snapshot comparison alone
    // decides whether to save.
    const details = form.details;
    const snapshot = JSON.stringify(details);
    latestSnapshotRef.current = snapshot;
    flushRef.current = null;
    if (!pendingField || snapshot === persistedSnapshotRef.current) {
      return;
    }

    const field = pendingField;
    const fire = () => {
      flushRef.current = null;
      saveChainRef.current = saveChainRef.current.then(async () => {
        setSavingField(field);
        setSavedField(null);
        const success = await updatePersonalisation(details);
        if (success) persistedSnapshotRef.current = snapshot;
        setSavingField((current) => (current === field ? null : current));
        if (latestSnapshotRef.current !== snapshot) return;
        // A failure is reported once, by the profile context's notice
        // (message, Retry, support); the form shows no second status for it.
        if (!success) return;
        setSavedField(field);
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => {
          setSavedField((current) => (current === field ? null : current));
        }, 2000);
      });
    };
    const timeout = setTimeout(fire, 400);
    flushRef.current = fire;

    return () => clearTimeout(timeout);
  }, [form.details, pendingField, updatePersonalisation]);

  useEffect(
    () => () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      // A save still inside its debounce window when the user leaves
      // the page fires immediately instead of being dropped.
      flushRef.current?.();
    },
    [],
  );

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <SettingsHeading id="your-background">Your background</SettingsHeading>
        <SettingsDescription>
          Tell Mike about your role and practice so responses can be tailored to
          your professional context.
        </SettingsDescription>
        <GlassCardUI>
          <SettingsPersonalisationFields
            form={form}
            practiceAreasAriaLabel="Practice areas"
            statusFor={(field) => fieldStatus(field, savingField, savedField)}
          />

        </GlassCardUI>
      </section>

      <ResponseStyleSection />

      <CustomInstructionsSection />
    </div>
  );
}
