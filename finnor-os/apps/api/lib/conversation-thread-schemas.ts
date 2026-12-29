import { z } from "zod";
import { OUTCOME_PACK_IDS } from "@finnor/shared-types";

export const ConversationBotPackSchema = z.enum(OUTCOME_PACK_IDS);
export const CreateThreadSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  workId: z.string().uuid().optional(),
  bot: z.object({
    packId: ConversationBotPackSchema, requestId: z.string().uuid(),
    instance: z.object({ id: z.string().uuid(), revision: z.number().int().positive() }).strict().optional(),
  }).strict().optional(),
}).strict().refine(({ bot, workId }) => !bot || !workId, "Choose a new bot conversation or open existing Work");
