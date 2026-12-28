import { Queue } from "bullmq";
import { getBullMqConnectionOptions } from "./supportChat.utils.js";

export interface SupportChatJobData {
  sessionId: string;
  messageId: string;
}

export const SUPPORT_CHAT_QUEUE_NAME = "support-chat-messages";

export const supportChatQueue = new Queue<SupportChatJobData>(
  SUPPORT_CHAT_QUEUE_NAME,
  {
    connection: getBullMqConnectionOptions(),
    defaultJobOptions: {
      // Manual user-triggered retry via POST /api/chat/messages/:messageId/retry
      attempts: 1,
      removeOnComplete: {
        count: 1000,
      },
      removeOnFail: {
        count: 5000,
      },
    },
  }
);

export async function enqueueSupportChatJob(
  data: SupportChatJobData
): Promise<void> {
  await supportChatQueue.add("process-support-chat-message", data);
}
