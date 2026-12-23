import mongoose, { Schema, Document } from "mongoose";

export type TaskPriority = "LOW" | "MEDIUM" | "HIGH";
export type TaskGrievanceModel = "Grievance" | "ExternalGrievance";

export interface ITask extends Document {
  cce: mongoose.Types.ObjectId;
  grievance: mongoose.Types.ObjectId | null;
  grievanceModel: TaskGrievanceModel;
  title: string;
  notes: string;
  isCompleted: boolean;
  completedAt: Date | null;
  priority: TaskPriority;
  dueDate: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const taskSchema = new Schema<ITask>(
  {
    cce: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    grievance: {
      type: Schema.Types.ObjectId,
      refPath: "grievanceModel",
      default: null,
      index: true,
    },
    grievanceModel: {
      type: String,
      enum: ["Grievance", "ExternalGrievance"],
      default: "Grievance",
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    notes: {
      type: String,
      default: "",
      trim: true,
      maxlength: 5000,
    },
    isCompleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    priority: {
      type: String,
      enum: ["LOW", "MEDIUM", "HIGH"],
      default: "MEDIUM",
    },
    dueDate: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

taskSchema.index({ cce: 1, isCompleted: 1, createdAt: -1 });
taskSchema.index({ cce: 1, grievance: 1, createdAt: -1 });

export const Task = mongoose.model<ITask>("Task", taskSchema);
