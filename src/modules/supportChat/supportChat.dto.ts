import mongoose from "mongoose";
import { z } from "zod";

export const sendChatMessageSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1, "sessionId is required")
      .max(128, "sessionId is too long"),
    message: z
      .string()
      .trim()
      .min(1, "message is required")
      .max(500, "message must be at most 500 characters"),
  })
  .strict();

export const sessionIdParamSchema = z
  .object({
    sessionId: z
      .string()
      .trim()
      .min(1, "sessionId is required")
      .max(128, "sessionId is too long"),
  })
  .strict();

export const messageIdParamSchema = z
  .object({
    messageId: z
      .string()
      .trim()
      .refine((val) => mongoose.Types.ObjectId.isValid(val), {
        message: "Invalid messageId",
      }),
  })
  .strict();

export const rateMessageSchema = z
  .object({
    helpful: z.boolean(),
  })
  .strict();

export type SendChatMessageDto = z.infer<typeof sendChatMessageSchema>;
export type RateMessageDto = z.infer<typeof rateMessageSchema>;
