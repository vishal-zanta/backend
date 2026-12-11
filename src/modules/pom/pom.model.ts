import mongoose, { Schema, Document } from "mongoose";

export interface IPomWebhookLog extends Document {
  grievanceId: string;
  grievance?: mongoose.Types.ObjectId;
  mobileNumber: string;
  callStatus: string;
  dialerResponse: string | number | Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const pomWebhookLogSchema = new Schema<IPomWebhookLog>(
  {
    grievanceId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    grievance: {
      type: Schema.Types.ObjectId,
      ref: "Grievance",
      required: false,
      index: true,
    },
    mobileNumber: {
      type: String,
      required: true,
      trim: true,
    },
    callStatus: {
      type: String,
      required: true,
      trim: true,
    },
    dialerResponse: {
      type: Schema.Types.Mixed,
      required: true,
    },
  },
  { timestamps: true }
);

pomWebhookLogSchema.index({ grievanceId: 1, createdAt: -1 });

export const PomWebhookLog = mongoose.model<IPomWebhookLog>(
  "PomWebhookLog",
  pomWebhookLogSchema
);

export interface IPomOutboundLog extends Document {
  grievanceId: string;
  grievance?: mongoose.Types.ObjectId;
  contactListId?: string;
  userContactID?: string;
  phoneNumber1?: string;
  ivrLanguage?: "hi" | "en";
  status: "SUCCESS" | "FAILED" | "SKIPPED";
  response?: unknown;
  errorMessage?: string;
  createdAt: Date;
  updatedAt: Date;
}

const pomOutboundLogSchema = new Schema<IPomOutboundLog>(
  {
    grievanceId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    grievance: {
      type: Schema.Types.ObjectId,
      ref: "Grievance",
      required: false,
      index: true,
    },
    contactListId: {
      type: String,
      trim: true,
    },
    userContactID: {
      type: String,
      trim: true,
    },
    phoneNumber1: {
      type: String,
      trim: true,
    },
    ivrLanguage: {
      type: String,
      enum: ["hi", "en"],
    },
    status: {
      type: String,
      enum: ["SUCCESS", "FAILED", "SKIPPED"],
      required: true,
    },
    response: {
      type: Schema.Types.Mixed,
    },
    errorMessage: {
      type: String,
    },
  },
  { timestamps: true }
);

pomWebhookLogSchema.index({ grievanceId: 1, createdAt: -1 });

export const PomOutboundLog = mongoose.model<IPomOutboundLog>(
  "PomOutboundLog",
  pomOutboundLogSchema
);
