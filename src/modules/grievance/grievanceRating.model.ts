import mongoose, { Schema, Document } from "mongoose";

export interface IGrievanceRating extends Document {
  grievance: mongoose.Types.ObjectId;
  citizen?: mongoose.Types.ObjectId;
  submittedBy?: {
    id: mongoose.Types.ObjectId;
    role: string;
    name?: string;
  };
  easeOfRegistering?: number;
  portalUserFriendliness?: number;
  processingTime?: number;
  communicationAndUpdates?: number;
  actionTakenForResolution?: number;
  overallSatisfaction: number;
  feedbackText?: string;
  createdAt: Date;
  updatedAt: Date;
}

const starRatingField = {
  type: Number,
  min: 1,
  max: 5,
};

const GrievanceRatingSchema = new Schema<IGrievanceRating>(
  {
    grievance: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Grievance",
      required: true,
      unique: true,
      index: true,
    },
    citizen: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Citizen",
      index: true,
    },
    submittedBy: {
      id: { type: mongoose.Schema.Types.ObjectId },
      role: { type: String },
      name: { type: String },
    },
    // 1. Ease of registering grievance
    easeOfRegistering: starRatingField,
    // 2. User-friendliness of the portal
    portalUserFriendliness: starRatingField,
    // 3. Time taken to process grievance
    processingTime: starRatingField,
    // 4. Communication and grievance status updates
    communicationAndUpdates: starRatingField,
    // 5. Action taken for grievance resolution
    actionTakenForResolution: starRatingField,
    // 6. Overall satisfaction with Sahyog Portal (mapped to Grievance.rating)
    overallSatisfaction: {
      ...starRatingField,
      required: true,
    },
    feedbackText: {
      type: String,
    },
  },
  { timestamps: true },
);

export const GrievanceRating = mongoose.model<IGrievanceRating>(
  "GrievanceRating",
  GrievanceRatingSchema,
);
