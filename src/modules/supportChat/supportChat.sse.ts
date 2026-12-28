import type { Response } from "express";
import { createClient, type RedisClientType } from "redis";

export type SupportChatSseEvent =
  | "message.status"
  | "message.created"
  | "message.rated";

interface PubSubEnvelope {
  event: SupportChatSseEvent;
  data: unknown;
}

const CHANNEL_PREFIX = "chat:session:";
const HEARTBEAT_INTERVAL_MS = 25_000;

function getChannelName(sessionId: string): string {
  return `${CHANNEL_PREFIX}${sessionId}`;
}

class SupportChatSseManager {
  private clientsBySession = new Map<string, Set<Response>>();
  private subscriber: RedisClientType | null = null;
  private publisher: RedisClientType | null = null;
  private isInitialized = false;
  private subscribedChannels = new Set<string>();

  async init(): Promise<void> {
    if (this.isInitialized) return;
    this.isInitialized = true;

    const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";

    try {
      const socketOptions = {
        reconnectStrategy: (retries: number) =>
          Math.min(retries * 250, 5000),
        connectTimeout: 5000,
      };

      this.publisher = createClient({ url: redisUrl, socket: socketOptions });
      this.subscriber = createClient({ url: redisUrl, socket: socketOptions });

      this.publisher.on("error", (err) => {
        console.warn(`[SupportChatSSE] Redis publisher error: ${err.message}`);
      });

      this.subscriber.on("error", (err) => {
        console.warn(`[SupportChatSSE] Redis subscriber error: ${err.message}`);
      });

      this.subscriber.on("ready", () => {
        void this.resubscribeActiveChannels();
      });

      await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
      console.log("[SupportChatSSE] Redis Pub/Sub connected.");
    } catch (err: any) {
      console.warn(
        `[SupportChatSSE] Redis Pub/Sub unavailable (${err.message}). Falling back to local in-memory broadcast.`
      );
    }
  }

  private async resubscribeActiveChannels(): Promise<void> {
    if (!this.subscriber?.isOpen) return;

    for (const sessionId of this.clientsBySession.keys()) {
      const channel = getChannelName(sessionId);
      try {
        await this.subscriber.subscribe(channel, (rawMessage) => {
          this.handleIncomingPubSub(sessionId, rawMessage);
        });
        this.subscribedChannels.add(channel);
      } catch (err: any) {
        console.warn(
          `[SupportChatSSE] Failed to resubscribe ${channel}: ${err.message}`
        );
      }
    }
  }

  private handleIncomingPubSub(sessionId: string, rawMessage: string): void {
    try {
      const parsed = JSON.parse(rawMessage) as PubSubEnvelope;
      this.writeToLocalClients(sessionId, parsed.event, parsed.data);
    } catch (err: any) {
      console.warn(
        `[SupportChatSSE] Failed to parse Pub/Sub payload: ${err.message}`
      );
    }
  }

  private writeToLocalClients(
    sessionId: string,
    event: SupportChatSseEvent,
    data: unknown
  ): void {
    const clients = this.clientsBySession.get(sessionId);
    if (!clients || clients.size === 0) return;

    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      if (!res.writableEnded) {
        res.write(payload);
      }
    }
  }

  async addClient(sessionId: string, res: Response): Promise<void> {
    if (!this.isInitialized) {
      await this.init();
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let clients = this.clientsBySession.get(sessionId);
    const isFirstLocalClient = !clients || clients.size === 0;
    if (!clients) {
      clients = new Set<Response>();
      this.clientsBySession.set(sessionId, clients);
    }
    clients.add(res);

    const channel = getChannelName(sessionId);
    if (
      isFirstLocalClient &&
      this.subscriber?.isOpen &&
      !this.subscribedChannels.has(channel)
    ) {
      try {
        await this.subscriber.subscribe(channel, (rawMessage) => {
          this.handleIncomingPubSub(sessionId, rawMessage);
        });
        this.subscribedChannels.add(channel);
      } catch (err: any) {
        console.warn(
          `[SupportChatSSE] Failed to subscribe to ${channel}: ${err.message}`
        );
      }
    }

    // Send initial comment so proxies/clients immediately establish the stream
    if (!res.writableEnded) {
      res.write(`: connected\n\n`);
    }

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: heartbeat\n\n`);
      }
    }, HEARTBEAT_INTERVAL_MS);

    res.on("close", () => {
      clearInterval(heartbeat);
      void this.removeClient(sessionId, res);
    });
  }

  private async removeClient(sessionId: string, res: Response): Promise<void> {
    const clients = this.clientsBySession.get(sessionId);
    if (!clients) return;

    clients.delete(res);
    if (clients.size > 0) return;

    this.clientsBySession.delete(sessionId);
    const channel = getChannelName(sessionId);

    if (this.subscriber?.isOpen && this.subscribedChannels.has(channel)) {
      try {
        await this.subscriber.unsubscribe(channel);
      } catch (err: any) {
        console.warn(
          `[SupportChatSSE] Failed to unsubscribe ${channel}: ${err.message}`
        );
      } finally {
        this.subscribedChannels.delete(channel);
      }
    }
  }

  async publish(
    sessionId: string,
    event: SupportChatSseEvent,
    data: unknown
  ): Promise<void> {
    if (!this.isInitialized) {
      await this.init();
    }

    const channel = getChannelName(sessionId);
    const envelope: PubSubEnvelope = { event, data };

    if (this.publisher?.isOpen) {
      try {
        await this.publisher.publish(channel, JSON.stringify(envelope));
        return;
      } catch (err: any) {
        console.warn(
          `[SupportChatSSE] Redis publish failed for ${channel}: ${err.message}`
        );
      }
    }

    // Fallback to local broadcast if Redis publisher is unavailable
    this.writeToLocalClients(sessionId, event, data);
  }
}

export const supportChatSse = new SupportChatSseManager();
