import type { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import ApiResponse from "../../utils/apiResponse.js";
import { pomWebhookSchema } from "./pom.dto.js";
import { PomService } from "./pom.service.js";
import { pomWebhookQueue } from "./pom.queue.js";
import { isRedisAvailable } from "../../libs/redis.lib.js";

export class PomController {
  /**
   * Receive Avaya POM call status & dialer response webhook
   */
  static handleWebhook = asyncHandler(async (req: Request, res: Response) => {
    const validation = pomWebhookSchema.safeParse(req.body);
    if (!validation.success) {
      const firstIssue = validation.error.issues[0];
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: firstIssue
          ? `${firstIssue.path.join(".") || "body"}: ${firstIssue.message}`
          : "Invalid webhook payload",
      });
    }

    if (isRedisAvailable()) {
      try {
        const job = await pomWebhookQueue.add("pom-webhook", validation.data);
        return new ApiResponse({
          res,
          status: StatusCodes.OK,
          message: "Success",
          data: {
            received: true,
            queued: true,
            jobId: job.id ?? null,
            payload: validation.data,
          },
        });
      } catch (err) {
        console.error(
          "[POM] Queue enqueue failed, falling back to direct DB write:",
          err
        );
      }
    }

    const record = await PomService.recordWebhookEvent(validation.data);

    return new ApiResponse({
      res,
      status: StatusCodes.OK,
      message: "Success",
      data: {
        received: true,
        queued: false,
        recordId: record._id,
        payload: validation.data,
      },
    });
  });
}
