import { Queue } from "bullmq";
import type { PomWebhookPayload } from "./pom.dto.js";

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

export const POM_WEBHOOK_QUEUE_NAME = "pom-webhook-events-queue";

export const pomWebhookQueue = new Queue<PomWebhookPayload>(
  POM_WEBHOOK_QUEUE_NAME,
  {
    connection: parsedConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: "exponential",
        delay: 500,
      },
      removeOnComplete: {
        count: 2000,
      },
      removeOnFail: {
        count: 5000,
      },
    },
  }
);
