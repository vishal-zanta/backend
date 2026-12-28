import type { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import type { ZodType } from "zod";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import { ChatMessage } from "./supportChat.model.js";
import {
  messageIdParamSchema,
  rateMessageSchema,
  sendChatMessageSchema,
  sessionIdParamSchema,
} from "./supportChat.dto.js";
import { HelplineService, parseHelplineError } from "./helpline.service.js";
import { enqueueSupportChatJob } from "./supportChat.queue.js";
import { supportChatSse } from "./supportChat.sse.js";
import { stripPii, toPublicChatMessage } from "./supportChat.utils.js";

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

const NON_RETRYABLE_ERROR_CODES = new Set([400, 401, 403, 409]);

export const SupportChatController = {
  /**
   * GET /api/chat/welcome
   * Proxies GET {HELPLINE_BASE_URL}/chat/welcome
   */
  getWelcome: asyncHandler(async (_req: Request, res: Response) => {
    try {
      const data = await HelplineService.getWelcome();
      res.status(StatusCodes.OK).json(data);
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({
        status: parsed.code,
        message: parsed.message,
      });
    }
  }),

  /**
   * GET /api/chat/stream/:sessionId
   * SSE endpoint backed by Redis Pub/Sub for multi-server broadcast.
   */
  streamSession: asyncHandler(async (req: Request, res: Response) => {
    const { sessionId } = parseOrThrow(sessionIdParamSchema, req.params);
    await supportChatSse.addClient(sessionId, res);
  }),

  /**
   * POST /api/chat/send
   * Saves user message, enqueues BullMQ job, and returns 202 Accepted immediately.
   */
  sendMessage: asyncHandler(async (req: Request, res: Response) => {
    const { sessionId, message } = parseOrThrow(sendChatMessageSchema, req.body);

    const sanitizedMessage = stripPii(message);
    if (!sanitizedMessage) {
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: "message cannot be empty",
      });
    }

    const savedMessage = await ChatMessage.create({
      sessionId,
      role: "user",
      text: sanitizedMessage.slice(0, 500),
      status: "pending",
      attempts: 1,
    });

    await enqueueSupportChatJob({
      sessionId,
      messageId: String(savedMessage._id),
    });

    res.status(StatusCodes.ACCEPTED).json({
      message: toPublicChatMessage(savedMessage),
    });
  }),

  /**
   * POST /api/chat/messages/:messageId/retry
   * Retries a failed user message after respecting any upstream Retry-After delay.
   */
  retryMessage: asyncHandler(async (req: Request, res: Response) => {
    const { messageId } = parseOrThrow(messageIdParamSchema, req.params);

    const message = await ChatMessage.findById(messageId);
    if (!message) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Message not found",
      });
    }

    if (message.role !== "user" || message.status !== "failed") {
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: "Only failed user messages can be retried",
      });
    }

    if (
      message.error?.code &&
      NON_RETRYABLE_ERROR_CODES.has(message.error.code)
    ) {
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: "This message cannot be retried",
      });
    }

    if (message.error?.retryAfter && message.updatedAt) {
      const retryAvailableAt =
        message.updatedAt.getTime() + message.error.retryAfter * 1000;
      const remainingSeconds = Math.ceil(
        (retryAvailableAt - Date.now()) / 1000
      );
      if (remainingSeconds > 0) {
        res.setHeader("Retry-After", String(remainingSeconds));
        res.status(StatusCodes.TOO_MANY_REQUESTS).json({
          message: `Please wait ${remainingSeconds}s before retrying.`,
          retryAfter: remainingSeconds,
        });
        return;
      }
    }

    message.attempts += 1;
    message.error = undefined;
    message.status = "pending";
    await message.save();

    await enqueueSupportChatJob({
      sessionId: message.sessionId,
      messageId: String(message._id),
    });

    res.status(StatusCodes.ACCEPTED).json({
      message: toPublicChatMessage(message),
    });
  }),

  /**
   * POST /api/chat/messages/:messageId/rate
   * Submits a helpful/not-helpful rating to Helpline API and broadcasts message.rated SSE.
   */
  rateMessage: asyncHandler(async (req: Request, res: Response) => {
    const { messageId } = parseOrThrow(messageIdParamSchema, req.params);
    const { helpful } = parseOrThrow(rateMessageSchema, req.body);

    const message = await ChatMessage.findById(messageId);
    if (!message) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Message not found",
      });
    }

    if (message.role !== "assistant" || !message.queryId) {
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: "This message does not support rating",
      });
    }

    try {
      await HelplineService.rateReply({
        queryId: message.queryId,
        helpful,
      });
    } catch (err: unknown) {
      const parsed = parseHelplineError(err);
      throw new ApiError({
        status: parsed.code,
        message: parsed.message,
      });
    }

    message.rating = {
      helpful,
      ratedAt: new Date(),
    };
    await message.save();

    await supportChatSse.publish(message.sessionId, "message.rated", {
      messageId: String(message._id),
      helpful,
    });

    res.status(StatusCodes.OK).json({
      ok: true,
      helpful,
    });
  }),

  /**
   * GET /api/chat/history/:sessionId
   * Returns all saved messages for the session sorted by createdAt ascending.
   */
  getHistory: asyncHandler(async (req: Request, res: Response) => {
    const { sessionId } = parseOrThrow(sessionIdParamSchema, req.params);

    const messages = await ChatMessage.find({ sessionId })
      .sort({ createdAt: 1, _id: 1 })
      .lean();

    res.status(StatusCodes.OK).json({
      messages: messages.map(toPublicChatMessage),
    });
  }),
};
