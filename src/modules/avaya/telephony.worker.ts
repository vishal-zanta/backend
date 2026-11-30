import { Worker, Job } from "bullmq";
import { TELEPHONY_QUEUE_NAME, TelephonyJobData } from "./telephony.queue.js";
import { AvayaController } from "./avaya.controller.js";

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

let telephonyWorker: Worker<TelephonyJobData> | null = null;

export const initTelephonyWorker = (): Worker<TelephonyJobData> => {
  if (telephonyWorker) {
    return telephonyWorker;
  }

  telephonyWorker = new Worker<TelephonyJobData>(
    TELEPHONY_QUEUE_NAME,
    async (job: Job<TelephonyJobData>) => {
      const data = job.data;
      console.log(`[TelephonyWorker] Processing job ${job.id} - event: ${data.event} ext: ${data.extension}`);
      await AvayaController.processTelephonyEvent(data);
    },
    {
      connection: parsedConnection,
      concurrency: 25, // Concurrently process up to 25 telephony events per worker
    }
  );

  telephonyWorker.on("completed", (job) => {
    // completed successfully
  });

  telephonyWorker.on("failed", (job, err) => {
    console.error(`[TelephonyWorker] Failed job ${job?.id} [${job?.data?.event}]: ${err.message}`);
  });

  console.log(`[TelephonyWorker] Worker initialized for queue: ${TELEPHONY_QUEUE_NAME}`);
  return telephonyWorker;
};
