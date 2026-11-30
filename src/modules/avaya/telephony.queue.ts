import { Queue } from "bullmq";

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

export const TELEPHONY_QUEUE_NAME = "telephony-events-queue";

export interface TelephonyJobData {
  event: string;
  extension: string;
  callerId?: string;
  calledId?: string;
  status?: string;
  durationSeconds?: number;
  timestamp?: string;
  nodeId?: string;
}

export const telephonyQueue = new Queue<TelephonyJobData>(TELEPHONY_QUEUE_NAME, {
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
});
