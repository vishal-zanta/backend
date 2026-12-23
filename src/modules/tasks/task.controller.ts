import type { Request, Response } from "express";
import mongoose from "mongoose";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import ApiResponse from "../../utils/apiResponse.js";
import { Grievance } from "../grievance/grievance.model.js";
import { ExternalGrievance } from "../externalGrievance/externalGrievance.model.js";
import { Task, type TaskGrievanceModel } from "./task.model.js";
import {
  createTaskSchema,
  listTasksQuerySchema,
  updateTaskSchema,
} from "./task.dto.js";

const GRIEVANCE_POPULATE_FIELDS =
  "grievanceId status assignedPriority citizenInfo.fullName citizenInfo.mobile internalId externalComplaintId departmentCode mobile apiSyncStatus";

function parseWithSchema<T extends z.ZodTypeAny>(
  schema: T,
  payload: unknown
): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) =>
        issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message
      )
      .join(", ");
    throw new ApiError({
      status: StatusCodes.BAD_REQUEST,
      message: `Validation failed: ${message}`,
    });
  }
  return result.data;
}

function getAuthenticatedCceId(req: Request): mongoose.Types.ObjectId {
  const userId = req.user?.id;
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
    throw new ApiError({
      status: StatusCodes.UNAUTHORIZED,
      message: "Authenticated user not found",
    });
  }
  return new mongoose.Types.ObjectId(userId);
}

function parseTaskIdParam(req: Request): string {
  const id = req.params.id as string;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ApiError({
      status: StatusCodes.BAD_REQUEST,
      message: "Invalid task id",
    });
  }
  return id;
}

async function resolveGrievanceRef(
  grievanceId: string,
  grievanceType?: "INTERNAL" | "EXTERNAL"
): Promise<TaskGrievanceModel> {
  if (grievanceType === "EXTERNAL") {
    const extExists = await ExternalGrievance.exists({ _id: grievanceId });
    if (extExists) return "ExternalGrievance";
  } else if (grievanceType === "INTERNAL") {
    const intExists = await Grievance.exists({ _id: grievanceId });
    if (intExists) return "Grievance";
  } else {
    const [intExists, extExists] = await Promise.all([
      Grievance.exists({ _id: grievanceId }),
      ExternalGrievance.exists({ _id: grievanceId }),
    ]);
    if (intExists) return "Grievance";
    if (extExists) return "ExternalGrievance";
  }

  throw new ApiError({
    status: StatusCodes.NOT_FOUND,
    message: "Referenced grievance not found",
  });
}

export class TaskController {
  /**
   * Create a new task for the logged-in CCE (optionally referencing a grievance)
   */
  static createTask = asyncHandler(async (req: Request, res: Response) => {
    const cceId = getAuthenticatedCceId(req);
    const body = parseWithSchema(createTaskSchema, req.body);

    let grievanceModel: TaskGrievanceModel = "Grievance";
    if (body.grievanceId) {
      grievanceModel = await resolveGrievanceRef(
        body.grievanceId,
        body.grievanceType
      );
    }

    const task = await Task.create({
      cce: cceId,
      title: body.title,
      notes: body.notes,
      grievance: body.grievanceId ?? null,
      grievanceModel,
      priority: body.priority,
      dueDate: body.dueDate ?? null,
    });

    await task.populate("grievance", GRIEVANCE_POPULATE_FIELDS);

    new ApiResponse({
      res,
      status: StatusCodes.CREATED,
      message: "Task created successfully",
      data: task,
    });
  });

