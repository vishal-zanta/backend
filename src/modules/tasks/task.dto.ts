import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const taskPriorityEnum = z.enum(["LOW", "MEDIUM", "HIGH"]);

export const createTaskSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Title is required")
      .max(200, "Title must be at most 200 characters"),
    notes: z
      .string()
      .trim()
      .max(5000, "Notes must be at most 5000 characters")
      .optional()
      .default(""),
    grievanceId: z
      .string()
      .regex(objectIdRegex, "Invalid grievanceId format")
      .nullable()
      .optional(),
    grievanceType: z.enum(["INTERNAL", "EXTERNAL"]).optional(),
    priority: taskPriorityEnum.optional().default("MEDIUM"),
    dueDate: z.coerce.date().nullable().optional(),
  })
  .strict();

export const updateTaskSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Title cannot be empty")
      .max(200, "Title must be at most 200 characters")
      .optional(),
    notes: z
      .string()
      .trim()
      .max(5000, "Notes must be at most 5000 characters")
      .optional(),
    grievanceId: z
      .string()
      .regex(objectIdRegex, "Invalid grievanceId format")
      .nullable()
      .optional(),
    grievanceType: z.enum(["INTERNAL", "EXTERNAL"]).optional(),
    priority: taskPriorityEnum.optional(),
    dueDate: z.coerce.date().nullable().optional(),
    isCompleted: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided for update",
  });

export const listTasksQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    isCompleted: z
      .enum(["true", "false"])
      .transform((val) => val === "true")
      .optional(),
    grievanceId: z
      .string()
      .regex(objectIdRegex, "Invalid grievanceId format")
      .optional(),
    priority: taskPriorityEnum.optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict();

export type CreateTaskInput = z.infer<typeof createTaskSchema>;
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;
