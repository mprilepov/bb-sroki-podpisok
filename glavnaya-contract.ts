import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// «Главная подписка»: какой аккаунт пула идёт первым у Claude и у Codex.
// Кнопка в окне использования зовёт эти методы, они переставляют очередь пула.
export const glavnayaAccountSchema = z.object({
  id: z.string(),
  provider: z.enum(["claude", "codex"]),
  email: z.string().nullable(),
  label: z.string().nullable(),
  enabled: z.boolean(),
  glavnaya: z.boolean(),
});
export const glavnayaListSchema = z.object({
  accounts: z.array(glavnayaAccountSchema),
});
export const glavnayaContract = defineRpcContract({
  "glavnaya.spisok": {
    input: z.object({}),
    output: glavnayaListSchema,
  },
  "glavnaya.sdelat": {
    input: z.object({ accountId: z.string().min(1) }),
    output: glavnayaListSchema,
  },
});
