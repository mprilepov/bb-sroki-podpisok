import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  usageSourceRpcContract as contract,
  usageListMethod as list,
  usageFetchMethod as fetchOne,
} from "./usage-contract.js";
import { z } from "zod";
import { glavnayaContract } from "./glavnaya-contract.js";

const poolAccounts = z.array(
  z
    .object({
      id: z.string(),
      provider: z.string(),
      email: z.string().nullable().optional(),
      label: z.string().nullable().optional(),
      enabled: z.boolean(),
      priority: z.number(),
    })
    .passthrough(),
);

async function snapshotEntry(provider: string, email: string | null) {
  if (!email) return null;
  try {
    const snapshot = JSON.parse(
      await readFile(
        join(homedir(), ".bb/subscription-periods/current.json"),
        "utf8",
      ),
    );
    return snapshot[provider + ":" + email.toLowerCase()] ?? null;
  } catch {
    return null;
  }
}

function period(entry: any) {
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
    const today = new Date().toLocaleDateString("sv-SE");
    if (
      date.toISOString().slice(0, 10) !== until ||
      until < today
    )
      return null;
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

// Free Codex limit resets: how many are left and when the nearest one burns.
function resets(entry: any) {
  const list = Array.isArray(entry?.resets) ? entry.resets : null;
  if (!list) return null;
  const now = Date.now();
  const alive = list
    .map((iso: unknown) => (typeof iso === "string" ? Date.parse(iso) : NaN))
    .filter((t: number) => Number.isFinite(t) && t > now)
    .sort((a: number, b: number) => a - b);
  if (alive.length === 0) return null;
  const nearest = alive[0];
  const label = new Date(nearest).toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
  });
  // Yellow 5 days before a reset burns, orange 3 days before.
  const left = nearest - now;
  const mark = left <= 3 * 86400000 ? "🟠 " : left <= 5 * 86400000 ? "🟡 " : "";
  return (
    mark +
    "сбросов: " +
    alive.length +
    (alive.length === 1 ? ", сгорит " : ", ближайший сгорит ") +
    label
  );
}

export default function register(bb: BbPluginApi) {
  async function poolList() {
    const raw = await bb.sdk.plugins.callRpc({
      pluginId: "account-pool",
      method: "account.list",
      input: null,
      outputSchema: poolAccounts,
    });
    return [...raw].sort((a, b) => a.priority - b.priority);
  }
  async function spisok() {
    const all = (await poolList()).filter(
      (a) => a.provider === "claude" || a.provider === "codex",
    );
    return {
      accounts: all.map((a) => ({
        id: a.id,
        provider: a.provider as "claude" | "codex",
        email: a.email ?? null,
        label: a.label ?? null,
        enabled: a.enabled,
        // Главная — первая включённая в очереди своего провайдера.
        glavnaya:
          a.enabled &&
          all.find((b) => b.provider === a.provider && b.enabled)?.id === a.id,
      })),
    };
  }
  bb.rpc.register(glavnayaContract, {
    async ["glavnaya.spisok"]() {
      return spisok();
    },
    async ["glavnaya.sdelat"]({ accountId }) {
      const all = await poolList();
      const chosen = all.find((a) => a.id === accountId);
      if (!chosen) throw new Error("Аккаунт не найден в пуле");
      const same = all.filter((a) => a.provider === chosen.provider);
      await bb.sdk.plugins.callRpc({
        pluginId: "account-pool",
        method: "account.reorder",
        input: {
          provider: chosen.provider,
          accountIds: [chosen.id, ...same.filter((a) => a.id !== chosen.id).map((a) => a.id)],
        },
        outputSchema: z.null(),
      });
      if (!chosen.enabled) {
        await bb.sdk.plugins.callRpc({
          pluginId: "account-pool",
          method: "account.enable",
          input: { id: chosen.id },
          outputSchema: z.any(),
        });
      }
      return spisok();
    },
  });

  async function inventory() {
    return bb.sdk.plugins.callRpc({
      pluginId: "account-pool",
      method: list,
      input: {},
      outputSchema: contract[list].output,
    });
  }
  bb.rpc.register(
    contract,
    {
      async [list]() {
        return { ...(await inventory()), label: "Account Pooler · подписки" };
      },
      async [fetchOne](input) {
        const resources = await inventory();
        const item = resources.resources.find((r) => r.id === input.resourceId);
        if (!item) throw new Error("Аккаунт удалён");
        const measurement = await bb.sdk.plugins.callRpc({
          pluginId: "account-pool",
          method: fetchOne,
          input,
          outputSchema: contract[fetchOne].output,
        });
        if (measurement.usage.status !== "ok") return measurement;
        const usage = measurement.usage;
        const entry = await snapshotEntry(
          item.providerId === "codex" ? "codex" : "claude",
          usage.accountEmail,
        );
        const end = period(entry);
        // The plan the provider reports now beats the pool's cached label.
        const livePlan = typeof entry?.plan === "string" ? entry.plan : null;
        return {
          ...measurement,
          usage: {
            ...usage,
            plan: null,
            planLabel: [
              livePlan ?? usage.planLabel ?? usage.plan?.id,
              end ?? "срок уточняется",
              resets(entry),
            ]
              .filter(Boolean)
              // One fact per line; app.ts lets the label wrap on these breaks.
              .join("\n"),
          },
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Сроки подписок и лимиты Account Pooler",
    },
  );
}
