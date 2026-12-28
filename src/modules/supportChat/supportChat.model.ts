import mongoose, { Schema, Document } from "mongoose";

export type ChatRole = "user" | "assistant";
export type ChatDeliveryStatus = "pending" | "processing" | "sent" | "failed";
export type HelplineReplyStatus = "answered" | "clarify" | "declined";
export type HelplineDeclineReason =
  | "off_topic"
  | "no_information"
  | "no_supporting_line";
export type HelplineLang = "en" | "hinglish" | "hi";

export interface IChatCitation {
  n: number;
  quote: string;
  source: {
    label: string;
    href: string | null;
  };
}

export interface IChatContact {
  kind: "phone" | "web" | "app" | string;
  value: string;
  href: string | null;
  label: string;
}

export interface IChatError {
  code?: number;
  retryAfter?: number;
  message?: string;
}

export interface IChatRating {
  helpful: boolean | null;
  ratedAt?: Date;
}

export interface IChatMessage extends Document {
  sessionId: string;
  role: ChatRole;
  text: string;
  status: ChatDeliveryStatus;
  attempts: number;
  error?: IChatError;
  queryId: string;
  replyStatus?: HelplineReplyStatus;
  declineReason?: HelplineDeclineReason;
  citations?: IChatCitation[];
  contacts?: IChatContact[];
  options?: string[];
  lang?: HelplineLang;
  asof?: string;
  rating: IChatRating;
  createdAt: Date;
  updatedAt: Date;
}

const chatMessageSchema = new Schema<IChatMessage>(
  {
    sessionId: { type: String, required: true, index: true },
    role: { type: String, enum: ["user", "assistant"], required: true },
    text: { type: String, required: true },

    // Delivery / Processing Status
    status: {
      type: String,
      enum: ["pending", "processing", "sent", "failed"],
      default: "pending",
    },
    attempts: { type: Number, default: 1 },
    error: {
      code: { type: Number },
      retryAfter: { type: Number },
      message: { type: String },
    },

    // Upstream Helpline Metadata (assistant messages)
    queryId: { type: String, default: "" },
    replyStatus: {
      type: String,
      enum: ["answered", "clarify", "declined"],
    },
    declineReason: {
      type: String,
      enum: ["off_topic", "no_information", "no_supporting_line"],
    },
    citations: [
      {
        _id: false,
        n: Number,
        quote: String,
        source: {
          label: String,
          href: { type: String, default: null },
        },
      },
    ],
    contacts: [
      {
        _id: false,
        kind: String,
        value: String,
        href: { type: String, default: null },
        label: String,
      },
    ],
    options: [String],
    lang: { type: String, enum: ["en", "hinglish", "hi"] },
    asof: String,

    // Per-Message Rating (assistant messages)
    rating: {
      helpful: { type: Boolean, default: null },
      ratedAt: { type: Date },
    },
  },
  {
    timestamps: true,
  }
);

chatMessageSchema.index({ sessionId: 1, createdAt: 1 });

export const ChatMessage = mongoose.model<IChatMessage>(
  "ChatMessage",
  chatMessageSchema
);
