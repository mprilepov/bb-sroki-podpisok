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
import { periodLabel, resetsLabel } from "./labels.js";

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
      // Only an account the user already switched on can become the main one;
      // switching accounts on and off stays in Account Pooler's settings.
      if (!chosen.enabled) throw new Error("Аккаунт выключен в Account Pooler — сначала включите его там");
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
        const isCodex = item.providerId === "codex";
        const end = periodLabel(entry);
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
              isCodex ? resetsLabel(entry) : null,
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
