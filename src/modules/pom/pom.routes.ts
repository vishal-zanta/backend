import crypto from "crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { StatusCodes } from "http-status-codes";
import { ApiError } from "../../middlewares/errorHandler.js";
import { PomController } from "./pom.controller.js";

const router = Router();

/**
 * Validates the static POM webhook API key configured in POM_WEBHOOK_API_KEY.
 */
function verifyPomWebhookKey(req: Request, _res: Response, next: NextFunction) {
  const expectedKey = process.env.POM_WEBHOOK_API_KEY;
  if (!expectedKey) {
    throw new ApiError({
      status: StatusCodes.INTERNAL_SERVER_ERROR,
      message: "POM webhook API key is not configured.",
    });
  }

  const providedKey = req.headers["x-api-key"];
  if (typeof providedKey !== "string" || !providedKey) {
    throw new ApiError({
      status: StatusCodes.UNAUTHORIZED,
      message: "POM webhook API key is missing.",
    });
  }

  const expectedBuf = Buffer.from(expectedKey);
  const providedBuf = Buffer.from(providedKey);
  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw new ApiError({
      status: StatusCodes.UNAUTHORIZED,
      message: "Invalid POM webhook API key.",
    });
  }

  next();
}

// Webhook endpoint for Avaya POM dialer callbacks
router.post("/webhook", verifyPomWebhookKey, PomController.handleWebhook);

export default router;
