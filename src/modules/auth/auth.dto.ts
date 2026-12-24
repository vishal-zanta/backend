import { z } from "zod";

export const checkExtensionParamsSchema = z.object({
  extension: z.string().trim().min(1, "Extension number is required"),
});

export const checkExtensionQuerySchema = z.object({
  cceId: z
    .string()
    .trim()
    .regex(/^[0-9a-fA-F]{24}$/, "Invalid cceId ObjectId format")
    .optional(),
});

export const loginExtensionSchema = z.string().trim().optional();
