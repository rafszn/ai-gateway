import { DAY, MINUTE } from "../../../global/constants/time.js";
import type { QuotaPeriods } from "../../../data/models/quota/quota.types.js";

export const TPM_WINDOW_MS = 1 * MINUTE;

const DAY_MS = 1 * DAY;

function utcDateKey(date: Date): string {
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function startOfUtcWeek(date: Date): number {
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;

  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - daysSinceMonday,
  );
}

export function getQuotaPeriods(date: Date): QuotaPeriods {
  return {
    daily: utcDateKey(date),
    weekly: utcDateKey(new Date(startOfUtcWeek(date))),
    monthly: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
  };
}

export interface QuotaResetTimes {
  dailyResetAt: number;
  weeklyResetAt: number;
  monthlyResetAt: number;
}

export function getQuotaResetTimes(date: Date): QuotaResetTimes {
  return {
    dailyResetAt:
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) +
      DAY_MS,
    weeklyResetAt: startOfUtcWeek(date) + 7 * DAY_MS,
    monthlyResetAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1),
  };
}
