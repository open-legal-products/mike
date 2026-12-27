"use client";

import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { modelDisplayName } from "@mike/client";
import {
  Dropdown,
  DropdownContent,
  DropdownRadioGroup,
  DropdownRadioItem,
  DropdownTrigger,
  GlassCardUI,
  LIQUID_GLASS_FLAT_CLASS,
  PillButtonUI,
  pillButtonUIClassName,
} from "@mike/ui";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsRow } from "@/app/components/settings/SettingsRow";
import {
  SettingsDescription,
  SettingsLabel,
} from "@/app/components/settings/SettingsText";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { getApiKeyUsage } from "@/app/lib/mikeApi";
import { describeError } from "@/app/lib/userFacingError";
import {
  activityText,
  everyDay,
  formatTokens,
  formatUsageDay,
  listPriceText,
  percentOf,
  totalTokens,
  USAGE_PERIODS,
  usagePeriodRange,
  type ApiKeyUsage,
  type ApiKeyUsageRow,
  type UsagePeriod,
} from "@/app/lib/apiKeyUsage";

/** API key usage is drawn in violet throughout. */
const BAR_CLASS = "bg-violet-500";

/**
 * Model usage on API keys, for Settings > Usage (Personal) and an
 * organization's Usage page: requests and tokens per day, then by model,
 * provider, key, feature and (for an organization's owners and admins)
 * member. Amounts are estimates at the providers' list prices; the key's
 * provider bills the usage.
 */
export function ApiKeyUsageSection({
  orgId,
  now,
}: {
  /** The organization whose usage is shown; null for Personal. */
  orgId: string | null;
  /** Today, for tests; days after it are drawn as still to come. */
  now?: Date;
}) {
  const [period, setPeriod] = useState<UsagePeriod>("month");
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{
    request: string;
    usage: ApiKeyUsage | null;
    error: { message: string; retryable: boolean } | null;
  } | null>(null);
  const request = `${orgId ?? "personal"}|${period}|${attempt}`;

  useEffect(() => {
    const controller = new AbortController();
    getApiKeyUsage(
      { orgId, ...usagePeriodRange(period) },
      controller.signal,
    ).then(
      (usage) => setRead({ request, usage, error: null }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const described = describeError(error, {
          fallback: "Could not load usage.",
        });
        setRead({
          request,
          usage: null,
          error: { message: described.message, retryable: described.retryable },
        });
      },
    );
    return () => controller.abort();
  }, [orgId, period, request]);

  const current = read?.request === request ? read : null;
  const usage = current?.usage ?? null;

  return (
    <section aria-labelledby="api-key-usage" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <SettingsHeading id="api-key-usage">API key usage</SettingsHeading>
        <UsagePeriodMenu value={period} onChange={setPeriod} />
      </div>
      <SettingsDescription>
        Billed by the key&rsquo;s provider. Amounts are estimates at list
        price.
        {usage?.totals.costPartial
          ? " Some models here have no list price, so amounts that include their usage count the priced models only."
          : ""}
        {usage?.ownOnly ? " Only your own usage in this organization is shown." : ""}
      </SettingsDescription>
      {current?.error ? (
        <GlassCardUI>
          <SettingsRow>
            <p className="text-sm text-red-600" role="alert">
              {current.error.message}
            </p>
            {current.error.retryable ? (
              <PillButtonUI
                type="button"
                tone="white"
                size="sm"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Retry
              </PillButtonUI>
            ) : null}
          </SettingsRow>
        </GlassCardUI>
      ) : usage === null ? (
        <ApiKeyUsageCardsSkeleton />
      ) : (
        <ApiKeyUsageCards usage={usage} now={now} />
      )}
    </section>
  );
}

/** The period menu at the right of the heading. */
function UsagePeriodMenu({
  value,
  onChange,
}: {
  value: UsagePeriod;
  onChange: (value: UsagePeriod) => void;
}) {
  const selected =
    USAGE_PERIODS.find((option) => option.value === value) ?? USAGE_PERIODS[0];
  return (
    <Dropdown>
      <DropdownTrigger asChild>
        <button
          type="button"
          aria-label={`Usage period: ${selected.label}`}
          className={pillButtonUIClassName({
            tone: "white",
            size: "xs",
            className: `h-7 shrink-0 gap-1 pr-2 has-[svg]:pl-2.5 ${LIQUID_GLASS_FLAT_CLASS}`,
          })}
        >
          {selected.label}
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-gray-400" />
        </button>
      </DropdownTrigger>
      <DropdownContent align="end" sideOffset={6}>
        <DropdownRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as UsagePeriod)}
        >
          {USAGE_PERIODS.map((option) => (
            <DropdownRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownRadioItem>
          ))}
        </DropdownRadioGroup>
      </DropdownContent>
    </Dropdown>
  );
}

