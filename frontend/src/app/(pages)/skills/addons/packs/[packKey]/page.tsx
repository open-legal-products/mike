"use client";

import { use } from "react";
import { SkillList } from "@/app/components/skills/SkillList";

interface Props {
  params: Promise<{ packKey: string }>;
}

export default function SkillAddonPackPage({ params }: Props) {
  const { packKey } = use(params);
  let decodedPackKey = packKey;
  try {
    decodedPackKey = decodeURIComponent(packKey);
  } catch {
    // Keep the original value if a malformed URL segment reaches this route.
  }
  return <SkillList initialTab="addons" packKey={decodedPackKey} />;
}
