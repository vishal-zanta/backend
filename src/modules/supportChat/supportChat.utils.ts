import type {
  ChatDeliveryStatus,
  ChatRole,
  HelplineDeclineReason,
  HelplineLang,
  HelplineReplyStatus,
  IChatContact,
  IChatError,
  IChatMessage,
  IChatRating,
} from "./supportChat.model.js";

export interface PublicChatMessage {
  _id: string;
  sessionId: string;
  role: ChatRole;
  text: string;
  status: ChatDeliveryStatus;
  error?: IChatError;
  replyStatus?: HelplineReplyStatus;
  contacts?: IChatContact[];
  options?: string[];
  lang?: HelplineLang;
  canRate?: boolean;
  rating?: IChatRating;
  createdAt: Date;
}

/**
 * Strips inline citation markers like [1], [2] from assistant text
 * since technical citations are omitted from public citizen responses.
 */
export function stripCitationMarkers(text: string): string {
  return text.replace(/[ \t\u202f]*\[\d{1,2}\]/g, "").trim();
}

/**
 * Projects a ChatMessage document into a clean, citizen-facing payload
 * without technical/internal fields (citations, queryId, asof, attempts, declineReason).
 */
export function toPublicChatMessage(
  msg: Pick<
    IChatMessage,
    | "_id"
    | "sessionId"
    | "role"
    | "text"
    | "status"
    | "error"
    | "replyStatus"
    | "contacts"
    | "options"
    | "lang"
    | "queryId"
    | "rating"
    | "createdAt"
  >
): PublicChatMessage {
  const base: PublicChatMessage = {
    _id: String(msg._id),
    sessionId: msg.sessionId,
    role: msg.role,
    text: msg.text,
    status: msg.status,
    createdAt: msg.createdAt,
  };

  if (msg.role === "user") {
    if (msg.status === "failed" && msg.error) {
      base.error = msg.error;
    }
    return base;
  }

  return {
    ...base,
    replyStatus: msg.replyStatus,
    lang: msg.lang,
    contacts: msg.contacts ?? [],
    options: msg.options ?? [],
    canRate: Boolean(msg.queryId),
    rating: msg.rating,
  };
}

const DECLINE_MESSAGES = {
  off_topic: {
    en: "Sorry, I can only help with questions about the helpline's services.",
    hinglish:
      "Maaf kijiye, main sirf helpline ki services ke baare mein madad kar sakta hoon.",
    hi: "क्षमा करें, मैं सिर्फ़ हेल्पलाइन की सेवाओं के बारे में मदद कर सकता हूँ।",
  },
  fallback: {
    en: "Sorry, I don't have information on that in the helpline's documents. Please choose another question, or call the helpline on 1100.",
    hinglish:
      "Maaf kijiye, iske baare mein helpline ke documents mein jaankari nahi hai. Koi aur sawaal chuniye, ya helpline 1100 par call kijiye.",
    hi: "क्षमा करें, इसके बारे में हेल्पलाइन के दस्तावेज़ों में जानकारी नहीं है। कोई और सवाल चुनिए, या हेल्पलाइन 1100 पर कॉल कीजिए।",
  },
} as const;

/**
 * Returns the exact localized fixed decline message for a declined Helpline reply.
 */
export function getFixedDeclineMessage(
  lang?: HelplineLang,
  reason?: HelplineDeclineReason
): string {
  const safeLang: HelplineLang =
    lang === "hi" || lang === "hinglish" || lang === "en" ? lang : "en";
  const bucket =
    reason === "off_topic"
      ? DECLINE_MESSAGES.off_topic
      : DECLINE_MESSAGES.fallback;
  return bucket[safeLang];
}

/**
 * Strips common Indian PII patterns (Aadhaar numbers, phone numbers, bank/account numbers)
 * before persisting or forwarding chat messages to the upstream Helpline API.
 */
export function stripPii(input: string): string {
  return (
    input
      // 12-digit Aadhaar numbers (e.g. 1234 5678 9012, 1234-5678-9012, 123456789012)
      .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[REDACTED_AADHAAR]")
      // Indian phone numbers with optional +91 / 91 / 0 prefix and separators
      .replace(
        /(?:\+91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}\b/g,
        "[REDACTED_PHONE]"
      )
      // Bank / account numbers (9 to 18 digits)
      .replace(/\b\d{9,18}\b/g, "[REDACTED_ACCOUNT]")
      .trim()
  );
}

/**
 * Parses BullMQ Redis connection options from REDIS_URL.
 */
export function getBullMqConnectionOptions() {
  const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
  try {
    const url = new URL(redisUrl);
    return {
      host: url.hostname,
      port: parseInt(url.port || "6379", 10),
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      maxRetriesPerRequest: null as null,
    };
  } catch {
    return {
      host: "127.0.0.1",
      port: 6379,
      maxRetriesPerRequest: null as null,
    };
  }
}
