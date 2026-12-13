// Text lines for an account's chip in the usage panel. Pure functions of the
// collector's snapshot entry and the current time, so they can be tested.

// Resets data older than this is treated as unavailable: the collector is
// meant to run at least every 6 hours (README), so two missed runs.
export const RESETS_STALE_MS = 12 * 60 * 60 * 1000;
export const RESETS_UNAVAILABLE = "Данные о сбросах недоступны";

function localDay(time: number) {
  return new Date(time).toLocaleDateString("sv-SE");
}

export function periodLabel(entry: any, now = Date.now()): string | null {
  if (!entry) return null;
  try {
    const status = entry?.status;
    if (status === "past_due" || status === "unpaid")
      return "⛔ оплата не прошла — доступ на паузе";
    if (status === "canceled" || status === "incomplete_expired")
      return "⛔ подписка отменена";
    if (typeof status === "string" && status !== "active" && status !== "trialing")
      return "⚠️ статус подписки: " + status;
    const until = entry?.paidUntil;
    if (typeof until !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(until))
      return null;
    const date = new Date(until + "T00:00:00Z");
    const today = localDay(now);
    if (date.toISOString().slice(0, 10) !== until || until < today) return null;
    const daysLeft = (date.getTime() - Date.parse(today + "T00:00:00Z")) / 86400000;
    const label = date.toLocaleDateString("ru-RU", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    return (daysLeft <= 7 ? "🟡 " : "") + "оплачено до " + label;
  } catch {
    return null;
  }
}

// Free Codex limit resets: how many are left and when the nearest expires.
// "Сбросов: 0" only after a successful, fresh check that found none; a failed,
// missing or stale check says the data is unavailable.
export function resetsLabel(entry: any, now = Date.now()): string {
  const list = entry?.resets;
  const checkedAt =
    typeof entry?.resetsCheckedAt === "string" ? Date.parse(entry.resetsCheckedAt) : NaN;
  if (
    !Array.isArray(list) ||
    !Number.isFinite(checkedAt) ||
    checkedAt > now + 5 * 60 * 1000 ||
    now - checkedAt > RESETS_STALE_MS
  )
    return RESETS_UNAVAILABLE;
  const alive = list
    .map((iso: unknown) => (typeof iso === "string" ? Date.parse(iso) : NaN))
    .filter((t: number) => Number.isFinite(t) && t > now)
    .sort((a: number, b: number) => a - b);
  if (alive.length === 0) return "Сбросов: 0";
  const nearest = alive[0];
  const label = new Date(nearest).toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
  });
  // Yellow 5 days before the nearest reset expires, orange 3 days before.
  const left = nearest - now;
  const mark = left <= 3 * 86400000 ? "🟠 " : left <= 5 * 86400000 ? "🟡 " : "";
  return (
    mark +
    "Сбросов: " +
    alive.length +
    (alive.length === 1 ? ", истекает " : ", ближайший истекает ") +
    label
  );
}
