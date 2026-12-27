// The reasoning fields the AI SDK's provider packages send for a Mike
// reasoning level, restated without the SDK (see piParity.test.ts, which
// holds both layers' requests side by side).
import type { ReasoningLevel } from "../types";

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * @ai-sdk/provider-utils' mapReasoningToProviderEffort: a level the model
 * lacks becomes the next lower one it has, else the next higher; "none"
 * becomes the lowest it has.
 */
export function mapEffort(
  level: ReasoningLevel,
  supported: readonly string[],
): string | undefined {
  const index = (LEVELS as readonly string[]).indexOf(level);
  const order = [level, ...LEVELS.slice(0, Math.max(index, 0)).reverse(), ...LEVELS.slice(index + 1)];
  return order.find((candidate) => supported.includes(candidate));
}

/** @ai-sdk/google's thinkingConfig: a level for Gemini 3 and later, a budget before. */
export function googleThinkingConfig(
  modelId: string,
  level: ReasoningLevel,
): { thinkingLevel: string } | { thinkingBudget: number } | undefined {
  const id = modelId.toLowerCase();
  const isGemini = /(^|[/.])gemini-/i.test(modelId);
  const isGemini2 = /(^|[/.])gemini-2(?:[.-]|$)/i.test(modelId);
  const isPreGemini2 =
    /(^|[/.])gemini-1(?:[.-]|$)/i.test(modelId) ||
    /(^|[/.])gemini-pro(?:-vision)?$/i.test(modelId) ||
    /(^|[/.])gemini-robotics-er-1\.5(?:[.-]|$)/i.test(modelId);
  const levelFormat = isGemini && !(isPreGemini2 || isGemini2) && !modelId.includes("gemini-3-pro-image");
  if (levelFormat) {
    const hydrogen = /(^|[/.])gemini-4-hydrogen(?:-|$)/i.test(modelId);
    const efforts = [
      ...((hydrogen ? "low" : minimumGemini3Level(modelId)) === "minimal" ? ["minimal"] : []),
      "low",
      "medium",
      "high",
      ...(hydrogen ? ["xhigh"] : []),
    ];
    const thinkingLevel = mapEffort(level, efforts);
    return thinkingLevel ? { thinkingLevel } : undefined;
  }
  const minBudget = id.includes("2.5-pro") ? 128 : 0;
  const maxBudget = id.includes("2.5-pro") || id.includes("gemini-3-pro-image") ? 32_768 : 24_576;
  if (level === "none") return { thinkingBudget: minBudget };
  return {
    thinkingBudget: Math.min(maxBudget, Math.max(minBudget, Math.round(65_536 * BUDGET_SHARE[level]))),
  };
}

const BUDGET_SHARE: Record<Exclude<ReasoningLevel, "none">, number> = {
  low: 0.1,
  medium: 0.3,
  high: 0.6,
  xhigh: 0.9,
  max: 0.95,
};

function minimumGemini3Level(modelId: string): "low" | "minimal" {
  const name = /(?:^|[/.])(gemini-[^/]*)$/i.exec(modelId)?.[1].toLowerCase();
  if (name === "gemini-flash-latest") return "low";
  const pro = /^gemini-(\d+)(?:\.\d+)?-pro(?:$|-)/.exec(name ?? "");
  if (Number(pro?.[1]) >= 3) return "low";
  const flash = /^gemini-(\d+)\.(\d+)-flash(?:$|-(?!lite(?:-|$)))/.exec(name ?? "");
  if (!flash) return "minimal";
  const [major, minor] = [Number(flash[1]), Number(flash[2])];
  return major > 3 || (major === 3 && minor >= 7) ? "low" : "minimal";
}

const MISTRAL_NO_EFFORT = new Set([
  "codestral-2508",
  "codestral-latest",
  "ministral-14b-2512",
  "ministral-14b-latest",
  "ministral-3b-2512",
  "ministral-3b-latest",
  "ministral-8b-2512",
  "ministral-8b-latest",
  "mistral-code-fim-latest",
  "mistral-code-latest",
  "mistral-large-latest",
  "mistral-large-2512",
  "voxtral-small-2507",
  "voxtral-small-latest",
]);
const MISTRAL_LOW_HIGH_MAX = new Set(["zai-glm-5", "zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-latest"]);
const MISTRAL_LOW_MEDIUM_HIGH = new Set(["mistral-large-4", "mistral-large-4-0"]);

/** @ai-sdk/mistral's reasoning_effort for a model, or undefined for none sent. */
export function mistralEffort(modelId: string, level: ReasoningLevel): string | undefined {
  if (MISTRAL_NO_EFFORT.has(modelId)) return undefined;
  const efforts = MISTRAL_LOW_HIGH_MAX.has(modelId)
    ? ["low", "high", "max"]
    : MISTRAL_LOW_MEDIUM_HIGH.has(modelId)
      ? ["low", "medium", "high"]
      : ["none", "high"];
  return mapEffort(level, efforts);
}

/** @ai-sdk/xai's reasoning.effort for a model, or undefined for none sent. */
export function xaiEffort(modelId: string, level: ReasoningLevel): string | undefined {
  if (/^grok-4\.20(-\d{4})?-(non-)?reasoning$/.test(modelId)) return undefined;
  const none = !/^grok-(?:4\.[5-9](?!\d)|(?:[5-9]|[1-9]\d+)(?:[.-]|$))/.test(modelId);
  return mapEffort(level, [
    ...(none ? ["none"] : []),
    "low",
    "medium",
    "high",
    ...(modelId === "grok-4.6" ? ["xhigh"] : []),
  ]);
}

/** @ai-sdk/openai's reasoning-model test, which also decides the system role. */
export function isOpenAIReasoningModel(modelId: string): boolean {
  if (/^o(\d+)(?:-|$)/.test(modelId)) return true;
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/.exec(modelId);
  if (!gpt) return false;
  const chat = gpt[2] === undefined && (gpt[3]?.startsWith("chat") ?? false);
  return Number(gpt[1]) >= 5 && !chat;
}
