import { z } from "zod";

export const uploadKnowledgeDocumentSchema = z
  .object({
    kind: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const documentIdParamSchema = z
  .object({
    documentId: z
      .string()
      .trim()
      .min(1, "documentId is required")
      .max(256, "documentId is too long"),
  })
  .strict();

export const searchKnowledgeSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1, "query is required")
      .max(500, "query must be at most 500 characters"),
    top_k: z.number().int().min(1).max(20).default(3),
  })
  .strict();

export type UploadKnowledgeDocumentDto = z.infer<
  typeof uploadKnowledgeDocumentSchema
>;
export type SearchKnowledgeDto = z.infer<typeof searchKnowledgeSchema>;
