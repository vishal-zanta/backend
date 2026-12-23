import { z } from "zod";

export const checkExtensionParamsSchema = z.object({
  extension: z.string().trim().min(1, "Extension number is required"),
});

export const loginExtensionSchema = z.string().trim().optional();
