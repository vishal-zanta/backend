import type { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import type { ZodType } from "zod";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import ApiResponse from "../../utils/apiResponse.js";
import { HelplineService, parseHelplineError } from "./helpline.service.js";
import {
  documentIdParamSchema,
  searchKnowledgeSchema,
  uploadKnowledgeDocumentSchema,
} from "./supportChatKnowledge.dto.js";

function parseOrThrow<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    throw new ApiError({
      status: StatusCodes.BAD_REQUEST,
      message: firstIssue?.message || "Invalid request payload",
    });
  }
  return result.data;
}

export const SupportChatKnowledgeController = {
  /**
   * GET /api/v1/support-chat/admin/knowledge
   * Fetches knowledge base status (asof date and index.state) from Helpline API.
   */
  getKnowledgeStatus: asyncHandler(async (_req: Request, res: Response) => {
    try {
      const data = await HelplineService.getKnowledgeStatus();
      new ApiResponse({
        res,
        status: StatusCodes.OK,
        message: "Knowledge base status fetched successfully",
        data,
      });
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({ status: parsed.code, message: parsed.message });
    }
  }),

  /**
   * GET /api/v1/support-chat/admin/knowledge/questions
   * Fetches FAQ list from Helpline API.
   */
  getKnowledgeQuestions: asyncHandler(async (_req: Request, res: Response) => {
    try {
      const data = await HelplineService.getKnowledgeQuestions();
      new ApiResponse({
        res,
        status: StatusCodes.OK,
        message: "Knowledge base questions fetched successfully",
        data,
      });
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({ status: parsed.code, message: parsed.message });
    }
  }),

  /**
   * GET /api/v1/support-chat/admin/knowledge/contacts
   * Fetches department contacts directory from Helpline API.
   */
  getKnowledgeContacts: asyncHandler(async (_req: Request, res: Response) => {
    try {
      const data = await HelplineService.getKnowledgeContacts();
      new ApiResponse({
        res,
        status: StatusCodes.OK,
        message: "Knowledge base contacts fetched successfully",
        data,
      });
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({ status: parsed.code, message: parsed.message });
    }
  }),

  /**
   * GET /api/v1/support-chat/admin/knowledge/documents
   * Lists knowledge base documents directly from Helpline API.
   */
  listKnowledgeDocuments: asyncHandler(
    async (_req: Request, res: Response) => {
      try {
        const data = await HelplineService.getKnowledgeDocuments();
        new ApiResponse({
          res,
          status: StatusCodes.OK,
          message: "Knowledge base documents fetched successfully",
          data,
        });
      } catch (err: unknown) {
        const parsed = parseHelplineError(err);
        throw new ApiError({ status: parsed.code, message: parsed.message });
      }
    }
  ),

  /**
   * POST /api/v1/support-chat/admin/knowledge/documents
   * Uploads document(s) directly to Helpline API without local DB duplication.
   */
  uploadKnowledgeDocument: asyncHandler(
    async (req: Request, res: Response) => {
      const files = req.files as Express.Multer.File[] | undefined;
      if (!files || files.length === 0) {
        throw new ApiError({
          status: StatusCodes.BAD_REQUEST,
          message: "At least one document file is required (field name: files)",
        });
      }

      const { kind } = parseOrThrow(uploadKnowledgeDocumentSchema, req.body);

      try {
        const data = await HelplineService.uploadKnowledgeDocument({
          files: files.map((file) => ({
            buffer: file.buffer,
            originalname: file.originalname,
            mimetype: file.mimetype,
          })),
          kind,
        });

        new ApiResponse({
          res,
          status: StatusCodes.CREATED,
          message: "Knowledge base document uploaded successfully",
          data,
        });
      } catch (err: unknown) {
        const parsed = parseHelplineError(err);
        throw new ApiError({ status: parsed.code, message: parsed.message });
      }
    }
  ),

  /**
   * DELETE /api/v1/support-chat/admin/knowledge/documents/:documentId
   * Deletes a document directly on Helpline API.
   */
  deleteKnowledgeDocument: asyncHandler(
    async (req: Request, res: Response) => {
      const { documentId } = parseOrThrow(documentIdParamSchema, req.params);

      try {
        const data = await HelplineService.deleteKnowledgeDocument(documentId);
        new ApiResponse({
          res,
          status: StatusCodes.OK,
          message: "Knowledge base document deleted successfully",
          data,
        });
      } catch (err: unknown) {
        const parsed = parseHelplineError(err);
        throw new ApiError({ status: parsed.code, message: parsed.message });
      }
    }
  ),

  /**
   * POST /api/v1/support-chat/admin/knowledge/search
   * Searches the Helpline knowledge base context (top_k defaults to 3).
   */
  searchKnowledge: asyncHandler(async (req: Request, res: Response) => {
    const { query, top_k } = parseOrThrow(searchKnowledgeSchema, req.body);

    try {
      const data = await HelplineService.searchKnowledge({ query, top_k });
      new ApiResponse({
        res,
        status: StatusCodes.OK,
        message: "Knowledge base search completed successfully",
        data,
      });
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({ status: parsed.code, message: parsed.message });
    }
  }),
};
