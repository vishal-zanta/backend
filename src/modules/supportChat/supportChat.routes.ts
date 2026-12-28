import { Router } from "express";
import { SupportChatController } from "./supportChat.controller.js";
import {
  chatReadLimiter,
  chatSendLimiter,
  chatStreamLimiter,
} from "./supportChat.rateLimiter.js";

const router = Router();

router.get("/welcome", chatReadLimiter, SupportChatController.getWelcome);
router.get(
  "/stream/:sessionId",
  chatStreamLimiter,
  SupportChatController.streamSession
);
router.post("/send", chatSendLimiter, SupportChatController.sendMessage);
router.post(
  "/messages/:messageId/retry",
  chatSendLimiter,
  SupportChatController.retryMessage
);
router.post(
  "/messages/:messageId/rate",
  chatReadLimiter,
  SupportChatController.rateMessage
);
router.get(
  "/history/:sessionId",
  chatReadLimiter,
  SupportChatController.getHistory
);

export default router;