export function ApiKeyUsageCards({
  usage,
  now,
}: {
  usage: ApiKeyUsage;
  now?: Date;
}) {
  const hasUsage = usage.totals.requests > 0;
  return (
    <div className="space-y-3">
      <DailyUsage usage={usage} now={now} />
      {hasUsage ? (
        <>
          <BreakdownList
            title="By model"
            rows={usage.byModel.map((row) => ({
              ...row,
              label: modelDisplayName(row.key) || row.label,
            }))}
          />
          <BreakdownList title="By provider" rows={usage.byProvider} />
          {usage.byKeySource.length > 1 ? (
            <BreakdownList title="By key" rows={usage.byKeySource} />
          ) : null}
          <BreakdownList title="By feature" rows={usage.byFeature} />
          {usage.orgId && !usage.ownOnly ? (
            <BreakdownList title="By member" rows={usage.byMember} />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * One bar per UTC day of the range, sized by tokens. Days still to come are
 * drawn fainter than days with nothing on them.
 */
function DailyUsage({ usage, now = new Date() }: { usage: ApiKeyUsage; now?: Date }) {
  const total = usage.totals;
  const days = total.requests > 0 ? everyDay(usage) : [];
  const peak = Math.max(0, ...days.map(totalTokens));
  const first = days[0];
  const last = days[days.length - 1];
  const today = now.toISOString().slice(0, 10);
  const cost = listPriceText(total);
  return (
    <GlassCardUI>
      <SettingsRow layout="stacked">
        <SettingsLabel>Daily usage</SettingsLabel>
        <SettingsDescription>
          {total.requests > 0
            ? `${activityText(total)} in total${cost ? `, ${total.costPartial ? cost : `about ${cost}`}` : ""}.`
            : "No usage in this period yet."}
        </SettingsDescription>
        {first && last ? (
          <>
            <ol aria-label="API key usage by day" className="flex h-24 items-end gap-1">
              {days.map((day) => {
                const height = percentOf(totalTokens(day), peak);
                const ahead = day.key.slice(0, 10) > today;
                const amount = listPriceText(day);
                const label = ahead
                  ? `${formatUsageDay(day.key)}: still to come`
                  : `${formatUsageDay(day.key)}: ${activityText(day)}${amount ? `, ${amount}` : ""}`;
                return (
                  <li
                    key={day.key}
                    title={label}
                    className="flex h-full min-w-0 flex-1 items-end justify-center"
                  >
                    <span className="sr-only">{label}</span>
                    <span
                      aria-hidden="true"
                      data-ahead={ahead || undefined}
                      className={`block w-3/5 max-w-3 rounded-full ${
                        height > 0 ? BAR_CLASS : ahead ? "bg-gray-100" : "bg-gray-200"
                      }`}
                      style={{ height: height > 0 ? `${Math.max(height, 4)}%` : "2px" }}
                    />
                  </li>
                );
              })}
            </ol>
            <div className="flex justify-between text-xs text-gray-500">
              <span>{formatUsageDay(first.key)}</span>
              <span>{formatUsageDay(last.key)}</span>
            </div>
          </>
        ) : null}
      </SettingsRow>
    </GlassCardUI>
  );
}

/** Rows compared by tokens (the bar), each with its cost at list price. */
function BreakdownList({ title, rows }: { title: string; rows: ApiKeyUsageRow[] }) {
  if (rows.length === 0) return null;
  const peak = Math.max(0, ...rows.map(totalTokens));
  return (
    <GlassCardUI>
      <SettingsRow layout="stacked">
        <SettingsLabel>{title}</SettingsLabel>
        <ul className="space-y-3">
          {rows.map((row) => {
            const amount = listPriceText(row);
            return (
              <li key={row.key} className="space-y-1">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="min-w-0 break-words text-sm text-gray-700 [overflow-wrap:anywhere]">
                    {row.label}
                  </span>
                  <span className="text-sm tabular-nums text-gray-500">
                    {formatTokens(totalTokens(row))} tokens
                    {amount ? `, ${amount}` : ""}
                  </span>
                </div>
                <div
                  aria-hidden="true"
                  className="h-1 w-full overflow-hidden rounded-full bg-gray-200"
                >
                  <div
                    className={`h-full rounded-full ${BAR_CLASS}`}
                    style={{ width: `${percentOf(totalTokens(row), peak)}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </SettingsRow>
    </GlassCardUI>
  );
}

/** The cards' loading state: the daily chart and two breakdowns. */
export function ApiKeyUsageCardsSkeleton() {
  return (
    <div className="space-y-3" aria-busy="true" data-testid="api-key-usage-loading">
      <GlassCardUI>
        <SettingsRow layout="stacked">
          <SkeletonLine className="h-3.5 w-24" />
          <SkeletonLine className="w-full max-w-xs" />
          <div className="flex h-24 items-end gap-1">
            {Array.from({ length: 30 }, (_, index) => (
              <div key={index} className="flex h-full min-w-0 flex-1 items-end justify-center">
                <span className="block h-[2px] w-3/5 max-w-3 rounded-full bg-gray-200" />
              </div>
            ))}
          </div>
          <div className="flex justify-between">
            <SkeletonLine className="h-3 w-10" />
            <SkeletonLine className="h-3 w-10" />
          </div>
        </SettingsRow>
      </GlassCardUI>
      {[0, 1].map((card) => (
        <GlassCardUI key={card}>
          <SettingsRow layout="stacked">
            <SkeletonLine className="h-3.5 w-20" />
            <div className="space-y-3">
              {[0, 1].map((row) => (
                <div key={row} className="space-y-1">
                  <div className="flex justify-between gap-3">
                    <SkeletonLine className="h-3.5 w-32" />
                    <SkeletonLine className="h-3.5 w-36" />
                  </div>
                  <div className="h-1 w-full rounded-full bg-gray-200" />
                </div>
              ))}
            </div>
          </SettingsRow>
        </GlassCardUI>
      ))}
    </div>
  );
}
