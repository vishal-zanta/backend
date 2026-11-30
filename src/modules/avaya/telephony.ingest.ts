import { createClient } from "redis";
import { telephonyQueue } from "./telephony.queue.js";

const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const QUEUE_NAME = process.env.TELEPHONY_REDIS_QUEUE || "telephony:events:queue";

let isIngesting = false;

/**
 * Continuous non-blocking BRPOP loop reading raw telephony events from Redis List
 * and dispatching them into BullMQ telephonyQueue for load-balanced worker consumption.
 */
export const startTelephonyIngestion = async () => {
  if (isIngesting) return;
  isIngesting = true;

  const client = createClient({ url: redisUrl });

  client.on("error", (err) => {
    console.warn(`[Telephony Ingest] Redis client error: ${err.message}`);
  });

  try {
    await client.connect();
    console.log(`[Telephony Ingest] Connected to Redis. Consuming from queue: ${QUEUE_NAME}`);

    const runLoop = async () => {
      while (isIngesting) {
        try {
          // brPop with 5s timeout
          const res = await client.brPop(QUEUE_NAME, 5);
          if (res && res.element) {
            try {
              const payload = JSON.parse(res.element);
              const eventType = payload.event || "CALL_EVENT";
              const extension = payload.extension || "unknown";
              const timestamp = payload.timestamp || Date.now();
              const jobId = `tel-${extension}-${eventType}-${timestamp}`;

              await telephonyQueue.add(eventType, payload, {
                jobId, // BullMQ secondary deduplication guard
              });
            } catch (parseErr: any) {
              console.error("[Telephony Ingest] Failed to parse event JSON:", parseErr.message, res.element);
            }
          }
        } catch (loopErr: any) {
          // If connection was dropped or timed out, wait briefly before retrying
          console.warn("[Telephony Ingest] Loop error, retrying in 2s:", loopErr.message);
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    };

    runLoop();
  } catch (err: any) {
    console.error(`[Telephony Ingest] Could not start Redis ingestion: ${err.message}`);
    isIngesting = false;
  }
};
