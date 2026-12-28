import { Worker, Job } from "bullmq";
import { ChatMessage, type IChatMessage } from "./supportChat.model.js";
import {
  HelplineService,
  parseHelplineError,
  type HelplineHistoryTurn,
} from "./helpline.service.js";
import { supportChatSse } from "./supportChat.sse.js";
import {
  SUPPORT_CHAT_QUEUE_NAME,
  type SupportChatJobData,
} from "./supportChat.queue.js";
import {
  getBullMqConnectionOptions,
  getFixedDeclineMessage,
  stripCitationMarkers,
  toPublicChatMessage,
} from "./supportChat.utils.js";

let supportChatWorker: Worker<SupportChatJobData> | null = null;

/**
 * Builds up to the last 3 turns (oldest first) prior to the current user message.
 * Unanswered user turns are preserved with `a: ""`.
 */
async function buildConversationHistory(
  sessionId: string,
  currentUserMsg: IChatMessage
): Promise<HelplineHistoryTurn[]> {
  const priorMessages = await ChatMessage.find({
    sessionId,
    $or: [
      { createdAt: { $lt: currentUserMsg.createdAt } },
      {
        createdAt: currentUserMsg.createdAt,
        _id: { $lt: currentUserMsg._id },
      },
    ],
  })
    .sort({ createdAt: 1, _id: 1 })
    .select("role text")
    .lean();

  const turns: HelplineHistoryTurn[] = [];
  for (let i = 0; i < priorMessages.length; i++) {
    const msg = priorMessages[i];
    if (msg.role !== "user") continue;

    const nextMsg = priorMessages[i + 1];
    const answer =
      nextMsg && nextMsg.role === "assistant" ? nextMsg.text : "";

    turns.push({
      q: msg.text.slice(0, 500),
      a: answer.slice(0, 400),
    });
  }

  return turns.slice(-3);
}

async function processSupportChatJob(
  job: Job<SupportChatJobData>
): Promise<void> {
  const { sessionId, messageId } = job.data;

  const userMsg = await ChatMessage.findById(messageId);
  if (!userMsg || userMsg.role !== "user") {
    return;
  }

  userMsg.status = "processing";
  await userMsg.save();

  await supportChatSse.publish(sessionId, "message.status", {
    messageId: String(userMsg._id),
    status: "processing",
  });

  try {
    const history = await buildConversationHistory(sessionId, userMsg);
    const reply = await HelplineService.sendMessage({
      message: userMsg.text.slice(0, 500),
      history,
    });

    userMsg.status = "sent";
    userMsg.error = undefined;
    await userMsg.save();

    const rawAssistantText =
      reply.status === "declined"
        ? getFixedDeclineMessage(reply.lang, reply.reason)
        : reply.answer || reply.question || "";

    const assistantText = stripCitationMarkers(rawAssistantText);

    const assistantMsg = await ChatMessage.create({
      sessionId,
      role: "assistant",
      text: assistantText,
      status: "sent",
      queryId: reply.queryId ?? "",
      replyStatus: reply.status,
      declineReason: reply.reason,
      citations: reply.citations ?? [],
      contacts: reply.contacts ?? [],
      options: reply.options ?? [],
      lang: reply.lang,
      asof: reply.asof,
    });

    await supportChatSse.publish(sessionId, "message.status", {
      messageId: String(userMsg._id),
      status: "sent",
    });

    await supportChatSse.publish(
      sessionId,
      "message.created",
      toPublicChatMessage(assistantMsg)
    );
  } catch (err: unknown) {
    const parsedError = parseHelplineError(err);

    userMsg.status = "failed";
    userMsg.error = {
      code: parsedError.code,
      retryAfter: parsedError.retryAfter,
      message: parsedError.message,
    };
    await userMsg.save();

    await supportChatSse.publish(sessionId, "message.status", {
      messageId: String(userMsg._id),
      status: "failed",
      error: userMsg.error,
    });
  }
}

export function initSupportChatWorker(): Worker<SupportChatJobData> {
  if (supportChatWorker) {
    return supportChatWorker;
  }

  const concurrency = Math.max(
    1,
    Number(process.env.SUPPORT_CHAT_WORKER_CONCURRENCY) || 10
  );

  supportChatWorker = new Worker<SupportChatJobData>(
    SUPPORT_CHAT_QUEUE_NAME,
    processSupportChatJob,
    {
      connection: getBullMqConnectionOptions(),
      concurrency,
    }
  );

  supportChatWorker.on("failed", (job, err) => {
    console.error(
      `[SupportChatWorker] Job ${job?.id} failed: ${err.message}`
    );
  });

  console.log(
    `[SupportChatWorker] Worker initialized (concurrency=${concurrency})`
  );
  return supportChatWorker;
}
