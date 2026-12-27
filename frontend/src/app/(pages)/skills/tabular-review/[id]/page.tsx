"use client";

import { use } from "react";
import { SkillDetailPage } from "@/app/components/skills/SkillDetailPage";

interface Props {
    params: Promise<{ id: string }>;
}

export default function TabularReviewSkillPage({ params }: Props) {
    const { id } = use(params);
    return <SkillDetailPage id={id} skillType="tabular" />;
}