  /**
   * List tasks belonging strictly to the logged-in CCE
   */
  static getMyTasks = asyncHandler(async (req: Request, res: Response) => {
    const cceId = getAuthenticatedCceId(req);
    const query = parseWithSchema(listTasksQuerySchema, req.query);

    const filter: Record<string, unknown> = { cce: cceId };

    if (query.isCompleted !== undefined) {
      filter.isCompleted = query.isCompleted;
    }
    if (query.grievanceId) {
      filter.grievance = new mongoose.Types.ObjectId(query.grievanceId);
    }
    if (query.priority) {
      filter.priority = query.priority;
    }
    if (query.search) {
      const escaped = query.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escaped, "i");
      filter.$or = [{ title: regex }, { notes: regex }];
    }

    const skip = (query.page - 1) * query.limit;

    const [tasks, total] = await Promise.all([
      Task.find(filter)
        .populate("grievance", GRIEVANCE_POPULATE_FIELDS)
        .sort({ isCompleted: 1, createdAt: -1 })
        .skip(skip)
        .limit(query.limit)
        .lean(),
      Task.countDocuments(filter),
    ]);

    new ApiResponse({
      res,
      status: StatusCodes.OK,
      message: "Tasks fetched successfully",
      data: {
        tasks,
        pagination: {
          page: query.page,
          limit: query.limit,
          total,
          totalPages: Math.ceil(total / query.limit) || 1,
        },
      },
    });
  });

  /**
   * Get a single task owned by the logged-in CCE
   */
  static getTaskById = asyncHandler(async (req: Request, res: Response) => {
    const cceId = getAuthenticatedCceId(req);
    const taskId = parseTaskIdParam(req);

    const task = await Task.findOne({ _id: taskId, cce: cceId })
      .populate("grievance", GRIEVANCE_POPULATE_FIELDS)
      .lean();

    if (!task) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Task not found",
      });
    }

    new ApiResponse({
      res,
      status: StatusCodes.OK,
      message: "Task fetched successfully",
      data: task,
    });
  });

  /**
   * Update a task owned by the logged-in CCE
   */
  static updateTask = asyncHandler(async (req: Request, res: Response) => {
    const cceId = getAuthenticatedCceId(req);
    const taskId = parseTaskIdParam(req);
    const body = parseWithSchema(updateTaskSchema, req.body);

    const updateFields: Record<string, unknown> = {};
    if (body.grievanceId) {
      updateFields.grievanceModel = await resolveGrievanceRef(
        body.grievanceId,
        body.grievanceType
      );
    } else if (body.grievanceId === null) {
      updateFields.grievanceModel = "Grievance";
    }

    if (body.title !== undefined) updateFields.title = body.title;
    if (body.notes !== undefined) updateFields.notes = body.notes;
    if (body.grievanceId !== undefined) updateFields.grievance = body.grievanceId;
    if (body.priority !== undefined) updateFields.priority = body.priority;
    if (body.dueDate !== undefined) updateFields.dueDate = body.dueDate;
    if (body.isCompleted !== undefined) {
      updateFields.isCompleted = body.isCompleted;
      updateFields.completedAt = body.isCompleted ? new Date() : null;
    }

    const task = await Task.findOneAndUpdate(
      { _id: taskId, cce: cceId },
      { $set: updateFields },
      { new: true, runValidators: true }
    ).populate("grievance", GRIEVANCE_POPULATE_FIELDS);

    if (!task) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Task not found",
      });
    }

    new ApiResponse({
      res,
      status: StatusCodes.OK,
      message: "Task updated successfully",
      data: task,
    });
  });

  /**
   * Toggle a task between done and undone
   */
  static toggleTaskCompletion = asyncHandler(
    async (req: Request, res: Response) => {
      const cceId = getAuthenticatedCceId(req);
      const taskId = parseTaskIdParam(req);

      const task = await Task.findOne({ _id: taskId, cce: cceId });
      if (!task) {
        throw new ApiError({
          status: StatusCodes.NOT_FOUND,
          message: "Task not found",
        });
      }

      task.isCompleted = !task.isCompleted;
      task.completedAt = task.isCompleted ? new Date() : null;
      await task.save();
      await task.populate("grievance", GRIEVANCE_POPULATE_FIELDS);

      new ApiResponse({
        res,
        status: StatusCodes.OK,
        message: task.isCompleted
          ? "Task marked as done"
          : "Task marked as undone",
        data: task,
      });
    }
  );

  /**
   * Delete a task owned by the logged-in CCE
   */
  static deleteTask = asyncHandler(async (req: Request, res: Response) => {
    const cceId = getAuthenticatedCceId(req);
    const taskId = parseTaskIdParam(req);

    const deleted = await Task.findOneAndDelete({ _id: taskId, cce: cceId }).lean();
    if (!deleted) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Task not found",
      });
    }

    new ApiResponse({
      res,
      status: StatusCodes.OK,
      message: "Task deleted successfully",
      data: { id: taskId },
    });
  });
}
