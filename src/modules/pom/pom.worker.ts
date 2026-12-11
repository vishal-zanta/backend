import { Worker, Job } from "bullmq";
import { POM_WEBHOOK_QUEUE_NAME } from "./pom.queue.js";
import type { PomWebhookPayload } from "./pom.dto.js";
import { PomService } from "./pom.service.js";

const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

let parsedConnection: any = {
  host: "127.0.0.1",
  port: 6379,
};

try {
  const url = new URL(redisUrl);
  parsedConnection = {
    host: url.hostname,
    port: parseInt(url.port || "6379", 10),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
  };
} catch {
  // Use default host & port
}

let pomWorker: Worker<PomWebhookPayload> | null = null;

export const initPomWorker = (): Worker<PomWebhookPayload> => {
  if (pomWorker) {
    return pomWorker;
  }

  pomWorker = new Worker<PomWebhookPayload>(
    POM_WEBHOOK_QUEUE_NAME,
    async (job: Job<PomWebhookPayload>) => {
      await PomService.recordWebhookEvent(job.data);
    },
    {
      connection: parsedConnection,
      concurrency: 25,
    }
  );

  pomWorker.on("failed", (job, err) => {
    console.error(
      `[PomWorker] Failed job ${job?.id} [grievanceId=${job?.data?.grievanceId}]: ${err.message}`
    );
  });

  console.log(
    `[PomWorker] Worker initialized for queue: ${POM_WEBHOOK_QUEUE_NAME}`
  );
  return pomWorker;
};
