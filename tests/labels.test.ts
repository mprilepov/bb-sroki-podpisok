import { test } from "node:test";
import assert from "node:assert/strict";
import { resetsLabel, periodLabel, RESETS_UNAVAILABLE, RESETS_STALE_MS } from "../labels.ts";

const now = Date.parse("2026-12-12T12:00:00Z");
const at = (ms: number) => new Date(now + ms).toISOString();
const day = 86400000;
const fresh = at(-60 * 60 * 1000);

test("available resets: count and nearest expiry", () => {
  assert.equal(
    resetsLabel({ resets: [at(14 * day)], resetsCheckedAt: fresh }, now),
    "Сбросов: 1, истекает 26 дек.",
  );
  assert.equal(
    resetsLabel({ resets: [at(20 * day), at(14 * day)], resetsCheckedAt: fresh }, now),
    "Сбросов: 2, ближайший истекает 26 дек.",
  );
  assert.match(resetsLabel({ resets: [at(2 * day)], resetsCheckedAt: fresh }, now), /^🟠 Сбросов: 1/);
  assert.match(resetsLabel({ resets: [at(4 * day)], resetsCheckedAt: fresh }, now), /^🟡 Сбросов: 1/);
});

test("successful empty answer shows zero", () => {
  assert.equal(resetsLabel({ resets: [], resetsCheckedAt: fresh }, now), "Сбросов: 0");
  // all expired since the check: still a real zero
  assert.equal(resetsLabel({ resets: [at(-day)], resetsCheckedAt: fresh }, now), "Сбросов: 0");
});

test("API error, missing or stale data is unavailable, never zero", () => {
  assert.equal(resetsLabel({ resets: null, resetsCheckedAt: null, resetsError: "HTTPError" }, now), RESETS_UNAVAILABLE);
  assert.equal(resetsLabel(null, now), RESETS_UNAVAILABLE);
  assert.equal(resetsLabel({ paidUntil: "2026-12-27" }, now), RESETS_UNAVAILABLE);
  assert.equal(resetsLabel({ resets: [], resetsCheckedAt: at(-RESETS_STALE_MS - 1000) }, now), RESETS_UNAVAILABLE);
  assert.equal(resetsLabel({ resets: [at(14 * day)] }, now), RESETS_UNAVAILABLE);
  assert.equal(resetsLabel({ resets: [], resetsCheckedAt: "nonsense" }, now), RESETS_UNAVAILABLE);
});

test("manual paid date next to resets keeps both lines", () => {
  const entry = { paidUntil: "2026-12-27", note: "Сверено на странице оплаты", resets: [at(14 * day)], resetsCheckedAt: fresh };
  assert.match(periodLabel(entry, now) ?? "", /оплачено до 27 дек\. 2026/);
  assert.equal(resetsLabel(entry, now), "Сбросов: 1, истекает 26 дек.");
});
