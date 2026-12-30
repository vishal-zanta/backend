import mongoose from "mongoose";
import { Request, Response } from "express";
import { Grievance, IAttachment } from "./grievance.model.js";
import { StorageService } from "../../libs/storage.lib.js";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import ApiResponse from "../../utils/apiResponse.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import { buildPagination } from "../../utils/helpers.js";
import { validateRequestFields } from "../../utils/helpers.js";
import { NotificationService } from "../notifications/notification.service.js";
import { PomService } from "../pom/pom.service.js";
import exifr from "exifr";

import { GrievanceService } from "./grievance.service.js";
import { CaptchaService } from "../captcha/captcha.service.js";
import { Service } from "../services/service.model.js";
import { Department } from "../departments/department.model.js";
import { OfficerTagging } from "../officerTagging/officerTagging.model.js";
import { TimelineService } from "../timeline/timeline.service.js";
import { Timeline } from "../timeline/timeline.model.js";
import { timelineTemplates } from "../timeline/timeline.template.js";
import { GrievanceAnalyticLog } from "./grievanceAnalyticLog.model.js";
import { GrievanceRating } from "./grievanceRating.model.js";
import { ComplaintSource } from "../complaintSource/complaintSource.model.js";
import moment from "moment";
import {
  createGrievanceSchema,
  createGrievanceByAgentSchema,
  submitFeedbackSchema,
  reopenGrievanceSchema,
  cceDashboardAnalyticsQuerySchema,
  approveAndAutoAssignSchema,
} from "./grievance.validation.js";
import { User } from "../users/user.model.js";
import { FieldVisit } from "../fieldVisit/fieldVisit.model.js";
import { Option } from "../options/option.model.js";
import {
  DistrictModel,
  BlockModel,
  PanchayatModel,
  ThanaModel,
  VillageModel,
  UrbanLocalBodyModel,
  WardModel,
} from "../address/address.model.js";
import { AuditService } from "../audit/audit.service.js";
import { SlaConfig } from "../slaConfig/slaConfig.model.js";
import { ExternalGrievance } from "../externalGrievance/externalGrievance.model.js";
import { ExternalIntegrationService } from "../externalGrievance/integrationFactory.js";
import { WorkflowLevel } from "../workflowLevel/workflowLevel.model.js";
import { Call } from "../call/call.model.js";
import { Email } from "../email/email.model.js";

export interface DashboardDateRange {
  currentStart: Date;
  currentEnd: Date;
  lastStart: Date | null;
  lastEnd: Date | null;
  hasPreviousPeriod: boolean;
  formatStr: string;
  filterName: string;
}

export function resolveDashboardDateRange(query: {
  filter?: any;
  period?: any;
  fromDate?: any;
  toDate?: any;
  startDate?: any;
  endDate?: any;
}): DashboardDateRange {
  const fromStr = (query.fromDate || query.startDate || "").toString().trim();
  const toStr = (query.toDate || query.endDate || "").toString().trim();
  const rawFilter = (query.filter || query.period || "").toString().trim().toLowerCase();

  const now = new Date();

  // If custom date range is provided
  if (fromStr || toStr || rawFilter === "custom") {
    if (fromStr && !moment(fromStr, ["YYYY-MM-DD", "YYYY/MM/DD", moment.ISO_8601], true).isValid()) {
      throw new ApiError({
        status: 400,
        message: "Invalid fromDate format. Expected YYYY-MM-DD",
      });
    }

    if (toStr && !moment(toStr, ["YYYY-MM-DD", "YYYY/MM/DD", moment.ISO_8601], true).isValid()) {
      throw new ApiError({
        status: 400,
        message: "Invalid toDate format. Expected YYYY-MM-DD",
      });
    }

    const fromMom = fromStr
      ? moment(fromStr).startOf("day")
      : moment().subtract(7, "days").startOf("day");
    const toMom = toStr
      ? moment(toStr).endOf("day")
      : moment().endOf("day");

    if (fromMom.isAfter(toMom)) {
      throw new ApiError({
        status: 400,
        message: "fromDate must be before or equal to toDate",
      });
    }

    const currentStart = fromMom.toDate();
    const currentEnd = toMom.toDate();
    const durationMs = Math.max(1000 * 60, currentEnd.getTime() - currentStart.getTime());
    const lastStart = new Date(currentStart.getTime() - durationMs);
    const lastEnd = new Date(currentStart.getTime());

    const diffDays = Math.ceil(durationMs / (1000 * 60 * 60 * 24));
    let formatStr = "%Y-%m-%d";
    if (diffDays <= 2) {
      formatStr = "%Y-%m-%d %H:00";
    } else if (diffDays > 60) {
      formatStr = "%Y-%m";
    }

    return {
      currentStart,
      currentEnd,
      lastStart,
      lastEnd,
      hasPreviousPeriod: true,
      formatStr,
      filterName: "custom",
    };
  }

  // Standard presets
  switch (rawFilter) {
    case "daily":
    case "day":
    case "today": {
      const currentStart = moment().startOf("day").toDate();
      const currentEnd = moment().endOf("day").toDate();
      const lastStart = moment().subtract(1, "day").startOf("day").toDate();
      const lastEnd = moment().subtract(1, "day").endOf("day").toDate();
      return {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d %H:00",
        filterName: "daily",
      };
    }
    case "monthly":
    case "month": {
      const currentStart = moment().subtract(29, "days").startOf("day").toDate();
      const currentEnd = moment().endOf("day").toDate();
      const lastStart = moment().subtract(59, "days").startOf("day").toDate();
      const lastEnd = moment().subtract(30, "days").endOf("day").toDate();
      return {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d",
        filterName: "monthly",
      };
    }
    case "yearly":
    case "year": {
      const currentStart = moment().subtract(11, "months").startOf("month").toDate();
      const currentEnd = moment().endOf("day").toDate();
      const lastStart = moment().subtract(23, "months").startOf("month").toDate();
      const lastEnd = moment().subtract(12, "months").endOf("month").toDate();
      return {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod: true,
        formatStr: "%Y-%m",
        filterName: "yearly",
      };
    }
    case "lifetime":
    case "all": {
      const currentStart = new Date(0);
      const currentEnd = now;
      return {
        currentStart,
        currentEnd,
        lastStart: null,
        lastEnd: null,
        hasPreviousPeriod: false,
        formatStr: "%Y-%m",
        filterName: "lifetime",
      };
    }
    case "weekly":
    case "week":
    default: {
      const currentStart = moment().subtract(6, "days").startOf("day").toDate();
      const currentEnd = moment().endOf("day").toDate();
      const lastStart = moment().subtract(13, "days").startOf("day").toDate();
      const lastEnd = moment().subtract(7, "days").endOf("day").toDate();
      return {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d",
        filterName: "weekly",
      };
    }
  }
}

interface TrendBucket {
  key: string;
  label: string;
}

/**
 * Generates an ordered, gap-free list of time buckets matching `formatStr`
 * so line graphs show every day/hour/month in the selected filter (including 0s).
 */
function buildDashboardTrendBuckets(
  currentStart: Date,
  currentEnd: Date,
  formatStr: string,
  filterName: string,
  observedKeys: string[],
): TrendBucket[] {
  const buckets: TrendBucket[] = [];

  if (formatStr === "%Y-%m-%d %H:00") {
    const cur = moment(currentStart).utcOffset("+05:30").startOf("hour");
    const end = moment(currentEnd).utcOffset("+05:30").startOf("hour");
    while (cur.isSameOrBefore(end)) {
      buckets.push({
        key: cur.format("YYYY-MM-DD HH:00"),
        label: cur.format("HH:00"),
      });
      cur.add(1, "hour");
    }
    return buckets;
  }

  if (formatStr === "%Y-%m") {
    const end = moment(currentEnd).utcOffset("+05:30").startOf("month");
    let cur = moment(currentStart).utcOffset("+05:30").startOf("month");

    if (filterName === "lifetime") {
      const sortedKeys = observedKeys.filter(Boolean).sort();
      cur = sortedKeys.length > 0
        ? moment(sortedKeys[0], "YYYY-MM").startOf("month")
        : moment(end);
    }

    const totalMonths = end.diff(cur, "months") + 1;
    while (cur.isSameOrBefore(end, "month")) {
      buckets.push({
        key: cur.format("YYYY-MM"),
        label: totalMonths > 12 ? cur.format("MMM YYYY") : cur.format("MMM"),
      });
      cur.add(1, "month");
    }
    return buckets;
  }

  // Default: daily buckets ("%Y-%m-%d")
  const cur = moment(currentStart).utcOffset("+05:30").startOf("day");
  const end = moment(currentEnd).utcOffset("+05:30").startOf("day");
  while (cur.isSameOrBefore(end, "day")) {
    buckets.push({
      key: cur.format("YYYY-MM-DD"),
      label: cur.format("DD MMM"),
    });
    cur.add(1, "day");
  }
  return buckets;
}

/**
 * Maps CRM status query strings to an ExternalGrievance status filter.
 * When IN_PROGRESS is requested, matches all external statuses except PENDING
 * (and excludes RESOLVED/CLOSED unless explicitly requested).
 */
function buildExternalStatusFilter(status: string): Record<string, any> | undefined {
  const statusTokens = status
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  if (statusTokens.length === 0) return undefined;

  if (statusTokens.includes("IN_PROGRESS")) {
    const excludedStatuses: string[] = [];
    if (!statusTokens.includes("PENDING")) excludedStatuses.push("PENDING");
    if (!statusTokens.includes("RESOLVED")) excludedStatuses.push("RESOLVED");
    if (!statusTokens.includes("CLOSED")) excludedStatuses.push("CLOSED");

    return excludedStatuses.length > 0 ? { $nin: excludedStatuses } : undefined;
  }

  const extStatusList = new Set<string>();
  for (const s of statusTokens) {
    extStatusList.add(s);
    if (s === "RESOLVED" || s === "CLOSED") {
      extStatusList.add("RESOLVED");
      extStatusList.add("CLOSED");
    }
  }

  return { $in: Array.from(extStatusList) };
}

export class GrievanceController {
  /**
   * Get all calls and emails connected to a grievance
   */
  static getGrievanceCommunications = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;

      // Find grievance to ensure we have the correct ObjectId and string ID
      const orConditions: any[] = [{ grievanceId: id }];
      if (String(id).match(/^[0-9a-fA-F]{24}$/)) {
        orConditions.push({ _id: id });
      }

      const grievance = await Grievance.findOne({ $or: orConditions }).select(
        "_id grievanceId",
      );
      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found" });
      }

      // Fetch related calls
      const calls = await Call.find({
        $or: [
          { complaintId: grievance._id },
          { complaintIdString: grievance.grievanceId },
        ],
      })
        .populate("agent", "name userCode")
        .sort({ createdAt: -1 })
        .lean();

      // Fetch related emails
      const emails = await Email.find({
        $or: [
          { grievance: grievance._id },
          { complaintId: grievance.grievanceId },
        ],
      })
        .populate("assignTo", "name userCode")
        .sort({ receivedAt: -1 })
        .lean();

      return new ApiResponse({
        res,
        status: 200,
        data: { calls, emails },
        message: "Grievance communications fetched successfully",
      });
    },
  );

  /**
   * Add a remark to a grievance timeline
   */
  static addRemark = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { remark } = req.body;
    const user = (req as any).user;

    if (!remark || remark.trim().length === 0) {
      throw new ApiError({ status: 400, message: "Remark text is required" });
    }

    const orConditions: any[] = [{ grievanceId: id }];
    if (String(id).match(/^[0-9a-fA-F]{24}$/)) {
      orConditions.push({ _id: id });
    }
    const grievance = await Grievance.findOne({ $or: orConditions }).select(
      "_id",
    );
    if (!grievance) {
      throw new ApiError({ status: 404, message: "Grievance not found" });
    }

    const event = await TimelineService.logEvent({
      grievanceId: grievance._id,
      type: "REMARK_ADDED",
      actor: {
        id: user.id || user._id,
        name: user.name,
        role: user.roles?.[0]?.level || "Officer",
      },
      metadata: timelineTemplates.REMARK_ADDED(remark),
    });

    return new ApiResponse({
      res,
      status: 201,
      data: event,
      message: "Remark added successfully",
    });
  });

  /**
   * Edit a previously added remark (allowed only within 2 hours by the same user)
   */
  static editRemark = asyncHandler(async (req: Request, res: Response) => {
    const { timelineId } = req.params;
    const { remark } = req.body;
    const user = (req as any).user;

    if (!remark || remark.trim().length === 0) {
      throw new ApiError({
        status: 400,
        message: "New remark text is required",
      });
    }

    // Must import Timeline from timeline.model.ts in the file
    // Doing it dynamically here or we can just import at the top later.
    // Actually we will import it at the top of grievance.controller.ts shortly.
    const { Timeline } = await import("../timeline/timeline.model.js");

    const timelineEvent = await Timeline.findById(timelineId);
    if (!timelineEvent) {
      throw new ApiError({ status: 404, message: "Timeline event not found" });
    }

    if (timelineEvent.type !== "REMARK_ADDED") {
      throw new ApiError({
        status: 400,
        message: "Only REMARK_ADDED events can be edited",
      });
    }

    // Check ownership
    const actorId = timelineEvent.actor?.id?.toString();
    const userId = (user.id || user._id).toString();
    if (actorId !== userId) {
      throw new ApiError({
        status: 403,
        message: "You are not authorized to edit this remark",
      });
    }

    // Check time limit (2 hours)
    const TWO_HOURS_IN_MS = 2 * 60 * 60 * 1000;
    const now = new Date().getTime();
    const createdAt = new Date(timelineEvent.createdAt).getTime();
    if (now - createdAt > TWO_HOURS_IN_MS) {
      throw new ApiError({
        status: 403,
        message: "Remarks can only be edited within 2 hours of creation",
      });
    }

    // Archive old remark in history
    const oldRemarkText =
      timelineEvent.metadata?.remarkText || timelineEvent.metadata?.description;
    const history = timelineEvent.metadata?.editHistory || [];
    history.push({
      oldRemark: oldRemarkText,
      editedAt: new Date(),
    });

    // Update with new template
    timelineEvent.metadata = {
      ...timelineEvent.metadata,
      ...timelineTemplates.REMARK_ADDED(remark, true),
      editHistory: history,
    };

    // Since metadata is Mixed, tell mongoose it changed
    timelineEvent.markModified("metadata");
    await timelineEvent.save();

    return new ApiResponse({
      res,
      status: 200,
      data: timelineEvent,
      message: "Remark updated successfully",
    });
  });
  private static async validateReferences(data: any) {
    const checks: Promise<any>[] = [];

    if (data.classification?.department) {
      checks.push(
        Department.exists({ _id: data.classification.department }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid classification.department: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.classification?.service) {
      checks.push(
        Service.exists({ _id: data.classification.service }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message:
                "Invalid classification.service: Reference does not exist",
            });
        }),
      );
    }
    if (data.classification?.service) {
    }
    if (data.classification?.nature) {
      checks.push(
        Option.exists({ _id: data.classification.nature }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message:
                "Invalid classification.nature: Reference does not exist",
            });
        }),
      );
    }

    if (data.location?.district) {
      checks.push(
        DistrictModel.exists({ _id: data.location.district }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid location.district: Reference does not exist",
            });
        }),
      );
    }

    if (data.location?.block) {
      checks.push(
        BlockModel.exists({ _id: data.location.block }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid location.block: Reference does not exist",
            });
        }),
      );
    }
    if (data.location?.panchayat) {
      checks.push(
        PanchayatModel.exists({ _id: data.location.panchayat }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message: "Invalid location.panchayat: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.location?.thana) {
      checks.push(
        ThanaModel.exists({ _id: data.location.thana }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid location.thana: Reference does not exist",
            });
        }),
      );
    }

    // Citizen Info Address Validation

    if (data.citizenInfo?.address?.district) {
      checks.push(
        DistrictModel.exists({ _id: data.citizenInfo.address.district }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid citizenInfo.address.district: Reference does not exist",
              });
          },
        ),
      );
    }

    if (data.citizenInfo?.address?.block) {
      checks.push(
        BlockModel.exists({ _id: data.citizenInfo.address.block }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid citizenInfo.address.block: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.citizenInfo?.address?.panchayat) {
      checks.push(
        PanchayatModel.exists({ _id: data.citizenInfo.address.panchayat }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid citizenInfo.address.panchayat: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.citizenInfo?.address?.thana) {
      checks.push(
        ThanaModel.exists({ _id: data.citizenInfo.address.thana }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid citizenInfo.address.thana: Reference does not exist",
              });
          },
        ),
      );
    }

    // Correspondence Address Validation (data.address)
    if (data.address?.district) {
      checks.push(
        DistrictModel.exists({ _id: data.address.district }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid address.district: Reference does not exist",
            });
        }),
      );
    }
    if (data.address?.block) {
      checks.push(
        BlockModel.exists({ _id: data.address.block }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid address.block: Reference does not exist",
            });
        }),
      );
    }
    if (data.address?.panchayat) {
      checks.push(
        PanchayatModel.exists({ _id: data.address.panchayat }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message: "Invalid address.panchayat: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.address?.thana) {
      checks.push(
        ThanaModel.exists({ _id: data.address.thana }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid address.thana: Reference does not exist",
            });
        }),
      );
    }
    if (data.address?.village) {
      checks.push(
        VillageModel.exists({ _id: data.address.village }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid address.village: Reference does not exist",
            });
        }),
      );
    }
    if (data.address?.urbanPanchayat) {
      checks.push(
        UrbanLocalBodyModel.exists({ _id: data.address.urbanPanchayat }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid address.urbanPanchayat: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.address?.ward) {
      checks.push(
        WardModel.exists({ _id: data.address.ward }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid address.ward: Reference does not exist",
            });
        }),
      );
    }

    if (data.impact?.affectedBeneficiary) {
      checks.push(
        Option.exists({ _id: data.impact.affectedBeneficiary }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid impact.affectedBeneficiary: Reference does not exist",
              });
          },
        ),
      );
    }
    if (data.impact?.publicImpact) {
      checks.push(
        Option.exists({ _id: data.impact.publicImpact }).then((exists) => {
          if (!exists)
            throw new ApiError({
              status: 400,
              message: "Invalid impact.publicImpact: Reference does not exist",
            });
        }),
      );
    }
    if (data.communication?.preferredMode) {
      checks.push(
        ComplaintSource.exists({ _id: data.communication.preferredMode }).then(
          (exists) => {
            if (!exists)
              throw new ApiError({
                status: 400,
                message:
                  "Invalid communication.preferredMode: Reference does not exist",
              });
          },
        ),
      );
    }

    await Promise.all(checks);
  }

  /**
   * Helper to attach SLA hours to a single grievance
   */
  static attachSlaToGrievance = async (grievance: any) => {
    let slaHours;
    const serviceId =
      grievance.classification?.service?._id ||
      grievance.classification?.service;
    const officerRoleId =
      grievance.assignedOfficer?.roles?.[0]?._id ||
      grievance.assignedOfficer?.roles?.[0];

    if (serviceId && officerRoleId) {
      const slaConfig = await SlaConfig.findOne({
        service: serviceId,
        active: true,
      });
      if (slaConfig && slaConfig.escalations) {
        const roleSla = slaConfig.escalations.find(
          (e: any) => e.role.toString() === officerRoleId.toString(),
        );
        if (roleSla) {
          slaHours = roleSla.slaHours;
        }
      }
    }
    return slaHours;
  };

  /**
   * Compare lightweight internal/external grievance refs by createdAt (and _id/type for tie-breaking).
   */
  private static compareMergedGrievanceKeys(
    a: { _id: any; createdAt?: Date; grievanceType: "INTERNAL" | "EXTERNAL" },
    b: { _id: any; createdAt?: Date; grievanceType: "INTERNAL" | "EXTERNAL" },
    direction: 1 | -1,
  ): number {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (timeA !== timeB) {
      return (timeA - timeB) * direction;
    }
    const idA = a._id.toString();
    const idB = b._id.toString();
    if (idA !== idB) {
      return (idA < idB ? -1 : 1) * direction;
    }
    if (a.grievanceType !== b.grievanceType) {
      return (a.grievanceType < b.grievanceType ? -1 : 1) * direction;
    }
    return 0;
  }

  /**
   * Two-pointer merge of two already-sorted key lists up to maxItems.
   */
  private static mergeGrievanceKeyRefs(
    internalKeys: Array<{ _id: any; createdAt?: Date }>,
    externalKeys: Array<{ _id: any; createdAt?: Date }>,
    direction: 1 | -1,
    maxItems: number,
  ): Array<{ _id: any; createdAt?: Date; grievanceType: "INTERNAL" | "EXTERNAL" }> {
    const merged: Array<{ _id: any; createdAt?: Date; grievanceType: "INTERNAL" | "EXTERNAL" }> = [];
    let i = 0;
    let j = 0;

    while (merged.length < maxItems && (i < internalKeys.length || j < externalKeys.length)) {
      if (i >= internalKeys.length) {
        merged.push({ ...externalKeys[j++], grievanceType: "EXTERNAL" });
      } else if (j >= externalKeys.length) {
        merged.push({ ...internalKeys[i++], grievanceType: "INTERNAL" });
      } else {
        const a = { ...internalKeys[i], grievanceType: "INTERNAL" as const };
        const b = { ...externalKeys[j], grievanceType: "EXTERNAL" as const };
        if (GrievanceController.compareMergedGrievanceKeys(a, b, direction) <= 0) {
          merged.push(a);
          i++;
        } else {
          merged.push(b);
          j++;
        }
      }
    }

    return merged;
  }

  /**
   * Fetch populated internal grievances for list endpoints.
   */
  private static fetchPopulatedInternalGrievances(
    filter: any,
    sort: any,
    skip: number,
    limit: number,
  ) {
    return Grievance.find(filter)
      .select(
        "grievanceId classification location citizenInfo impact status assignedPriority createdAt assignedAt assignedOfficer resolvedAt",
      )
      .populate("classification.department")
      .populate("classification.service")
      .populate("classification.nature")
      .populate("impact.affectedBeneficiary")
      .populate({
        path: "classification.service",
        select: "title titleHindi sla department",
        populate: { path: "department" },
      })
      .populate("location.district", "name_en name_local")
      .populate("location.block", "name_en name_local")
      .populate("location.panchayat", "name_en name_local")
      .populate("location.village", "name_en name_local")
      .populate("location.thana", "name_en name_local type")
      .populate("location.urbanPanchayat", "name_en name_local")
      .populate("location.ward", "name_en name_local")
      .populate({
        path: "assignedOfficer",
        select: "name roles",
        populate: {
          path: "roles",
          select: "_id level designationEnglish",
        },
      })
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean();
  }

  /**
   * Helper to attach SLA hours to an array of grievances
   */
  private static async attachSlaToGrievancesList(
    grievances: any[],
    defaultOfficerRoleId?: string,
  ) {
    const serviceIds = grievances.map(
      (g: any) => g.classification?.service?._id || g.classification?.service,
    );
    const slaConfigs = await SlaConfig.find({
      service: { $in: serviceIds },
      active: true,
    });

    const slaConfigMap = new Map();
    for (const config of slaConfigs) {
      slaConfigMap.set(config.service.toString(), config);
    }

    return grievances.map((g: any) => {
      const serviceId =
        g.classification?.service?._id?.toString() ||
        g.classification?.service?.toString();
      const assignedRoles = g.assignedOfficer?.roles || [];
      const roleIds = assignedRoles.map(
        (r: any) => r._id?.toString() || r.toString(),
      );
      if (defaultOfficerRoleId && !roleIds.includes(defaultOfficerRoleId))
        roleIds.push(defaultOfficerRoleId);

      if (serviceId && roleIds.length > 0) {
        const config = slaConfigMap.get(serviceId);
        if (config && config.escalations) {
          // Find the SLA for any of the officer's roles (pick the first matching one)
          const roleSla = config.escalations.find((e: any) =>
            roleIds.includes(e.role.toString()),
          );
          if (roleSla) {
            g.slaHours = roleSla.slaHours;
          }
        }
      }
      return g;
    });
  }

  static createGrievance = asyncHandler(async (req: Request, res: Response) => {
    const citizen = req.citizen;

    if (!citizen) {
      throw new ApiError({
        status: 401,
        message: "Unauthorized. Citizen not found.",
      });
    }

    // Parse nested objects from form-data.
    // In form-data, objects like 'classification' are often sent as JSON strings.
    let classification,
      evidence,
      impact,
      communication,
      location,
      citizenInfo,
      address,
      isCrpEqualPerAdd;
    const isChatBot =
      req.body.isChatBot === true || req.body.isChatBot === "true";

    let channel;
    if (isChatBot) {
      channel = await ComplaintSource.findOne({
        title: RegExp("^chat$", "i"),
      });
      // Auto-create if not exists
      if (!channel) {
        channel = await ComplaintSource.create({ title: "Chat Bot" });
      }
    } else {
      channel = await ComplaintSource.findOne({
        title: RegExp("^website$", "i"),
      });
    }
    console.log("Received form-data:", req.body);
    try {
      classification =
        typeof req.body.classification === "string"
          ? JSON.parse(req.body.classification)
          : req.body.classification;
      evidence =
        typeof req.body.evidence === "string"
          ? JSON.parse(req.body.evidence)
          : req.body.evidence;
      impact =
        typeof req.body.impact === "string"
          ? JSON.parse(req.body.impact)
          : req.body.impact;
      communication =
        typeof req.body.communication === "string"
          ? JSON.parse(req.body.communication)
          : req.body.communication;
      location =
        typeof req.body.location === "string"
          ? JSON.parse(req.body.location)
          : req.body.location;
      citizenInfo =
        typeof req.body.citizenInfo === "string"
          ? JSON.parse(req.body.citizenInfo)
          : req.body.citizenInfo;
      if (req.body.address) {
        address =
          typeof req.body.address === "string"
            ? JSON.parse(req.body.address)
            : req.body.address;
      }
      if (req.body.isCrpEqualPerAdd !== undefined) {
        isCrpEqualPerAdd =
          typeof req.body.isCrpEqualPerAdd === "string"
            ? JSON.parse(req.body.isCrpEqualPerAdd)
            : req.body.isCrpEqualPerAdd;
      }
    } catch (e) {
      throw new ApiError({
        status: 400,
        message: "Invalid JSON format in form-data fields.",
      });
    }

    // Force the mobile number to be the logged-in citizen's real mobile
    if (!citizenInfo) citizenInfo = {};
    citizenInfo.mobile = citizen.mobile;

    const parsedBody = {
      classification,
      evidence,
      impact,
      communication,
      location,
      citizenInfo,
      address,
      isCrpEqualPerAdd,
    };
    console.log(impact);
    const validation = createGrievanceSchema.safeParse(parsedBody);
    if (!validation.success) {
      const detailedErrors = validation.error.issues
        .map((e: any) => `${e.path.join(".")}: ${e.message}`)
        .join(", ");
      throw new ApiError({
        status: 400,
        message: `Validation failed: ${detailedErrors}`,
      });
    }

    await GrievanceController.validateReferences(parsedBody);

    // Hand off to the newly created service for core business logic
    const newGrievance = await GrievanceService.createGrievance({
      citizen,
      channel,
      files: req.files as Express.Multer.File[] | undefined,
      emailId: req.body.emailId,
      ...validation.data,
    });

    // Log the grievance creation audit
    AuditService.logGrievanceCreation(req, newGrievance._id as any);

    return new ApiResponse({
      res,
      status: 201,
      data: newGrievance,
      message: "Grievance submitted successfully",
    });
  });

  /**
   * Create grievance by Agent/Officer on behalf of a citizen
   */
  static createGrievanceByAgent = asyncHandler(
    async (req: Request, res: Response) => {
      // req.user contains the authenticated officer info

      // Parse nested objects from form-data.
      let classification,
        evidence,
        impact,
        communication,
        location,
        citizenInfo,
        address,
        isCrpEqualPerAdd;
      const channel = req.body.channel;
      try {
        classification =
          typeof req.body.classification === "string"
            ? JSON.parse(req.body.classification)
            : req.body.classification;
        evidence =
          typeof req.body.evidence === "string"
            ? JSON.parse(req.body.evidence)
            : req.body.evidence;
        impact =
          typeof req.body.impact === "string"
            ? JSON.parse(req.body.impact)
            : req.body.impact;
        communication =
          typeof req.body.communication === "string"
            ? JSON.parse(req.body.communication)
            : req.body.communication;
        location =
          typeof req.body.location === "string"
            ? JSON.parse(req.body.location)
            : req.body.location;
        citizenInfo =
          typeof req.body.citizenInfo === "string"
            ? JSON.parse(req.body.citizenInfo)
            : req.body.citizenInfo;
        if (req.body.address) {
          address =
            typeof req.body.address === "string"
              ? JSON.parse(req.body.address)
              : req.body.address;
        }
        if (req.body.isCrpEqualPerAdd !== undefined) {
          isCrpEqualPerAdd =
            typeof req.body.isCrpEqualPerAdd === "string"
              ? JSON.parse(req.body.isCrpEqualPerAdd)
              : req.body.isCrpEqualPerAdd;
        }
      } catch (e) {
        throw new ApiError({
          status: 400,
          message: "Invalid JSON format in form-data fields.",
        });
      }

      const parsedBody = {
        classification,
        evidence,
        impact,
        communication,
        location,
        citizenInfo,
        address,
        isCrpEqualPerAdd,
      };
      console.log(parsedBody, "parseBody", req.body.impact);
      const validation = createGrievanceByAgentSchema.safeParse(parsedBody);
      if (!validation.success) {
        const detailedErrors = validation.error.issues
          .map((e: any) => `${e.path.join(".")}: ${e.message}`)
          .join(", ");
        throw new ApiError({
          status: 400,
          message: `Validation failed: ${detailedErrors}`,
        });
      }

      await GrievanceController.validateReferences(parsedBody);

      // Attempt to link to an existing Citizen profile if one exists for this mobile number
      let citizen;
      try {
        const { Citizen } = await import("../citizen/citizen.model.js");
        citizen = await Citizen.findOne({ mobile: citizenInfo.mobile });
      } catch (e) {
        console.warn("Could not find Citizen model to link grievance");
      }

      const newGrievance = await GrievanceService.createGrievance({
        citizen,
        channel,
        files: req.files as Express.Multer.File[] | undefined,
        emailId: req.body.emailId,
        createdBy: (req as any).user.id,
        ...validation.data,
      });

      return new ApiResponse({
        res,
        status: 201,
        data: newGrievance,
        message: "Grievance created successfully on behalf of citizen",
      });
    },
  );

  /**
   * Get all grievances for the logged-in citizen
   */
  static getCitizenGrievances = asyncHandler(
    async (req: Request, res: Response) => {
      const citizen = req.citizen;
      if (!citizen) {
        throw new ApiError({
          status: 401,
          message: "Unauthorized. Citizen not found.",
        });
      }

      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;
      const search = req.query.search as string;
      const status = (req.query.status as string) || null;
      const priority = req.query.priority as string;
      const department = req.query.department as string;
      const departmentCode = req.query.departmentCode as string;
      const sortBy = (req.query.sortBy as string) || "createdAt";
      const sortOrder =
        (req.query.sortOrder as string)?.toLowerCase() === "asc" ? 1 : -1;
      const citizenMobile = citizen.mobile.slice(-10);
      const alternateMobile = citizen?.alternateMobile?.slice(-10);
      // Base query: Complaints linked directly to the citizen's ID OR created by an agent using their phone number
      const baseConditions: any[] = [
        { citizen: citizen._id },
        { "citizenInfo.mobile": new RegExp(`${citizenMobile}$`) },
      ];
      // If the citizen has an alternate mobile on their profile, we can match that too
      if (alternateMobile) {
        baseConditions.push({
          "citizenInfo.mobile": new RegExp(`${alternateMobile}$`),
        });
      }

      const query: any = {
        $or: baseConditions,
      };

      if (search) {
        const searchRegex = new RegExp(search, "i");
        const searchQuery = {
          $or: [
            { grievanceId: searchRegex },
            { "citizenInfo.mobile": searchRegex },
            { "citizenInfo.alternateMobile": searchRegex },
          ],
        };

        // Combine the base authorization query with the search query using $and
        query.$and = [{ $or: baseConditions }, searchQuery];
        delete query.$or; // Remove the top-level $or since it's now inside $and
      }
      if (status) {
        query.status = {
          $in: status.split(","),
        };
      }

      if (priority) {
        query.assignedPriority = {
          $in: priority.split(","),
        };
      }

      // Parse department and departmentCode filters:
      // department can contain comma-separated MongoDB ObjectIds and/or external department codes
      const deptTokens = [
        ...(department
          ? department
              .split(",")
              .map((d) => d.trim())
              .filter((d) => Boolean(d) && d.toLowerCase() !== "all")
          : []),
        ...(departmentCode
          ? departmentCode
              .split(",")
              .map((d) => d.trim())
              .filter((d) => Boolean(d) && d.toLowerCase() !== "all")
          : []),
      ];

      const deptObjectIds: string[] = [];
      const extDeptCodes: string[] = [];

      for (const token of deptTokens) {
        if (mongoose.isValidObjectId(token) && token.length === 24) {
          deptObjectIds.push(token);
        } else {
          extDeptCodes.push(token);
        }
      }

      const hasDeptFilter = deptTokens.length > 0;
      const shouldFetchInternal = Boolean(status) || !hasDeptFilter || deptObjectIds.length > 0;
      const shouldFetchExternal = !hasDeptFilter || extDeptCodes.length > 0;

      // Fetch internal grievances only if no department filter was passed, or if specific internal department ObjectIds were requested
      let internalGrievances: any[] = [];
      if (shouldFetchInternal) {
        if (deptObjectIds.length > 0) {
          query["classification.department"] = { $in: deptObjectIds };
        }

        internalGrievances = await Grievance.find(query)
          .select(
            "grievanceId classification location citizenInfo impact status assignedPriority createdAt updatedAt feedbackText rating assignedOfficer",
          )
          .populate("classification.department")
          .populate("classification.service")
          .populate("classification.nature")
          .populate("impact.affectedBeneficiary")
          .populate({
            path: "classification.service",
            select: "title titleHindi sla department",
            populate: { path: "department" },
          })
          .populate({
            path: "assignedOfficer",
            select: "name roles",
            populate: {
              path: "roles",
              select: "_id level designationEnglish designationHindi",
            },
          })
          .populate("location.district", "name_en name_local")
          .populate("location.block", "name_en name_local")
          .populate("location.panchayat", "name_en name_local")
          .populate("location.thana", "name_en name_local type")
          .lean();
      }

      // Fetch External Grievances:
      // Fetch only if no department filter was passed, or if specific external department codes were requested
      let externalGrievances: any[] = [];
      if (shouldFetchExternal) {
        const externalMobiles = [citizenMobile];
        if (alternateMobile) externalMobiles.push(alternateMobile);
        const extMobileRegex = new RegExp(`(${externalMobiles.join("|")})$`);

        const extQuery: any = { mobile: extMobileRegex };
        if (search) {
          extQuery.$or = [
            { externalComplaintId: new RegExp(search, "i") },
            { internalId: new RegExp(search, "i") },
            { mobile: new RegExp(search, "i") },
          ];
        }

        if (status) {
          const statusFilter = buildExternalStatusFilter(status);
          if (statusFilter) {
            extQuery.status = statusFilter;
          }
        }

        if (extDeptCodes.length > 0) {
          extQuery.departmentCode = { $in: extDeptCodes };
        }

        externalGrievances = await ExternalGrievance.find(extQuery).lean();
      }
      // Combine and mark type explicitly
      const formattedInternal = internalGrievances.map((g: any) =>
        Object.assign({}, g, { grievanceType: "INTERNAL", isRepeated: Boolean(g.isRepeated) }),
      );
      const formattedExternal = externalGrievances.map((g: any) =>
        Object.assign({}, g, { grievanceType: "EXTERNAL", isRepeated: Boolean(g.isRepeated) }),
      );

      const allGrievances = [...formattedInternal, ...formattedExternal].sort(
        (a: any, b: any) => {
          let valA = a[sortBy];
          let valB = b[sortBy];

          if (sortBy === "createdAt" || sortBy === "updatedAt") {
            valA = new Date(valA || 0).getTime();
            valB = new Date(valB || 0).getTime();
          } else if (typeof valA === "string" && typeof valB === "string") {
            valA = valA.toLowerCase();
            valB = valB.toLowerCase();
          }

          if (valA < valB) return -1 * sortOrder;
          if (valA > valB) return 1 * sortOrder;
          return 0;
        },
      );

      const totalCount = allGrievances.length;
      const pagination = buildPagination({ page, limit, totalCount });

      const paginatedDocs = allGrievances.slice(
        pagination.offset,
        pagination.offset + pagination.limit,
      );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          docs: paginatedDocs,
          pagination,
        },
        message: "Grievances retrieved successfully",
      });
    },
  );

  /**
   * Get single grievance details for the logged-in citizen
   */
  static getCitizenGrievanceById = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params as { id: string };
      const citizen = req.citizen;

      if (!citizen) {
        throw new ApiError({
          status: 401,
          message: "Unauthorized. Citizen not found.",
        });
      }

      const grievance = await Grievance.findById(id)
        .populate({
          path: "classification.service",
          populate: { path: "department" },
        })
        .populate("classification.department")
        .populate("classification.service")
        .populate("classification.nature")
        .populate("impact.affectedBeneficiary")
        .populate({
          path: "assignedOfficer",
          select: "name roles",
          populate: {
            path: "roles",
          },
        })
        .populate("location.district", "name_en name_local")
        .populate("location.block", "name_en name_local")
        .populate("location.panchayat", "name_en name_local")
        .populate("location.urbanPanchayat", "name_en name_local")
        .populate("location.ward", "name_en name_local ward_number")
        .populate("location.village", "name_en name_local")
        .populate("location.thana", "name_en name_local type")
        .populate("citizenInfo.address.district", "name_en name_local")
        .populate("citizenInfo.address.block", "name_en name_local")
        .populate("citizenInfo.address.panchayat", "name_en name_local")
        .populate("citizenInfo.address.urbanPanchayat", "name_en name_local")
        .populate("citizenInfo.address.ward", "name_en name_local ward_number")
        .populate("citizenInfo.address.village", "name_en name_local")
        .populate("citizenInfo.address.thana", "name_en name_local type")
        .populate("address.district", "name_en name_local")
        .populate("address.block", "name_en name_local")
        .populate("address.panchayat", "name_en name_local")
        .populate("address.urbanPanchayat", "name_en name_local")
        .populate("address.ward", "name_en name_local ward_number")
        .populate("address.village", "name_en name_local")
        .populate("address.thana", "name_en name_local type")
        .populate("channel", "title titleHindi");

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }
      const citizenMobile = citizen.mobile.slice(-10);
      const alternateMobile = citizen?.alternateMobile?.slice(-10);
      // Verify ownership
      const isOwner =
        (grievance.citizen &&
          grievance.citizen.toString() === citizen._id.toString()) ||
        grievance.citizenInfo?.mobile === citizenMobile ||
        (citizen.alternateMobile &&
          grievance.citizenInfo?.mobile === alternateMobile);

      if (!isOwner) {
        throw new ApiError({
          status: 403,
          message: "Access denied. You do not own this grievance.",
        });
      }

      const publicTimelineTypes: any[] = [
        "COMPLAINT_REGISTERED",
        "STATUS_CHANGE",
        "RESOLVED",
        "COMPLAINT_CLOSED",
        "CITIZEN_FEEDBACK",
      ];
      const [timeline, pomWebhookLogs, detailedRating] = await Promise.all([
        TimelineService.getTimelineHistory(id, publicTimelineTypes),
        PomService.getWebhookLogsForGrievance(
          grievance._id,
          grievance.grievanceId,
        ),
        GrievanceRating.findOne({ grievance: grievance._id }).lean(),
      ]);
      const responseData = {
        ...grievance.toJSON(),
        timeline,
        pomWebhookLogs,
        detailedRating,
      };

      return new ApiResponse({
        res,
        status: 200,
        data: responseData,
        message: "Grievance details retrieved successfully",
      });
    },
  );

  /**
   * Get grievance analytics summary (Total Assigned, Resolved, Pending, Escalated)
   */
  static getGrievanceAnalyticsSummary = asyncHandler(
    async (req: Request, res: Response) => {
      const officerId = req.query.officerId as string;

      // Base query without assignedOfficer constraint if no officerId specified
      const baseFilter = officerId ? { assignedOfficer: officerId } : {};

      const [
        internalTotal,
        internalTotalAssigned,
        internalUnassignedCount,
        internalResolvedCount,
        internalPendingCount,
      ] = await Promise.all([
        Grievance.countDocuments(baseFilter),
        Grievance.countDocuments({
          ...baseFilter,
          assignedOfficer: { $ne: null },
        }),
        Grievance.countDocuments({
          ...baseFilter,
          $or: [
            { assignedOfficer: null },
            { assignedOfficer: { $exists: false } },
          ],
        }),
        Grievance.countDocuments({
          ...baseFilter,
          status: { $in: ["RESOLVED", "CLOSED"] },
        }),
        Grievance.countDocuments({
          ...baseFilter,
          status: { $nin: ["RESOLVED", "CLOSED"] },
        }),
      ]);

      let externalTotal = 0;
      let externalResolvedCount = 0;
      let externalPendingCount = 0;
      let externalUnassignedCount = 0;

      // If officerId is not specified (e.g. admin/general view), combine external grievances as well
      if (!officerId) {
        [externalTotal, externalResolvedCount, externalPendingCount] =
          await Promise.all([
            ExternalGrievance.countDocuments(),
            ExternalGrievance.countDocuments({
              status: { $in: ["RESOLVED", "CLOSED"] },
            }),
            ExternalGrievance.countDocuments({
              status: { $nin: ["RESOLVED", "CLOSED"] },
            }),
          ]);
        externalUnassignedCount = externalTotal; // External grievances are unassigned to internal officers
      }

      // For escalated, group by grievance so one grievance doesn't count multiple times
      const escalatedQuery: any = { action: "ESCALATED" };
      if (officerId) {
        // If filtering by officer, only count escalations related to this officer
        escalatedQuery["metadata.breachedOfficer"] = officerId;
      }

      const escalatedGrievances = await GrievanceAnalyticLog.distinct(
        "grievance",
        escalatedQuery,
      );
      const escalatedCount = escalatedGrievances.length;

      // Sum of both tables directly in existing fields
      const total = internalTotal + externalTotal;
      const totalAssigned = internalTotalAssigned;
      const unassignedCount = internalUnassignedCount + externalUnassignedCount;
      const resolvedCount = internalResolvedCount + externalResolvedCount;
      const pendingCount = internalPendingCount + externalPendingCount;

      return new ApiResponse({
        res,
        status: 200,
        data: {
          total,
          totalAssigned,
          unassignedCount,
          resolvedCount,
          pendingCount,
          escalatedCount,
        },
        message: "Grievance analytics summary fetched successfully",
      });
    },
  );

  /**
   * Get dashboard analytics for CCE
   */
  /**
   * Get CCE dashboard analytics for grievances created by CCE
   * Returns:
   * - Total grievances count created by the CCE
   * - Internal count & grouped by source channel
   * - External count & grouped by external department
   * - Combined sourceWiseComplaints for UI charts
   */
  static getCCEDashboardAnalytics = asyncHandler(
    async (req: Request, res: Response) => {
      const { period, agentId, recentCallsLimit } = cceDashboardAnalyticsQuerySchema.parse(req.query);

      const userRoles = (req as any).user?.roles || [];
      const userId = (req as any).user?._id || (req as any).user?.id;

      const isAdmin = userRoles.some((r: any) => r.level === "Admin");
      const isSupervisor = userRoles.some((r: any) => r.level === "Supervisor");
      const isCCE = userRoles.some((r: any) => r.level === "CCE");

      let targetAgentIds: mongoose.Types.ObjectId[] = [];
      if (isCCE) {
        targetAgentIds = [new mongoose.Types.ObjectId(userId)];
      } else if (agentId) {
        targetAgentIds = [new mongoose.Types.ObjectId(agentId)];
      } else if (isSupervisor) {
        const cces = await User.find({ supervisor: userId }).select("_id");
        targetAgentIds = [
          ...cces.map((c) => c._id),
          new mongoose.Types.ObjectId(userId),
        ];
      } else if (isAdmin) {
        // If Admin requests without agentId, target all agents
        targetAgentIds = [];
      } else {
        targetAgentIds = [new mongoose.Types.ObjectId(userId)];
      }

      // Date range filter
      const dateRangeInfo = resolveDashboardDateRange(req.query);
      const rawPeriod = (period || req.query.filter || "").toString().trim().toLowerCase();
      let dateFilter: any = {};
      if (rawPeriod !== "all" && rawPeriod !== "lifetime") {
        dateFilter = {
          createdAt: {
            $gte: dateRangeInfo.currentStart,
            $lte: dateRangeInfo.currentEnd,
          },
        };
      }

      // 1. Internal Grievances
      const internalMatch: any = { ...dateFilter };
      if (targetAgentIds.length > 0) {
        internalMatch.createdBy = { $in: targetAgentIds };
      }

      const internalPipeline: mongoose.PipelineStage[] = [
        { $match: internalMatch },
        {
          $group: {
            _id: "$channel",
            count: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: "complaintsources",
            localField: "_id",
            foreignField: "_id",
            as: "sourceData",
          },
        },
        {
          $unwind: {
            path: "$sourceData",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            sourceId: "$_id",
            sourceName: { $ifNull: ["$sourceData.title", "Direct / Internal"] },
            count: 1,
            _id: 0,
          },
        },
        { $sort: { count: -1 as const } },
      ];

      const internalBySource = await Grievance.aggregate(internalPipeline);
      const internalTotal = internalBySource.reduce((acc, curr) => acc + curr.count, 0);

      // 2. External Grievances
      let externalMatch: any = { ...dateFilter };
      if (targetAgentIds.length > 0) {
        const timelineEvents = await Timeline.find({
          type: "COMPLAINT_REGISTERED",
          "actor.id": { $in: targetAgentIds },
        })
          .select("grievance")
          .lean();

        const timelineIds = timelineEvents.map((e) => e.grievance);

        externalMatch.$or = [
          { createdBy: { $in: targetAgentIds } },
          { _id: { $in: timelineIds } },
        ];
      }

      const externalDeptPipeline: mongoose.PipelineStage[] = [
        { $match: externalMatch },
        {
          $group: {
            _id: "$departmentCode",
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            departmentCode: "$_id",
            count: 1,
            _id: 0,
          },
        },
        { $sort: { count: -1 as const } },
      ];

      const externalByDepartment = await ExternalGrievance.aggregate(externalDeptPipeline);
      const externalTotal = externalByDepartment.reduce((acc, curr) => acc + curr.count, 0);

      // 3. Combined source-wise list for UI charts (ModeWiseComplaintsChart)
      const sourceWiseComplaints = [
        ...internalBySource.map((s) => ({
          name: s.sourceName,
          sourceName: s.sourceName,
          sourceId: s.sourceId,
          count: s.count,
          type: "INTERNAL",
        })),
        ...externalByDepartment.map((d) => ({
          name: `External - ${d.departmentCode}`,
          sourceName: `External - ${d.departmentCode}`,
          departmentCode: d.departmentCode,
          count: d.count,
          type: "EXTERNAL",
        })),
      ];

      // 4. Recent Calls for this CCE (default last 4)
      let callAgentFilter: any = {};
      if (targetAgentIds.length > 0) {
        callAgentFilter.agent = { $in: targetAgentIds };
      }
      const recentDocs = await Call.find(callAgentFilter)
        .populate("agent", "name userCode")
        .populate("complaintId", "grievanceId status")
        .sort({ createdAt: -1 })
        .limit(recentCallsLimit || 4)
        .lean();

      const recentCalls = recentDocs.map((c: any) => {
        let formattedDuration = c.duration || "0s";
        if (c.durationSeconds && c.durationSeconds > 0) {
          const mins = Math.floor(c.durationSeconds / 60);
          const secs = c.durationSeconds % 60;
          formattedDuration = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
        } else if (typeof c.duration === "string" && c.duration.endsWith("s")) {
          const totalSecs = parseInt(c.duration, 10);
          if (!isNaN(totalSecs)) {
            const mins = Math.floor(totalSecs / 60);
            const secs = totalSecs % 60;
            formattedDuration = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
          }
        }

        const time = c.createdAt ? moment(c.createdAt).format("hh:mm A") : "";
        const complaintId =
          c.complaintIdString ||
          c.complaintId?.grievanceId ||
          (c.complaintId ? String(c.complaintId) : undefined);

        const status = c.complaintId?.status || c.status || "Completed";

        return {
          id: c.callId,
          callId: c.callId,
          time,
          agent: c.agent?.name || "",
          duration: formattedDuration,
          complaintId: complaintId || null,
          disposition: c.disposition || "Call ended",
          status,
          callType: c.callType || "Inbound",
          createdAt: c.createdAt,
        };
      });

      return new ApiResponse({
        res,
        status: 200,
        data: {
          totalGrievances: internalTotal + externalTotal,
          period,
          internal: {
            total: internalTotal,
            bySource: internalBySource,
          },
          external: {
            total: externalTotal,
            byDepartment: externalByDepartment,
          },
          sourceWiseComplaints,
          recentCalls,
        },
        message: "CCE dashboard grievance analytics fetched successfully",
      });
    },
  );

  /**
   * Get dashboard analytics for admin
   */
  static getAdminDashboardAnalytics = asyncHandler(
    async (req: Request, res: Response) => {
      const { district, districtId, limit } = req.query;

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        formatStr,
        filterName,
      } = resolveDashboardDateRange(req.query);

      const now = new Date();

      const isOutsideBiharExpr = {
        $or: [
          {
            $and: [
              { $ne: [{ $trim: { input: { $ifNull: ["$address.state", ""] } } }, ""] },
              {
                $not: {
                  $regexMatch: {
                    input: { $trim: { input: { $ifNull: ["$address.state", ""] } } },
                    regex: /^bihar$/i,
                  },
                },
              },
            ],
          },
          {
            $and: [
              { $eq: [{ $trim: { input: { $ifNull: ["$address.state", ""] } } }, ""] },
              { $ne: [{ $trim: { input: { $ifNull: ["$location.state", ""] } } }, ""] },
              {
                $not: {
                  $regexMatch: {
                    input: { $trim: { input: { $ifNull: ["$location.state", ""] } } },
                    regex: /^bihar$/i,
                  },
                },
              },
            ],
          },
        ],
      };

      const isSeasonalExpr = {
        $or: [
          { $eq: ["$classification.isSeasonal", true] },
          {
            $and: [
              { $ne: [{ $trim: { input: { $ifNull: ["$classification.seasonalType", ""] } } }, ""] },
              { $ne: ["$classification.isSeasonal", false] },
            ],
          },
        ],
      };

      const seasonalFacetMatch = { $expr: isSeasonalExpr };

      const getMetrics = async (startDate: Date, endDate: Date) => {
        const matchCondition = { createdAt: { $gte: startDate, $lte: endDate } };
        const [stats, extStats, fieldVisitsCount, fieldVisitsCompletedCount] = await Promise.all([
          Grievance.aggregate([
            { $match: matchCondition },
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                active: {
                  $sum: {
                    $cond: [
                      {
                        $in: [
                          "$status",
                          ["OPEN", "IN_PROGRESS", "ESCALATED", "PENDING", "REOPENED"],
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                resolved: {
                  $sum: {
                    $cond: [{ $in: ["$status", ["RESOLVED", "CLOSED"]] }, 1, 0],
                  },
                },
                escalated: {
                  $sum: { $cond: [{ $eq: ["$status", "ESCALATED"] }, 1, 0] },
                },
                slaCompliant: {
                  $sum: {
                    $cond: [
                      {
                        $cond: [
                          {
                            $gt: [
                              {
                                $ifNull: [
                                  "$slaDeadline",
                                  { $ifNull: ["$slaEndDate", null] },
                                ],
                              },
                              null,
                            ],
                          },
                          {
                            $cond: [
                              { $in: ["$status", ["RESOLVED", "CLOSED"]] },
                              {
                                $lte: [
                                  { $ifNull: ["$resolvedAt", "$updatedAt"] },
                                  { $ifNull: ["$slaDeadline", "$slaEndDate"] },
                                ],
                              },
                              {
                                $and: [
                                  {
                                    $gte: [
                                      {
                                        $ifNull: [
                                          "$slaDeadline",
                                          "$slaEndDate",
                                        ],
                                      },
                                      now,
                                    ],
                                  },
                                  { $in: ["$escalationLevel", [0, null]] },
                                ],
                              },
                            ],
                          },
                          { $in: ["$escalationLevel", [0, null]] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                ratingSum: {
                  $sum: {
                    $cond: [{ $ifNull: ["$rating", false] }, "$rating", 0],
                  },
                },
                ratingCount: {
                  $sum: { $cond: [{ $ifNull: ["$rating", false] }, 1, 0] },
                },
                withinBihar: {
                  $sum: {
                    $cond: [isOutsideBiharExpr, 0, 1],
                  },
                },
                outsideBihar: {
                  $sum: {
                    $cond: [isOutsideBiharExpr, 1, 0],
                  },
                },
                seasonalCount: {
                  $sum: {
                    $cond: [isSeasonalExpr, 1, 0],
                  },
                },
              },
            },
          ]),
          ExternalGrievance.aggregate([
            { $match: matchCondition },
            {
              $group: {
                _id: null,
                total: { $sum: 1 },
                active: {
                  $sum: {
                    $cond: [
                      {
                        $in: [
                          "$status",
                          ["OPEN", "IN_PROGRESS", "ESCALATED", "PENDING", "REOPENED"],
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                },
                resolved: {
                  $sum: {
                    $cond: [{ $in: ["$status", ["RESOLVED", "CLOSED"]] }, 1, 0],
                  },
                },
              },
            },
          ]),
          FieldVisit.countDocuments({
            createdAt: { $gte: startDate, $lte: endDate },
          }),
          FieldVisit.countDocuments({
            status: "COMPLETED",
            updatedAt: { $gte: startDate, $lte: endDate },
          }),
        ]);

        const result = stats[0] || {
          total: 0,
          active: 0,
          resolved: 0,
          escalated: 0,
          slaCompliant: 0,
          ratingSum: 0,
          ratingCount: 0,
          withinBihar: 0,
          outsideBihar: 0,
          seasonalCount: 0,
        };

        const extResult = extStats[0] || {
          total: 0,
          active: 0,
          resolved: 0,
        };

        const combinedTotal = result.total + extResult.total;
        const combinedActive = result.active + extResult.active;
        const combinedResolved = result.resolved + extResult.resolved;

        // SLA Compliance is computed over grievances with SLA tracking (internal)
        const slaCompliance =
          result.total > 0
            ? Number(((result.slaCompliant / result.total) * 100).toFixed(1))
            : 0;

        return {
          totalComplaints: combinedTotal,
          internalComplaints: result.total,
          active: combinedActive,
          resolved: combinedResolved,
          escalated: result.escalated,
          slaCompliance,
          satisfaction:
            result.ratingCount > 0
              ? Number((result.ratingSum / result.ratingCount).toFixed(1))
              : 0,
          withinBihar: result.withinBihar + extResult.total,
          outsideBihar: result.outsideBihar,
          seasonalComplaints: result.seasonalCount,
          nonSeasonalComplaints: Math.max(0, result.total - result.seasonalCount),
          fieldVisits: fieldVisitsCount,
          fieldVisitsCompleted: fieldVisitsCompletedCount,
        };
      };

      const startOfToday = moment().startOf("day").toDate();
      const endOfToday = moment().endOf("day").toDate();

      const [
        currentPeriod,
        previousPeriod,
        fieldVisitsCompletedToday,
        classificationFacet,
        grievanceNatureOptions,
      ] = await Promise.all([
        getMetrics(currentStart, currentEnd),
        hasPreviousPeriod && lastStart && lastEnd
          ? getMetrics(lastStart, lastEnd)
          : Promise.resolve(null),
        FieldVisit.countDocuments({
          status: "COMPLETED",
          updatedAt: { $gte: startOfToday, $lte: endOfToday },
        }),
        Grievance.aggregate([
          { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
          {
            $facet: {
              byGrievanceType: [
                {
                  $group: {
                    _id: "$classification.nature",
                    count: { $sum: 1 },
                    seasonalCount: {
                      $sum: { $cond: [isSeasonalExpr, 1, 0] },
                    },
                  },
                },
                {
                  $lookup: {
                    from: "options",
                    localField: "_id",
                    foreignField: "_id",
                    as: "natureDetails",
                  },
                },
                {
                  $unwind: {
                    path: "$natureDetails",
                    preserveNullAndEmptyArrays: true,
                  },
                },
                {
                  $project: {
                    _id: 1,
                    name: { $ifNull: ["$natureDetails.title", "Other"] },
                    titleHindi: "$natureDetails.titleHindi",
                    nameHindi: "$natureDetails.titleHindi",
                    value: "$natureDetails.value",
                    count: 1,
                    seasonalCount: 1,
                    nonSeasonalCount: {
                      $subtract: ["$count", "$seasonalCount"],
                    },
                  },
                },
                { $sort: { count: -1 } },
              ],
              seasonalBySeasonalType: [
                { $match: seasonalFacetMatch },
                {
                  $group: {
                    _id: {
                      $let: {
                        vars: {
                          trimmedType: {
                            $trim: {
                              input: { $ifNull: ["$classification.seasonalType", ""] },
                            },
                          },
                        },
                        in: {
                          $cond: [
                            { $eq: ["$$trimmedType", ""] },
                            "Unspecified",
                            "$$trimmedType",
                          ],
                        },
                      },
                    },
                    count: { $sum: 1 },
                  },
                },
                {
                  $project: {
                    _id: 0,
                    type: "$_id",
                    count: 1,
                  },
                },
                { $sort: { count: -1 } },
              ],
            },
          },
        ]),
        Option.find({ type: "Grievance Nature", active: true })
          .select("_id title titleHindi value")
          .lean(),
      ]);

      const facetResult = classificationFacet[0] || {
        byGrievanceType: [],
        seasonalBySeasonalType: [],
      };

      const seenNatureIds = new Set(
        (facetResult.byGrievanceType || [])
          .filter((item: any) => item._id)
          .map((item: any) => item._id.toString()),
      );
      const byGrievanceType = [
        ...(facetResult.byGrievanceType || []),
        ...grievanceNatureOptions
          .filter((opt: any) => !seenNatureIds.has(opt._id.toString()))
          .map((opt: any) => ({
            _id: opt._id,
            name: opt.title,
            titleHindi: opt.titleHindi,
            nameHindi: opt.titleHindi,
            value: opt.value,
            count: 0,
            seasonalCount: 0,
            nonSeasonalCount: 0,
          })),
      ];

      const bySeasonalType = facetResult.seasonalBySeasonalType || [];
      const seasonalTotal = currentPeriod.seasonalComplaints;
      const nonSeasonalTotal = currentPeriod.nonSeasonalComplaints;

      // Attach fieldVisitsCompletedToday directly to currentPeriod for convenience
      (currentPeriod as any).fieldVisitsCompletedToday = fieldVisitsCompletedToday;

      const [
        trendRaisedInternal,
        trendRaisedExternal,
        trendFieldVisitsRaw,
      ] = await Promise.all([
        Grievance.aggregate([
          { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$createdAt",
                  timezone: "+05:30",
                },
              },
              count: { $sum: 1 },
            },
          },
        ]),
        ExternalGrievance.aggregate([
          { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$createdAt",
                  timezone: "+05:30",
                },
              },
              count: { $sum: 1 },
            },
          },
        ]),
        FieldVisit.aggregate([
          { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$createdAt",
                  timezone: "+05:30",
                },
              },
              count: { $sum: 1 },
              completed: {
                $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] },
              },
              pending: {
                $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0] },
              },
              scheduled: {
                $sum: { $cond: [{ $eq: ["$status", "SCHEDULED"] }, 1, 0] },
              },
              inProgress: {
                $sum: { $cond: [{ $eq: ["$status", "IN_PROGRESS"] }, 1, 0] },
              },
              cancelled: {
                $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] },
              },
              notApplicable: {
                $sum: { $cond: [{ $eq: ["$status", "NOT_APPLICABLE"] }, 1, 0] },
              },
            },
          },
          {
            $project: {
              _id: 1,
              date: "$_id",
              count: 1,
              completed: 1,
              pending: 1,
              scheduled: 1,
              inProgress: 1,
              cancelled: 1,
              notApplicable: 1,
            },
          },
          { $sort: { _id: 1 } },
        ]),
      ]);

      const trendRaisedMap = new Map<string, number>();
      for (const item of trendRaisedInternal) {
        trendRaisedMap.set(
          item._id,
          (trendRaisedMap.get(item._id) || 0) + item.count,
        );
      }
      for (const item of trendRaisedExternal) {
        trendRaisedMap.set(
          item._id,
          (trendRaisedMap.get(item._id) || 0) + item.count,
        );
      }

      const [trendResolvedInternal, trendResolvedExternal] = await Promise.all([
        Grievance.aggregate([
          {
            $match: {
              updatedAt: { $gte: currentStart, $lte: currentEnd },
              status: { $in: ["RESOLVED", "CLOSED"] },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$updatedAt",
                  timezone: "+05:30",
                },
              },
              count: { $sum: 1 },
            },
          },
        ]),
        ExternalGrievance.aggregate([
          {
            $match: {
              updatedAt: { $gte: currentStart, $lte: currentEnd },
              status: { $in: ["RESOLVED", "CLOSED"] },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$updatedAt",
                  timezone: "+05:30",
                },
              },
              count: { $sum: 1 },
            },
          },
        ]),
      ]);

      const trendResolvedMap = new Map<string, number>();
      for (const item of trendResolvedInternal) {
        trendResolvedMap.set(
          item._id,
          (trendResolvedMap.get(item._id) || 0) + item.count,
        );
      }
      for (const item of trendResolvedExternal) {
        trendResolvedMap.set(
          item._id,
          (trendResolvedMap.get(item._id) || 0) + item.count,
        );
      }

      const trendFieldVisitsMap = new Map<string, any>(
        trendFieldVisitsRaw.map((item: any) => [item._id, item]),
      );

      const observedTrendKeys = [
        ...Array.from(trendRaisedMap.keys()),
        ...Array.from(trendResolvedMap.keys()),
        ...Array.from(trendFieldVisitsMap.keys()),
      ];

      const trendBuckets = buildDashboardTrendBuckets(
        currentStart,
        currentEnd,
        formatStr,
        filterName,
        observedTrendKeys,
      );

      const trendRaised = trendBuckets.map(({ key, label }) => ({
        _id: key,
        date: key,
        label,
        count: trendRaisedMap.get(key) || 0,
      }));

      const trendResolved = trendBuckets.map(({ key, label }) => ({
        _id: key,
        date: key,
        label,
        count: trendResolvedMap.get(key) || 0,
      }));

      const trendFieldVisits = trendBuckets.map(({ key, label }) => {
        const hit = trendFieldVisitsMap.get(key);
        return {
          _id: key,
          date: key,
          label,
          count: hit?.count || 0,
          completed: hit?.completed || 0,
          pending: hit?.pending || 0,
          scheduled: hit?.scheduled || 0,
          inProgress: hit?.inProgress || 0,
          cancelled: hit?.cancelled || 0,
          notApplicable: hit?.notApplicable || 0,
        };
      });

      const bySubservice = await Grievance.aggregate([
        { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
        {
          $group: {
            _id: "$classification.service",
            count: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: "services",
            localField: "_id",
            foreignField: "_id",
            as: "serviceDetails",
          },
        },
        {
          $unwind: {
            path: "$serviceDetails",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            name: "$serviceDetails.title",
            titleHindi: "$serviceDetails.titleHindi",
            nameHindi: "$serviceDetails.titleHindi",
            count: 1,
          },
        },
      ]);

      const byDistrict = await Grievance.aggregate([
        { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
        {
          $group: {
            _id: { $ifNull: ["$location.district", "Unknown"] },
            total: { $sum: 1 },
            resolved: {
              $sum: {
                $cond: [{ $in: ["$status", ["RESOLVED", "CLOSED"]] }, 1, 0],
              },
            },
            pending: { $sum: { $cond: [{ $eq: ["$status", "OPEN"] }, 1, 0] } },
            inProgress: {
              $sum: { $cond: [{ $eq: ["$status", "IN_PROGRESS"] }, 1, 0] },
            },
            escalated: {
              $sum: { $cond: [{ $eq: ["$status", "ESCALATED"] }, 1, 0] },
            },
          },
        },
        {
          $lookup: {
            from: "districts",
            localField: "_id",
            foreignField: "_id",
            as: "districtDetails",
          },
        },
        {
          $unwind: {
            path: "$districtDetails",
            preserveNullAndEmptyArrays: false,
          },
        },
        {
          $project: {
            _id: 1,
            name: { $ifNull: ["$districtDetails.name_en", "$_id"] },
            name_local: {
              $ifNull: ["$districtDetails.name_local", "$districtDetails.nameHindi"],
            },
            nameHindi: {
              $ifNull: ["$districtDetails.name_local", "$districtDetails.nameHindi"],
            },
            count: "$total",
            total: 1,
            resolved: 1,
            pending: 1,
            inProgress: 1,
            escalated: 1,
          },
        },
      ]);

      const blockMatch: any = {
        createdAt: { $gte: currentStart, $lte: currentEnd },
        "location.block": { $exists: true, $ne: null },
      };

      const selectedDistrict = districtId || district;
      if (
        selectedDistrict &&
        typeof selectedDistrict === "string" &&
        mongoose.isValidObjectId(selectedDistrict)
      ) {
        blockMatch["location.district"] = new mongoose.Types.ObjectId(
          selectedDistrict,
        );
      }

      const blockPipeline: any[] = [
        { $match: blockMatch },
        {
          $group: {
            _id: "$location.block",
            districtId: { $first: "$location.district" },
            total: { $sum: 1 },
            resolved: {
              $sum: {
                $cond: [{ $in: ["$status", ["RESOLVED", "CLOSED"]] }, 1, 0],
              },
            },
            pending: { $sum: { $cond: [{ $eq: ["$status", "OPEN"] }, 1, 0] } },
            inProgress: {
              $sum: { $cond: [{ $eq: ["$status", "IN_PROGRESS"] }, 1, 0] },
            },
            escalated: {
              $sum: { $cond: [{ $eq: ["$status", "ESCALATED"] }, 1, 0] },
            },
          },
        },
        {
          $lookup: {
            from: "blocks",
            localField: "_id",
            foreignField: "_id",
            as: "blockDetails",
          },
        },
        {
          $unwind: {
            path: "$blockDetails",
            preserveNullAndEmptyArrays: false,
          },
        },
        {
          $lookup: {
            from: "districts",
            localField: "districtId",
            foreignField: "_id",
            as: "districtDetails",
          },
        },
        {
          $unwind: {
            path: "$districtDetails",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            _id: 1,
            name: { $ifNull: ["$blockDetails.name_en", "$_id"] },
            name_local: "$blockDetails.name_local",
            nameHindi: {
              $ifNull: ["$blockDetails.name_local", "$blockDetails.nameHindi"],
            },
            districtId: 1,
            districtName: "$districtDetails.name_en",
            districtName_local: {
              $ifNull: ["$districtDetails.name_local", "$districtDetails.nameHindi"],
            },
            districtNameHindi: {
              $ifNull: ["$districtDetails.name_local", "$districtDetails.nameHindi"],
            },
            count: "$total",
            total: 1,
            resolved: 1,
            pending: 1,
            inProgress: 1,
            escalated: 1,
          },
        },
        { $sort: { total: -1 } },
      ];

      if (limit && !isNaN(parseInt(limit as string))) {
        blockPipeline.push({ $limit: parseInt(limit as string) });
      }

      const byBlock = await Grievance.aggregate(blockPipeline);

      const bySource = await Grievance.aggregate([
        { $match: { createdAt: { $gte: currentStart, $lte: currentEnd } } },
        {
          $group: {
            _id: { $ifNull: ["$channel", "Unknown"] },
            count: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: "complaintsources",
            localField: "_id",
            foreignField: "_id",
            as: "channelDetails",
          },
        },
        {
          $unwind: {
            path: "$channelDetails",
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $project: {
            name: { $ifNull: ["$channelDetails.title", "$_id"] },
            titleHindi: "$channelDetails.titleHindi",
            nameHindi: "$channelDetails.titleHindi",
            count: 1,
          },
        },
      ]);

      const seasonalSummary = {
        total: seasonalTotal,
        nonSeasonal: nonSeasonalTotal,
        allTotal: currentPeriod.internalComplaints,
        bySeasonalType,
      };

      const geographicDistribution = {
        withinBihar: currentPeriod.withinBihar,
        outsideBihar: currentPeriod.outsideBihar,
      };

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: moment(currentStart).format("YYYY-MM-DD"),
            toDate: moment(currentEnd).format("YYYY-MM-DD"),
          },
          metrics: {
            currentPeriod,
            previousPeriod,
            fieldVisitsCompletedToday,
            byGrievanceType,
            bySeasonalType,
            seasonalComplaints: seasonalSummary,
            geographicDistribution,
          },
          charts: {
            trend: {
              raised: trendRaised,
              resolved: trendResolved,
              fieldVisits: trendFieldVisits,
            },
            bySubservice,
            byGrievanceType,
            bySeasonalType,
            byDistrict,
            byBlock,
            bySource,
            seasonalComplaints: seasonalSummary,
            geographicDistribution,
          },
          fieldVisitsCompletedToday,
          byGrievanceType,
          bySeasonalType,
          seasonalComplaints: seasonalSummary,
          geographicDistribution,
          byBlock,
        },
        message: "Admin dashboard analytics fetched successfully",
      });
    },
  );

  /**
   * Get all grievances (for agents/admins) with search across ID, mobile, and service name.
   * Merge-sorts internal and external grievances by createdAt across pagination.
   * Search is applied independently to each collection.
   */
  static getAllGrievances = asyncHandler(
    async (req: Request, res: Response) => {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;
      const search = req.query.search as string;
      const status = (req.query.status as string) || null;
      const feedback = req.query.feedback as string;
      const priority = req.query.priority as string;
      const department = req.query.department as string;
      const departmentCode = req.query.departmentCode as string;
      const rawDistrict = req.query.district;

      let sortObj: any = { createdAt: -1 };
      const sortBy = req.query.sortBy as string;
      const sortOrder = req.query.sortOrder as string;
      if (sortBy === "raisedOn" || sortBy === "createdAt") {
        sortObj = { createdAt: sortOrder === "asc" ? 1 : -1 };
      }

      // Internal Grievance query
      const query: any = {};

      // Parse department and departmentCode filters:
      // department can contain comma-separated MongoDB ObjectIds and/or external department codes
      const deptTokens = [
        ...(department
          ? department
              .split(",")
              .map((d) => d.trim())
              .filter((d) => Boolean(d) && d.toLowerCase() !== "all")
          : []),
        ...(departmentCode
          ? departmentCode
              .split(",")
              .map((d) => d.trim())
              .filter((d) => Boolean(d) && d.toLowerCase() !== "all")
          : []),
      ];

      const deptObjectIds: string[] = [];
      const extDeptCodes: string[] = [];

      for (const token of deptTokens) {
        if (mongoose.isValidObjectId(token) && token.length === 24) {
          deptObjectIds.push(token);
        } else {
          extDeptCodes.push(token);
        }
      }

      // If specific internal department ObjectIds are passed, filter internal by them;
      // otherwise, all internal grievances are included (matching status, etc.)
      if (deptObjectIds.length > 0) {
        query["classification.department"] = { $in: deptObjectIds };
      }

      const hasDeptFilter = deptTokens.length > 0;

      const districtTokens = Array.isArray(rawDistrict)
        ? rawDistrict.flatMap((d) => String(d).split(","))
        : typeof rawDistrict === "string"
          ? rawDistrict.split(",")
          : [];
      const districtIds = districtTokens
        .map((d) => d.trim())
        .filter((d) => Boolean(d) && d.toLowerCase() !== "all");

      if (districtIds.length > 0) {
        const invalidDistrictId = districtIds.find(
          (id) => !mongoose.isValidObjectId(id) || id.length !== 24,
        );
        if (invalidDistrictId) {
          throw new ApiError({
            status: 400,
            message: `Invalid district id: ${invalidDistrictId}`,
          });
        }
        query["location.district"] = {
          $in: districtIds.map((id) => new mongoose.Types.ObjectId(id)),
        };
      }

      // Skip internal grievances when a department filter is applied with no internal department ObjectIds
      const shouldFetchInternal = !hasDeptFilter || deptObjectIds.length > 0;
      // feedback=true/false and district (internal District ObjectId) are internal-only filters; skip external when applied
      const shouldFetchExternal =
        (!hasDeptFilter || extDeptCodes.length > 0) &&
        feedback !== "true" &&
        feedback !== "false" &&
        districtIds.length === 0;

      if (status) {
        query.status = { $in: status.split(",") };
      }
      if (priority) {
        query.assignedPriority = { $in: priority.split(",") };
      }
      if (feedback === "true") {
        if (!query.status) query.status = { $in: ["RESOLVED", "CLOSED"] };
        query.rating = { $ne: null };
      } else if (feedback === "false") {
        if (!query.status) query.status = { $in: ["RESOLVED", "CLOSED"] };
        query.rating = null;
      }

      if (search) {
        const searchRegex = new RegExp(search, "i");
        let serviceIds: any[] = [];
        try {
          const matchingServices = await Service.find({
            title: searchRegex,
          }).select("_id");
          serviceIds = matchingServices.map((s) => s._id);
        } catch (e) {
          console.error("Failed to lookup Service for search", e);
        }
        query.$or = [
          { grievanceId: searchRegex },
          { "citizenInfo.mobile": searchRegex },
          { "citizenInfo.name": searchRegex },
        ];
        if (serviceIds.length > 0) {
          query.$or.push({ "classification.service": { $in: serviceIds } });
        }
      }

      // External Grievance query
      const extQuery: any = {};
      if (status) {
        const statusFilter = buildExternalStatusFilter(status);
        if (statusFilter) {
          extQuery.status = statusFilter;
        }
      }
      if (extDeptCodes.length > 0) {
        extQuery.departmentCode = { $in: extDeptCodes };
      }
      if (search) {
        const searchRegex = new RegExp(search, "i");
        const isMobileSearch = /^\d+$/.test(search) && search.length >= 10;
        const extOrConditions: any[] = [
          { internalId: searchRegex },
          { externalComplaintId: searchRegex },
          { departmentCode: searchRegex },
          { "departmentPayload.applicantName": searchRegex },
          { "departmentPayload.citizenName": searchRegex },
          { "departmentPayload.name": searchRegex },
          { "departmentPayload.serviceName": searchRegex },
        ];
        if (isMobileSearch) {
          extOrConditions.push({ mobile: new RegExp(`${search.slice(-10)}$`) });
        } else {
          extOrConditions.push({ mobile: searchRegex });
        }
        extQuery.$or = extOrConditions;
      }

      // Count both collections
      const [totalInternal, totalExternal] = await Promise.all([
        shouldFetchInternal ? Grievance.countDocuments(query) : Promise.resolve(0),
        shouldFetchExternal
          ? ExternalGrievance.countDocuments(extQuery)
          : Promise.resolve(0),
      ]);

      const totalCount = totalInternal + totalExternal;
      const pagination = buildPagination({ page, limit, totalCount });

      // Fetch and merge-sort both collections by createdAt across pagination
      const offset = pagination.offset;
      const pageLimit = pagination.limit;
      const sortDirection: 1 | -1 = sortObj.createdAt === 1 ? 1 : -1;
      let modifiedGrievances: any[] = [];

      if (totalCount === 0) {
        modifiedGrievances = [];
      } else if (!shouldFetchExternal || totalExternal === 0) {
        const internalDocs = await GrievanceController.fetchPopulatedInternalGrievances(
          query,
          sortObj,
          offset,
          pageLimit,
        );
        const formattedInternal = internalDocs.map((g: any) => ({
          ...g,
          grievanceType: "INTERNAL",
        }));
        modifiedGrievances =
          formattedInternal.length > 0
            ? await GrievanceController.attachSlaToGrievancesList(formattedInternal)
            : [];
      } else if (!shouldFetchInternal || totalInternal === 0) {
        const externalDocs = await ExternalGrievance.find(extQuery)
          .sort(sortObj)
          .skip(offset)
          .limit(pageLimit)
          .lean();
        modifiedGrievances = externalDocs.map((ext: any) => ({
          ...ext,
          grievanceType: "EXTERNAL",
        }));
      } else {
        const end = Math.min(offset + pageLimit, totalCount);
        const fromBack = totalCount - offset;
        let pageRefs: Array<{ _id: any; createdAt?: Date; grievanceType: "INTERNAL" | "EXTERNAL" }> = [];

        if (end <= fromBack) {
          const keySort: any = { createdAt: sortDirection, _id: sortDirection };
          const [internalKeys, externalKeys] = await Promise.all([
            Grievance.find(query)
              .select("_id createdAt")
              .sort(keySort)
              .limit(Math.min(end, totalInternal))
              .lean(),
            ExternalGrievance.find(extQuery)
              .select("_id createdAt")
              .sort(keySort)
              .limit(Math.min(end, totalExternal))
              .lean(),
          ]);
          const merged = GrievanceController.mergeGrievanceKeyRefs(
            internalKeys,
            externalKeys,
            sortDirection,
            end,
          );
          pageRefs = merged.slice(offset, end);
        } else {
          // Scan from the tail when closer to the end to bound key reads to <= totalCount / 2
          const reverseDirection: 1 | -1 = sortDirection === 1 ? -1 : 1;
          const reverseKeySort: any = { createdAt: reverseDirection, _id: reverseDirection };
          const [internalKeys, externalKeys] = await Promise.all([
            Grievance.find(query)
              .select("_id createdAt")
              .sort(reverseKeySort)
              .limit(Math.min(fromBack, totalInternal))
              .lean(),
            ExternalGrievance.find(extQuery)
              .select("_id createdAt")
              .sort(reverseKeySort)
              .limit(Math.min(fromBack, totalExternal))
              .lean(),
          ]);
          const mergedReverse = GrievanceController.mergeGrievanceKeyRefs(
            internalKeys,
            externalKeys,
            reverseDirection,
            fromBack,
          );
          const countOnPage = end - offset;
          const reverseEnd = Math.min(mergedReverse.length, fromBack);
          const reverseStart = Math.max(0, reverseEnd - countOnPage);
          pageRefs = mergedReverse.slice(reverseStart, reverseEnd).reverse();
        }

        const internalIds = pageRefs
          .filter((r) => r.grievanceType === "INTERNAL")
          .map((r) => r._id);
        const externalIds = pageRefs
          .filter((r) => r.grievanceType === "EXTERNAL")
          .map((r) => r._id);

        const [rawInternalDocs, rawExternalDocs] = await Promise.all([
          internalIds.length > 0
            ? GrievanceController.fetchPopulatedInternalGrievances(
                { _id: { $in: internalIds } },
                sortObj,
                0,
                internalIds.length,
              )
            : Promise.resolve([]),
          externalIds.length > 0
            ? ExternalGrievance.find({ _id: { $in: externalIds } })
                .sort(sortObj)
                .lean()
            : Promise.resolve([]),
        ]);

        const formattedInternal = rawInternalDocs.map((g: any) => ({
          ...g,
          grievanceType: "INTERNAL",
          isRepeated: Boolean(g.isRepeated),
        }));
        const withSla =
          formattedInternal.length > 0
            ? await GrievanceController.attachSlaToGrievancesList(formattedInternal)
            : [];

        const internalMap = new Map<string, any>(
          withSla.map((doc: any) => [doc._id.toString(), doc]),
        );
        const externalMap = new Map<string, any>(
          rawExternalDocs.map((ext: any) => [
            ext._id.toString(),
            { ...ext, grievanceType: "EXTERNAL", isRepeated: Boolean(ext.isRepeated) },
          ]),
        );

        modifiedGrievances = pageRefs
          .map((ref) =>
            ref.grievanceType === "INTERNAL"
              ? internalMap.get(ref._id.toString())
              : externalMap.get(ref._id.toString()),
          )
          .filter(Boolean);
      }

      return new ApiResponse({
        res,
        status: 200,
        data: {
          docs: modifiedGrievances,
          pagination,
        },
        message: "All Grievances retrieved successfully",
      });
    },
  );

  /**
   * Get dashboard analytics for an officer
   * Ultra fast-track: runs single-pass MongoDB aggregations directly in the DB engine without in-memory looping.
   */
  static getOfficerDashboardAnalytics = asyncHandler(
    async (req: Request, res: Response) => {
      const officerId = (req as any).user.id || (req as any).user._id;
      const officerObjId = new mongoose.Types.ObjectId(officerId.toString());

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        formatStr,
        filterName,
      } = resolveDashboardDateRange(req.query);

      const now = new Date();

      const formatDuration = (ms: number): string => {
        if (!ms || ms <= 0) return "0h";
        const totalMinutes = Math.round(ms / (1000 * 60));
        const days = Math.floor(totalMinutes / (60 * 24));
        const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
        const minutes = totalMinutes % 60;

        const parts: string[] = [];
        if (days > 0) parts.push(`${days}d`);
        if (hours > 0) parts.push(`${hours}h`);
        if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
        return parts.length > 0 ? parts.join(" ") : "0h";
      };

      const getMetrics = async (startDate: Date, endDate: Date) => {
        const [assignedCount, pendingCount, breachedCount, resolutionAgg] = await Promise.all([
          Grievance.countDocuments({
            assignedOfficer: officerObjId,
            createdAt: { $gte: startDate, $lte: endDate },
          }),
          Grievance.countDocuments({
            assignedOfficer: officerObjId,
            status: { $nin: ["RESOLVED", "CLOSED"] },
            createdAt: { $gte: startDate, $lte: endDate },
          }),
          GrievanceAnalyticLog.countDocuments({
            action: "ESCALATED",
            "metadata.breachedOfficer": officerObjId,
            createdAt: { $gte: startDate, $lte: endDate },
          }),
          Grievance.aggregate([
            {
              $match: {
                assignedOfficer: officerObjId,
                status: { $in: ["RESOLVED", "CLOSED"] },
                createdAt: { $gte: startDate, $lte: endDate },
              },
            },
            {
              $project: {
                status: 1,
                durationMs: {
                  $max: [
                    0,
                    {
                      $subtract: [
                        { $ifNull: ["$resolvedAt", "$updatedAt"] },
                        { $ifNull: ["$slaStartDate", { $ifNull: ["$assignedAt", "$createdAt"] }] },
                      ],
                    },
                  ],
                },
                isWithinSla: {
                  $cond: [
                    { $gt: [{ $ifNull: ["$slaDeadline", { $ifNull: ["$slaEndDate", null] }] }, null] },
                    {
                      $lte: [
                        { $ifNull: ["$resolvedAt", "$updatedAt"] },
                        { $ifNull: ["$slaDeadline", "$slaEndDate"] },
                      ],
                    },
                    { $in: ["$escalationLevel", [0, null]] },
                  ],
                },
              },
            },
            {
              $group: {
                _id: null,
                resolvedCount: {
                  $sum: { $cond: [{ $eq: ["$status", "RESOLVED"] }, 1, 0] },
                },
                closedCount: {
                  $sum: { $cond: [{ $eq: ["$status", "CLOSED"] }, 1, 0] },
                },
                resolvedWithinSlaCount: {
                  $sum: { $cond: ["$isWithinSla", 1, 0] },
                },
                avgResolutionTimeMs: { $avg: "$durationMs" },
              },
            },
          ]),
        ]);

        const resStats = resolutionAgg[0] || {};
        const resolvedCount = resStats.resolvedCount || 0;
        const closedCount = resStats.closedCount || 0;
        const totalResolvedOrClosed = resolvedCount + closedCount;
        const resolvedWithinSlaCount = resStats.resolvedWithinSlaCount || 0;
        const avgResolutionTimeMs = Math.round(resStats.avgResolutionTimeMs || 0);
        const avgResolutionTimeHours = Number((avgResolutionTimeMs / (1000 * 60 * 60)).toFixed(2));
        const avgResolutionTime = formatDuration(avgResolutionTimeMs);
        const withinSlaPercentage =
          totalResolvedOrClosed > 0
            ? Number(((resolvedWithinSlaCount / totalResolvedOrClosed) * 100).toFixed(1))
            : 98.5;
        const withinSlaPercent = `${withinSlaPercentage}%`;

        return {
          assignedCount,
          pendingCount,
          resolvedCount,
          breachedCount,
          closedCount,
          resolvedWithinSlaCount,
          withinSlaPercentage,
          withinSlaPercent,
          avgResolutionTime,
          avgResolutionTimeHours,
          avgResolutionTimeMs,
          avgResolutionTimeSeconds: Math.round(avgResolutionTimeMs / 1000),
        };
      };

      const in48Hours = new Date(now.getTime() + 48 * 60 * 60 * 1000);

      // Execute current, previous metrics, next 48h SLA breach check, and officer ratings concurrently via DB engine
      const [currentMetrics, lastMetrics, breachStats, ratingStats] = await Promise.all([
        getMetrics(currentStart, currentEnd),
        hasPreviousPeriod && lastStart && lastEnd
          ? getMetrics(lastStart, lastEnd)
          : Promise.resolve(null),
        // Independent from time filter — Direct indexed DB aggregation for SLA breach in next 48 hours
        Grievance.aggregate([
          {
            $match: {
              assignedOfficer: officerObjId,
              status: { $nin: ["RESOLVED", "CLOSED"] },
            },
          },
          {
            $group: {
              _id: null,
              totalActiveGrievances: { $sum: 1 },
              slaBreachNext48Hours: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gt: [{ $ifNull: ["$slaDeadline", "$slaEndDate"] }, now] },
                        { $lte: [{ $ifNull: ["$slaDeadline", "$slaEndDate"] }, in48Hours] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              alreadyBreachedCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gt: [{ $ifNull: ["$slaDeadline", { $ifNull: ["$slaEndDate", null] }] }, null] },
                        { $lt: [{ $ifNull: ["$slaDeadline", "$slaEndDate"] }, now] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ]),
        // Officer ratings lookup
        Grievance.aggregate([
          {
            $match: {
              assignedOfficer: officerObjId,
              rating: { $gt: 0 },
            },
          },
          {
            $group: {
              _id: null,
              avgRating: { $avg: "$rating" },
              totalRatings: { $sum: 1 },
            },
          },
        ]),
      ]);

      const activeStat = breachStats[0] || {};
      const slaBreachNext48Hours = activeStat.slaBreachNext48Hours || 0;
      const alreadyBreachedCount = activeStat.alreadyBreachedCount || 0;
      const totalActiveGrievances = activeStat.totalActiveGrievances || 0;

      // Rating calculations with default fallback
      const effectiveRating = ratingStats[0]?.avgRating
        ? Number(ratingStats[0].avgRating.toFixed(1))
        : 4.8;

      const effectiveAvgResolutionTime =
        currentMetrics.avgResolutionTime && currentMetrics.avgResolutionTime !== "0h"
          ? currentMetrics.avgResolutionTime
          : "14h";

      const effectiveWithinSlaPercentage = currentMetrics.withinSlaPercentage;

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: moment(currentStart).format("YYYY-MM-DD"),
            toDate: moment(currentEnd).format("YYYY-MM-DD"),
          },
          currentPeriod: {
            totalAssigned: currentMetrics.assignedCount,
            pending: currentMetrics.pendingCount,
            resolved: currentMetrics.resolvedCount,
            slaBreached: currentMetrics.breachedCount,
            closed: currentMetrics.closedCount,
            slaBreachNext48Hours,
            resolvedWithinSla: currentMetrics.resolvedWithinSlaCount,
            withinSlaPercentage: effectiveWithinSlaPercentage,
            avgResolutionTime: effectiveAvgResolutionTime,
            rating: effectiveRating,
          },
          previousPeriod: lastMetrics
            ? {
                totalAssigned: lastMetrics.assignedCount,
                pending: lastMetrics.pendingCount,
                resolved: lastMetrics.resolvedCount,
                slaBreached: lastMetrics.breachedCount,
                closed: lastMetrics.closedCount,
                slaBreachNext48Hours: 0,
                resolvedWithinSla: lastMetrics.resolvedWithinSlaCount,
                withinSlaPercentage: lastMetrics.withinSlaPercentage,
                avgResolutionTime: lastMetrics.avgResolutionTime,
                rating: effectiveRating,
              }
            : null,
          slaBreachNext48Hours,
          withinSlaPercentage: effectiveWithinSlaPercentage,
          avgResolutionTime: effectiveAvgResolutionTime,
          rating: effectiveRating,
        },
        message: "Officer dashboard analytics fetched successfully",
      });
    },
  );

  /**
   * Get all grievances assigned to the logged-in officer
   */
  static getOfficerGrievances = asyncHandler(
    async (req: Request, res: Response) => {
      // req.user contains the authenticated officer info
      const officerId = (req as any).user?.id;
      // console.log(req.user)
      if (!officerId) {
        throw new ApiError({
          status: 401,
          message: "Unauthorized. Officer not found.",
        });
      }

      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 10;
      const search = req.query.search as string;
      const status = (req.query.status as string) || null;
      const feedback = req.query.feedback as string;
      const priority = req.query.priority as string;
      const department = req.query.department as string;

      let sortObj: any = { createdAt: -1 };
      const sortBy = req.query.sortBy as string;
      const sortOrder = req.query.sortOrder as string;
      if (sortBy === "raisedOn" || sortBy === "createdAt") {
        sortObj = { createdAt: sortOrder === "asc" ? 1 : -1 };
      }

      const query: any = {
        assignedOfficer: officerId,
      };

      if (
        req.query.fromDate ||
        req.query.toDate ||
        req.query.startDate ||
        req.query.endDate ||
        req.query.filter ||
        req.query.period
      ) {
        const { currentStart, currentEnd, filterName } =
          resolveDashboardDateRange(req.query);
        if (filterName !== "lifetime") {
          query.createdAt = { $gte: currentStart, $lte: currentEnd };
        }
      }

      if (department) {
        query["classification.department"] = {
          $in: department.split(","),
        };
      }

      if (status) {
        query.status = {
          $in: status.split(","),
        };
      }

      if (priority) {
        query.assignedPriority = {
          $in: priority.split(","),
        };
      }

      if (feedback === "true") {
        if (!query.status) query.status = { $in: ["RESOLVED", "CLOSED"] };
        query.rating = { $ne: null };
      } else if (feedback === "false") {
        if (!query.status) query.status = { $in: ["RESOLVED", "CLOSED"] };
        query.rating = null;
      }

      if (search) {
        const searchRegex = new RegExp(search, "i");
        let searchSubServiceIds: any[] = [];

        try {
          const matchingServices = await Service.find({
            title: searchRegex,
          }).select("_id");
          searchSubServiceIds = matchingServices.map((s) => s._id);
        } catch (e) {}

        query.$or = [
          { grievanceId: searchRegex },
          { "citizenInfo.mobile": searchRegex },
        ];

        if (searchSubServiceIds.length > 0) {
          query.$or.push({
            "classification.service": { $in: searchSubServiceIds },
          });
        }
      }

      const totalCount = await Grievance.countDocuments(query);
      const pagination = buildPagination({ page, limit, totalCount });

      const grievances = await Grievance.find(query)
        .select(
          "grievanceId classification location citizenInfo impact status assignedPriority createdAt assignedAt",
        )
        .populate("classification.department")
        .populate("classification.service")
        .populate("classification.nature")
        .populate("impact.affectedBeneficiary")
        .populate({
          path: "classification.service",
          select: "title titleHindi sla department",
          populate: { path: "department" },
        })
        .populate("location.district", "name_en name_local")
        .populate("location.block", "name_en name_local")
        .populate("location.panchayat", "name_en name_local")
        .populate("location.village", "name_en name_local")
        .populate("location.thana", "name_en name_local type")
        .populate("location.urbanPanchayat", "name_en name_local")
        .populate("location.ward", "name_en name_local")
        .sort(sortObj)
        .skip(pagination.offset)
        .limit(pagination.limit)
        .lean();

      const officerRoleId =
        (req as any).user?.roles?.[0]?._id?.toString() ||
        (req as any).user?.roles?.[0]?.toString();
      const modifiedGrievances =
        await GrievanceController.attachSlaToGrievancesList(
          grievances,
          officerRoleId,
        );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          docs: modifiedGrievances,
          pagination,
        },
        message: "Assigned Grievances retrieved successfully",
      });
    },
  );

  /**
   * Persist grievance feedback & detailed ratings, mapping overallSatisfaction to Grievance.rating
   */
  private static async persistGrievanceFeedback(params: {
    grievance: any;
    body: unknown;
    actor: { id: any; name: string; role: string };
  }) {
    const validation = submitFeedbackSchema.safeParse(params.body);
    if (!validation.success) {
      throw new ApiError({
        status: 400,
        message: validation.error.issues
          .map((e: any) => `${e.path.join(".")}: ${e.message}`)
          .join(", "),
      });
    }

    const {
      easeOfRegistering,
      portalUserFriendliness,
      processingTime,
      communicationAndUpdates,
      actionTakenForResolution,
      overallSatisfaction,
      rating,
      feedbackText,
    } = validation.data;

    const effectiveOverallRating = (overallSatisfaction ?? rating)!;
    const { grievance, actor } = params;

    if (grievance.status !== "RESOLVED" && grievance.status !== "CLOSED") {
      throw new ApiError({
        status: 400,
        message:
          "Feedback can only be submitted for RESOLVED or CLOSED grievances.",
      });
    }

    if (grievance.rating) {
      throw new ApiError({
        status: 400,
        message:
          "Feedback has already been submitted for this grievance and cannot be changed.",
      });
    }

    grievance.rating = effectiveOverallRating;
    grievance.feedbackText = feedbackText;
    await grievance.save();

    const grievanceRating = await GrievanceRating.findOneAndUpdate(
      { grievance: grievance._id },
      {
        grievance: grievance._id,
        citizen: grievance.citizen,
        submittedBy: {
          id: actor.id,
          role: actor.role,
          name: actor.name,
        },
        easeOfRegistering,
        portalUserFriendliness,
        processingTime,
        communicationAndUpdates,
        actionTakenForResolution,
        overallSatisfaction: effectiveOverallRating,
        feedbackText,
      },
      { upsert: true, new: true, runValidators: true },
    );

    await TimelineService.logEvent({
      grievanceId: grievance._id as any,
      type: "CITIZEN_FEEDBACK",
      actor: {
        id: actor.id,
        name: actor.name,
        role: actor.role,
      },
      metadata: timelineTemplates.CITIZEN_FEEDBACK(
        effectiveOverallRating,
        feedbackText || "",
      ),
    });

    return { grievance, grievanceRating };
  }

  /**
   * Submit feedback and star rating on behalf of a citizen by an Agent/CCE
   */
  static submitFeedbackByAgent = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const user = req.user;

      if (!user) {
        throw new ApiError({
          status: 401,
          message: "Unauthorized. Agent not found.",
        });
      }

      const grievance = await Grievance.findById(id);

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      const { grievance: updatedGrievance, grievanceRating } =
        await GrievanceController.persistGrievanceFeedback({
          grievance,
          body: req.body,
          actor: {
            id: user.id as any,
            name: user.name || "System",
            role: user.roles?.[0]?.level || "AGENT",
          },
        });

      return new ApiResponse({
        res,
        status: 200,
        data: {
          ...updatedGrievance.toObject(),
          detailedRating: grievanceRating,
        },
        message: "Feedback submitted successfully on behalf of citizen.",
      });
    },
  );

  /**
   * Submit citizen feedback and star rating for a resolved grievance
   */
  static submitFeedback = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const citizen = req.citizen;

    if (!citizen) {
      throw new ApiError({ status: 401, message: "Unauthorized." });
    }

    const grievance = await Grievance.findById(id);

    if (!grievance) {
      throw new ApiError({ status: 404, message: "Grievance not found." });
    }

    // Verify ownership (match citizen _id or fallback to mobile check if created by agent)
    const isOwner = grievance.citizen?.toString() === citizen._id.toString();
    const isMobileMatch = grievance.citizenInfo?.mobile === citizen.mobile;

    if (!isOwner && !isMobileMatch) {
      throw new ApiError({
        status: 403,
        message: "You are not authorized to review this grievance.",
      });
    }

    const { grievance: updatedGrievance, grievanceRating } =
      await GrievanceController.persistGrievanceFeedback({
        grievance,
        body: req.body,
        actor: {
          id: citizen._id as any,
          name: citizen.fullName || "Citizen",
          role: "CITIZEN",
        },
      });

    return new ApiResponse({
      res,
      status: 200,
      data: {
        ...updatedGrievance.toObject(),
        detailedRating: grievanceRating,
      },
      message: "Feedback submitted successfully. Thank you!",
    });
  });

  /**
   * Resolve a grievance (Citizen)
   */
  static resolveGrievanceByCitizen = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const { remarks } = req.body;
      const citizen = req.citizen;

      if (!citizen) {
        throw new ApiError({ status: 401, message: "Unauthorized." });
      }

      const grievance = await Grievance.findById(id);

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      // Verify ownership
      const isOwner = grievance.citizen?.toString() === citizen._id.toString();
      const isMobileMatch = grievance.citizenInfo?.mobile === citizen.mobile;

      if (!isOwner && !isMobileMatch) {
        throw new ApiError({
          status: 403,
          message:
            "Forbidden. You are not authorized to modify this grievance.",
        });
      }

      if (grievance.status === "RESOLVED") {
        throw new ApiError({
          status: 400,
          message: "Grievance is already resolved.",
        });
      }

      grievance.status = "RESOLVED";
      grievance.resolvedAt = new Date() as any;
      grievance.resolvedReason = remarks || "Resolved by citizen";

      await grievance.save();

      await TimelineService.logEvent({
        grievanceId: grievance._id as any,
        type: "RESOLVED",
        actor: {
          id: citizen._id as any,
          name: citizen.fullName || "Citizen",
          role: "CITIZEN",
        },
        metadata: timelineTemplates.RESOLVED(remarks || "Resolved by citizen"),
      });

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: "Grievance marked as resolved successfully.",
      });
    },
  );

  /**
   * Reopen a grievance (Citizen)
   */
  static reopenGrievance = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const validation = reopenGrievanceSchema.safeParse(req.body);
    if (!validation.success) {
      throw new ApiError({
        status: 400,
        message: validation.error.issues
          .map((e: any) => `${e.path.join(".")}: ${e.message}`)
          .join(", "),
      });
    }
    const { reOpenReason } = validation.data;
    const citizen = req.citizen;

    if (!citizen) {
      throw new ApiError({ status: 401, message: "Unauthorized." });
    }

    const grievance = await Grievance.findById(id);

    if (!grievance) {
      throw new ApiError({ status: 404, message: "Grievance not found." });
    }

    // Verify ownership
    const isOwner = grievance.citizen?.toString() === citizen._id.toString();
    const isMobileMatch = grievance.citizenInfo?.mobile === citizen.mobile;

    if (!isOwner && !isMobileMatch) {
      throw new ApiError({
        status: 403,
        message: "Forbidden. You are not authorized to reopen this grievance.",
      });
    }

    // Enforce status constraint
    if (grievance.status !== "CLOSED" && grievance.status !== "RESOLVED") {
      throw new ApiError({
        status: 400,
        message: "Only CLOSED and RESOLVED grievances can be reopened.",
      });
    }

    // Enforce 7-day constraint based on resolvedAt (when status was likely resolved/closed)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const referenceDate = grievance.resolvedAt
      ? new Date(grievance.resolvedAt)
      : new Date(grievance.updatedAt);

    if (referenceDate < sevenDaysAgo) {
      throw new ApiError({
        status: 400,
        message: `Grievance can only be reopened within 7 days of being closed or resolved. Reopen window is closed.`,
      });
    }

    const oldStatus = grievance.status;
    const oldOfficer = grievance.assignedOfficer;

    grievance.status = "REOPENED";
    grievance.reOpenReason = reOpenReason;

    await FieldVisit.updateMany(
      { grievance: grievance._id, status: "COMPLETED" },
      { $set: { status: "PENDING" } },
    );

    // Escalate to next level if available
    let escalated = false;
    let nextLevelRoleName = "Officer";
    const serviceId = grievance.classification?.service;

    if (serviceId) {
      const serviceDoc = await Service.findById(serviceId);
      const departmentId = serviceDoc?.department;

      if (departmentId) {
        const slaConfig = await SlaConfig.findOne({
          service: serviceId,
          active: true,
        });
        const workflowLevels = await WorkflowLevel.findOne({
          department: departmentId,
          active: true,
        });

        if (
          slaConfig &&
          slaConfig.escalations?.length &&
          workflowLevels?.levels?.length
        ) {
          const sortedLevels = workflowLevels.levels.sort(
            (a: any, b: any) => a.order - b.order,
          );
          let currentLevelIndex = grievance.escalationLevel || 0;

          let nextValidLevelIndex = -1;
          let nextWorkflowLevel = null;

          for (let i = currentLevelIndex + 1; i < sortedLevels.length; i++) {
            const checkRole = sortedLevels[i].role.toString();
            const roleInSla = slaConfig.escalations.some(
              (esc: any) => esc.role.toString() === checkRole,
            );
            if (roleInSla) {
              nextValidLevelIndex = i;
              nextWorkflowLevel = sortedLevels[i];
              break;
            }
          }

          if (nextValidLevelIndex !== -1 && nextWorkflowLevel) {
            const nextRoleId = nextWorkflowLevel.role;
            const eligibleUsers = await User.find({
              roles: nextRoleId,
              status: "ACTIVE",
            }).select("_id");
            const userIds = eligibleUsers.map((u) => u._id);

            if (userIds.length > 0) {
              const tagQuery: any = {
                officer: { $in: userIds },
                services: serviceId,
                active: true,
              };
              const ward =
                grievance.location?.panchayat || grievance.location?.block;
              if (ward) tagQuery.wards = ward;

              const eligibleTags =
                await OfficerTagging.find(tagQuery).select("officer");
              let availableOfficers = [];
              if (eligibleTags.length > 0) {
                const taggedUserIds = eligibleTags.map((t: any) => t.officer);
                availableOfficers = await User.find({
                  _id: { $in: taggedUserIds },
                  status: "ACTIVE",
                })
                  .sort({ escalatedCount: 1 })
                  .limit(1)
                  .populate("roles");
              } else {
                availableOfficers = await User.find({
                  _id: { $in: userIds },
                  status: "ACTIVE",
                })
                  .sort({ escalatedCount: 1 })
                  .limit(1)
                  .populate("roles");
              }

              if (availableOfficers.length > 0) {
                const nextOfficer: any = availableOfficers[0];
                grievance.assignedOfficer = nextOfficer._id as any;
                const reopenAssignedTime = new Date();
                grievance.assignedAt = reopenAssignedTime as any;
                grievance.slaStartDate = reopenAssignedTime as any;
                const { deadline: reopenDeadline } = await GrievanceService.calculateSlaDeadline(
                  grievance.classification?.service,
                  nextOfficer._id,
                  reopenAssignedTime
                );
                grievance.slaDeadline = reopenDeadline as any;
                grievance.slaEndDate = reopenDeadline as any;
                grievance.escalationLevel = nextValidLevelIndex;
                grievance.slaWarningSent = false;

                nextOfficer.escalatedCount =
                  (nextOfficer.escalatedCount || 0) + 1;
                await nextOfficer.save();
                escalated = true;

                nextLevelRoleName = nextOfficer.roles?.[0]?.level || "Officer";

                await GrievanceAnalyticLog.insertMany([
                  {
                    grievance: grievance._id,
                    action: "ESCALATED",
                    metadata: {
                      breachedOfficer: oldOfficer,
                      reason: "CITIZEN_REOPEN",
                    },
                  },
                  {
                    grievance: grievance._id,
                    action: "ASSIGNED",
                    assignedTo: nextOfficer._id,
                    metadata: {
                      previousOfficer: oldOfficer,
                      assignedBy: "CITIZEN_REOPEN",
                    },
                  },
                ]);

                // Notify next officer
                NotificationService.notifyEscalation(
                  nextOfficer._id,
                  oldOfficer,
                  grievance._id,
                  grievance.grievanceId || "",
                ).catch((e) => console.error(e));
              }
            }
          }
        }
      }
    }

    await grievance.save();

    GrievanceService.sendStageSms(
      grievance.citizenInfo?.mobile || citizen.mobile,
      grievance.grievanceId,
      "REOPENED",
      "Grievance Controller",
    );

    // Log to timeline (Status change)
    await TimelineService.logEvent({
      grievanceId: grievance._id as any,
      type: "STATUS_CHANGE" as any,
      actor: {
        id: citizen._id as any,
        name: citizen.fullName || "Citizen",
        role: "CITIZEN",
      },
      metadata: timelineTemplates.STATUS_CHANGE(
        oldStatus,
        "REOPENED",
        reOpenReason,
      ),
    });

    if (escalated) {
      // Log escalation to timeline
      await TimelineService.logEvent({
        grievanceId: grievance._id as any,
        type: "ESCALATED" as any,
        actor: {
          id: citizen._id as any,
          name: "System Auto-Escalation",
          role: "System",
        },
        metadata: timelineTemplates.ESCALATED(
          "N/A",
          nextLevelRoleName,
          "SYSTEM",
        ),
      });
    }

    return new ApiResponse({
      res,
      status: 200,
      data: grievance,
      message: escalated
        ? "Grievance reopened and escalated to the next level."
        : "Grievance reopened successfully.",
    });
  });

  /**
   * Update grievance details (by Officer)
   */
  static updateGrievanceByOfficer = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const updateData = req.body;

      const oldGrievance = await Grievance.findById(id);
      if (!oldGrievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      if (updateData.status === "CLOSED" && oldGrievance.status !== "CLOSED") {
        const hasPhotos =
          (oldGrievance.geotaggedImages &&
            oldGrievance.geotaggedImages.length > 0) ||
          (updateData.geotaggedImages && updateData.geotaggedImages.length > 0);
        if (!hasPhotos) {
          throw new ApiError({
            status: 400,
            message:
              "Cannot resolve grievance: At least one photo of the resolution is required.",
          });
        }

        const completedVisit = await FieldVisit.findOne({
          grievance: id,
          status: { $in: ["COMPLETED", "NOT_APPLICABLE"] },
        });
        if (!completedVisit) {
          throw new ApiError({
            status: 400,
            message:
              "Cannot resolve grievance: A completed field visit is required before resolution.",
          });
        }

        // Notify CCE for feedback reminder
        NotificationService.notifyFeedbackReminder(
          id,
          oldGrievance.grievanceId || "N/A",
        ).catch((e) => console.error(e));
      }

      if (updateData.status === "RESOLVED") {
        if (oldGrievance.status !== "RESOLVED") {
          updateData.resolvedAt = new Date();
          if (updateData.remarks) {
            updateData.resolvedReason = updateData.remarks;
          }
        }
      }

      const oldPhotosCount = oldGrievance.geotaggedImages?.length || 0;

      const grievance = await Grievance.findByIdAndUpdate(id, updateData, {
        new: true,
        runValidators: true,
      });

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      if (
        updateData.status === "RESOLVED" &&
        oldGrievance.status !== "RESOLVED"
      ) {
        PomService.saveContactToList(grievance).catch((e) =>
          console.error("[POM] Contact upload error:", e),
        );
      }

      const newPhotosCount = grievance.geotaggedImages?.length || 0;
      if (newPhotosCount > oldPhotosCount && req.user) {
        const addedPhotos = newPhotosCount - oldPhotosCount;
        const lastPhoto =
          grievance.geotaggedImages?.[grievance.geotaggedImages.length - 1];
        const lat = lastPhoto?.coordinates?.latitude || "N/A";
        const lng = lastPhoto?.coordinates?.longitude || "N/A";

        await TimelineService.logEvent({
          grievanceId: grievance._id as any,
          type: "RESOLUTION_PHOTO",
          actor: {
            id: req.user.id as any,
            name: "OFFICER", // Would normally lookup user
            role: "OFFICER",
          },
          metadata: timelineTemplates.RESOLUTION_PHOTO(addedPhotos, lat, lng),
        });
      }

      if (oldGrievance.status !== grievance.status) {
        GrievanceService.sendStageSms(
          grievance.citizenInfo?.mobile,
          grievance.grievanceId,
          grievance.status,
          "Grievance Controller",
        );
      }

      if (oldGrievance.status !== grievance.status && req.user) {
        await TimelineService.logEvent({
          grievanceId: grievance._id as any,
          type: "STATUS_CHANGE" as any, // assuming type might need adding or it accepts string
          actor: {
            id: req.user.id as any,
            name: "OFFICER",
            role: "OFFICER",
          },
          metadata: timelineTemplates.STATUS_CHANGE(
            oldGrievance.status || "UNKNOWN",
            grievance.status || "UNKNOWN",
          ),
        });
      }

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: "Grievance updated successfully.",
      });
    },
  );

  /**
   * Transfer grievance to another officer
   */
  static transferGrievance = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const { assignedOfficer } = req.body;

      if (!assignedOfficer) {
        throw new ApiError({
          status: 400,
          message: "New assignedOfficer ID is required.",
        });
      }

      const oldGrievance = await Grievance.findById(id);
      if (!oldGrievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }
      const previousOfficer = oldGrievance.assignedOfficer;

      const assignedTime = new Date();
      const updatePayload: any = {
        assignedOfficer,
        assignedAt: assignedTime,
        slaStartDate: assignedTime,
      };
      const { deadline } = await GrievanceService.calculateSlaDeadline(
        oldGrievance.classification?.service,
        assignedOfficer,
        assignedTime
      );
      updatePayload.slaDeadline = deadline;
      updatePayload.slaEndDate = deadline;
      if (!previousOfficer) {
        updatePayload.status = "IN_PROGRESS";
      }

      const grievance = await Grievance.findByIdAndUpdate(id, updatePayload, {
        new: true,
        runValidators: true,
      });

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      if (req.user) {
        await GrievanceAnalyticLog.create({
          grievance: grievance._id,
          action: "ASSIGNED",
          actionBy: (req as any).user.id || (req as any).user._id,
          assignedTo: assignedOfficer,
          metadata: {
            previousOfficer,
          },
        });
      }

      const newOfficer = await User.findById(assignedOfficer).populate("roles");
      let metadataObj: any = {
        description: "Grievance transferred.",
        description_local: "शिकायत स्थानांतरित की गई।",
      };
      if (newOfficer) {
        const roleName =
          (newOfficer.roles as any)?.[0]?.designationEnglish || "Officer";
        metadataObj = timelineTemplates.ASSIGNED(roleName, newOfficer.name);
      }

      await TimelineService.logEvent({
        grievanceId: grievance._id as any,
        type: "TRANSFERRED",
        actor: {
          name: (req as any).user?.name || "System",
          role: (req as any).user?.roles[0]?.designationEnglish || "System",
        },
        metadata: metadataObj,
      });

      if (!previousOfficer) {
        await TimelineService.logEvent({
          grievanceId: grievance._id as any,
          type: "STATUS_CHANGE" as any,
          actor: {
            name: (req as any).user?.name || "System",
            role: (req as any).user?.roles[0]?.designationEnglish || "System",
          },
          metadata: timelineTemplates.STATUS_CHANGE(
            oldGrievance.status || "OPEN",
            "IN_PROGRESS",
          ),
        });
      }

      // Notify the new officer about the transfer
      NotificationService.notifyTransfer(
        assignedOfficer,
        grievance._id,
        grievance.grievanceId,
      ).catch((e) => console.error(e));

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: "Grievance transferred successfully.",
      });
    },
  );

  /**
   * Change status of a grievance
   */
  static updateGrievanceStatus = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const { status, remarks } = req.body;

      if (!status) {
        throw new ApiError({ status: 400, message: "Status is required." });
      }

      const oldGrievance = await Grievance.findById(id);
      if (!oldGrievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }
      const updatePayload: any = { status };
      if (status === "REOPENED") {
        if (
          oldGrievance.status !== "CLOSED" &&
          oldGrievance.status !== "RESOLVED"
        ) {
          throw new ApiError({
            status: 400,
            message:
              "A grievance can only be reopened if it is currently CLOSED or RESOLVED.",
          });
        }
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

        const referenceDate = oldGrievance.resolvedAt
          ? new Date(oldGrievance.resolvedAt)
          : new Date(oldGrievance.updatedAt);

        if (referenceDate < sevenDaysAgo) {
          throw new ApiError({
            status: 400,
            message:
              "Grievance can only be reopened within 7 days of being closed or resolved. Reopen window is closed.",
          });
        }
        await FieldVisit.updateMany(
          { grievance: oldGrievance._id, status: "COMPLETED" },
          { $set: { status: "PENDING" } },
        );
      }

      if (status === "CLOSED") {
        const hasPhotos =
          oldGrievance.geotaggedImages &&
          oldGrievance.geotaggedImages.length > 0;
        if (!hasPhotos) {
          throw new ApiError({
            status: 400,
            message:
              "Cannot close grievance: At least one photo of the resolution is required.",
          });
        }

        const completedVisit = await FieldVisit.findOne({
          grievance: id,
          status: { $in: ["COMPLETED", "NOT_APPLICABLE"] },
        });
        if (!completedVisit) {
          throw new ApiError({
            status: 400,
            message:
              "Cannot close grievance: A completed field visit is required before resolution.",
          });
        }
        // Notify CCE for feedback reminder
        NotificationService.notifyFeedbackReminder(
          id,
          oldGrievance.grievanceId || "N/A",
        ).catch((e) => console.error(e));
        updatePayload.feedbackText = "";
        updatePayload.rating = null;
        await GrievanceRating.deleteOne({ grievance: id });
      }

      if (status === "RESOLVED" && oldGrievance.status !== "RESOLVED") {
        updatePayload.resolvedAt = new Date();
        if (remarks) {
          updatePayload.resolvedReason = remarks;
        }
      }

      const grievance = await Grievance.findByIdAndUpdate(id, updatePayload, {
        new: true,
        runValidators: true,
      });

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      if (status === "RESOLVED" && oldGrievance.status !== "RESOLVED") {
        PomService.saveContactToList(grievance).catch((e) =>
          console.error("[POM] Contact upload error:", e),
        );
      }

      if (oldGrievance.status !== status) {
        GrievanceService.sendStageSms(
          grievance.citizenInfo?.mobile,
          grievance.grievanceId,
          status,
          "Grievance Controller",
        );
      }

      if (req.user) {
        if (status === "RESOLVED") {
          await TimelineService.logEvent({
            grievanceId: grievance._id as any,
            type: "RESOLVED",
            actor: {
              id: (req as any).user.id as any,
              name: req.user.name,
              role: req.user.roles?.[0]?.level || "OFFICER",
            },
            metadata: timelineTemplates.RESOLVED(
              remarks || "Grievance resolved.",
            ),
          });
        } else if (status === "CLOSED") {
          // Find how many hours it took from creation to closed (approx)
          const hours = Math.round(
            (Date.now() - new Date(grievance.createdAt).getTime()) /
              (1000 * 60 * 60),
          );
          await TimelineService.logEvent({
            grievanceId: grievance._id as any,
            type: "COMPLAINT_CLOSED",
            actor: {
              id: (req as any).user.id as any,
              name: req.user.name,
              role: req.user.roles?.[0]?.level || "OFFICER",
            },
            metadata: timelineTemplates.COMPLAINT_CLOSED(hours, remarks),
          });
        } else if (oldGrievance.status !== status) {
          await TimelineService.logEvent({
            grievanceId: grievance._id as any,
            type: "STATUS_CHANGE" as any,
            actor: {
              id: (req as any).user.id as any,
              name: req.user.name,
              role: req.user.roles?.[0]?.level || "OFFICER",
            },
            metadata: timelineTemplates.STATUS_CHANGE(
              oldGrievance.status || "UNKNOWN",
              status,
              remarks,
            ),
          });
        }
      }

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: `Grievance status changed to ${status}.`,
      });
    },
  );

  /**
   * Change priority of a grievance
   */
  static updateGrievancePriority = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;
      const { assignedPriority } = req.body;

      if (!assignedPriority) {
        throw new ApiError({
          status: 400,
          message: "assignedPriority is required.",
        });
      }

      const grievance = await Grievance.findByIdAndUpdate(
        id,
        { assignedPriority },
        { new: true, runValidators: true },
      );

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }
      await TimelineService.logEvent({
        grievanceId: grievance._id,
        type: "PRIORITY_SET",
        actor: {
          id: req.user?.id,
          name: req.user?.name || "System",
          role: req.user?.roles?.[0]?.level || "System",
        },
        metadata: timelineTemplates.PRIORITY_SET(assignedPriority),
      });

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: `Grievance priority changed to ${assignedPriority}.`,
      });
    },
  );

  /**
   * Upload Geotagged images for a grievance (by Officer)
   */
  static uploadGeotaggedImages = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;

      if (!req.files || (req.files as Express.Multer.File[]).length === 0) {
        throw new ApiError({ status: 400, message: "No images provided." });
      }

      const grievance: any = await Grievance.findById(id).populate(
        "classification.service",
      );
      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      const isGeotagMandatory =
        grievance.classification?.service?.geoTagged === true;

      const newGeotaggedImages = [];

      const files = req.files as Express.Multer.File[];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        // Only process images
        if (!file.mimetype.startsWith("image/")) {
          throw new ApiError({
            status: 400,
            message: `File ${file.originalname} is not a valid image.`,
          });
        }

        // Extract GPS data using exifr
        let gpsData;
        try {
          gpsData = await exifr.gps(file.buffer);
        } catch (e) {
          console.error("Error reading geotags from image", e);
          if (isGeotagMandatory) {
            throw new ApiError({
              status: 400,
              message: `Geotagging is mandatory for this service failed to read coordinates.`,
            });
          }
        }

        if (
          (!gpsData || !gpsData.latitude || !gpsData.longitude) &&
          isGeotagMandatory
        ) {
          throw new ApiError({
            status: 400,
            message: `Image ${file.originalname} is not geotagged. This service strictly requires geotagged images. Please ensure location services are enabled on your camera app.`,
          });
        }

        const ext = file.originalname.split(".").pop() || "jpg";
        const folderId = grievance.citizen?.toString() || "agent-created";
        const key = `grievances/${folderId}/geotag-${Date.now()}-${i}-${Math.floor(Math.random() * 10000)}.${ext}`;

        const url = await StorageService.uploadFile(
          key,
          file.buffer,
          file.mimetype,
        );

        const imageRecord: any = {
          url,
          fileName: file.originalname,
          uploadedAt: new Date(),
        };

        if (gpsData && gpsData.latitude && gpsData.longitude) {
          imageRecord.coordinates = {
            latitude: gpsData.latitude,
            longitude: gpsData.longitude,
          };
        }

        newGeotaggedImages.push(imageRecord);
      }

      if (!grievance.geotaggedImages) {
        grievance.geotaggedImages = [];
      }

      grievance.geotaggedImages.push(...newGeotaggedImages);
      await grievance.save();

      return new ApiResponse({
        res,
        status: 200,
        data: grievance,
        message: "Geotagged images uploaded and verified successfully.",
      });
    },
  );

  /**
   * Get single grievance details (for Admin/General) without access restrictions
   */
  static getAdminGrievanceById = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params as { id: string };

      const grievance = await Grievance.findById(id)
        .populate({
          path: "classification.service",
          populate: { path: "department" },
        })
        .populate("classification.department")
        .populate("classification.service")
        .populate("classification.nature")
        .populate("impact.affectedBeneficiary")
        .populate({
          path: "assignedOfficer",
          select: "name roles",
          populate: {
            path: "roles",
          },
        })
        .populate("location.district", "name_en name_local")
        .populate("location.block", "name_en name_local")
        .populate("location.panchayat", "name_en name_local")
        .populate("location.urbanPanchayat", "name_en name_local")
        .populate("location.ward", "name_en name_local ward_number")
        .populate("location.village", "name_en name_local")
        .populate("location.thana", "name_en name_local type")
        .populate("citizenInfo.address.district", "name_en name_local")
        .populate("citizenInfo.address.block", "name_en name_local")
        .populate("citizenInfo.address.panchayat", "name_en name_local")
        .populate("citizenInfo.address.urbanPanchayat", "name_en name_local")
        .populate("citizenInfo.address.ward", "name_en name_local ward_number")
        .populate("citizenInfo.address.village", "name_en name_local")
        .populate("citizenInfo.address.thana", "name_en name_local type")
        .populate("address.district", "name_en name_local")
        .populate("address.block", "name_en name_local")
        .populate("address.panchayat", "name_en name_local")
        .populate("address.urbanPanchayat", "name_en name_local")
        .populate("address.ward", "name_en name_local ward_number")
        .populate("address.village", "name_en name_local")
        .populate("address.thana", "name_en name_local type")
        .populate("channel", "title titleHindi");

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      const [timeline, slaHours, fieldVisits, pomWebhookLogs, detailedRating] =
        await Promise.all([
          TimelineService.getTimelineHistory(id),
          GrievanceController.attachSlaToGrievance(grievance),
          FieldVisit.find({ grievance: id }).sort({
            createdAt: -1,
          }),
          PomService.getWebhookLogsForGrievance(
            grievance._id,
            grievance.grievanceId,
          ),
          GrievanceRating.findOne({ grievance: grievance._id }).lean(),
        ]);

      const responseData = {
        ...grievance.toJSON(),
        timeline,
        slaHours,
        fieldVisits,
        pomWebhookLogs,
        detailedRating,
      };

      return new ApiResponse({
        res,
        status: 200,
        data: responseData,
        message: "Grievance details retrieved successfully",
      });
    },
  );

  /**
   * Get single grievance details for the logged-in officer
   */
  static getOfficerGrievanceById = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params as { id: string };
      const officerId = (req as any).user?.id || (req as any).user?._id;

      if (!officerId) {
        throw new ApiError({
          status: 401,
          message: "Unauthorized. Officer not found.",
        });
      }

      const grievance = await Grievance.findById(id)
        .populate({
          path: "classification.service",
          populate: { path: "department" },
        })
        .populate("classification.department")
        .populate("classification.service")
        .populate("classification.nature")
        .populate("impact.affectedBeneficiary")
        .populate({
          path: "assignedOfficer",
          select: "name roles",
          populate: {
            path: "roles",
          },
        })
        .populate("location.district", "name_en name_local")
        .populate("location.block", "name_en name_local")
        .populate("location.panchayat", "name_en name_local")
        .populate("location.urbanPanchayat", "name_en name_local")
        .populate("location.ward", "name_en name_local ward_number")
        .populate("location.village", "name_en name_local")
        .populate("location.thana", "name_en name_local type")
        .populate("citizenInfo.address.district", "name_en name_local")
        .populate("citizenInfo.address.block", "name_en name_local")
        .populate("citizenInfo.address.panchayat", "name_en name_local")
        .populate("citizenInfo.address.urbanPanchayat", "name_en name_local")
        .populate("citizenInfo.address.ward", "name_en name_local ward_number")
        .populate("citizenInfo.address.village", "name_en name_local")
        .populate("citizenInfo.address.thana", "name_en name_local type")
        .populate("address.district", "name_en name_local")
        .populate("address.block", "name_en name_local")
        .populate("address.panchayat", "name_en name_local")
        .populate("address.urbanPanchayat", "name_en name_local")
        .populate("address.ward", "name_en name_local ward_number")
        .populate("address.village", "name_en name_local")
        .populate("address.thana", "name_en name_local type")
        .populate("channel", "title titleHindi");

      if (!grievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      const assignedOfficerId = grievance.assignedOfficer?._id.toString();

      // Verify ownership: either explicitly assigned OR service falls under their tags
      const isOwner = assignedOfficerId === officerId.toString();
      // console.log(assignedOfficerId,officerId)
      if (!isOwner) {
        throw new ApiError({
          status: 403,
          message: "Access denied. This grievance is not assigned to you.",
        });
      }

      const [timeline, fieldVisits, slaHours, pomWebhookLogs, detailedRating] =
        await Promise.all([
          TimelineService.getTimelineHistory(id),
          FieldVisit.find({ grievance: id }).sort({
            createdAt: -1,
          }),
          GrievanceController.attachSlaToGrievance(grievance),
          PomService.getWebhookLogsForGrievance(
            grievance._id,
            grievance.grievanceId,
          ),
          GrievanceRating.findOne({ grievance: grievance._id }).lean(),
        ]);

      const responseData = {
        ...grievance.toJSON(),
        timeline,
        fieldVisits,
        slaHours,
        pomWebhookLogs,
        detailedRating,
      };

      return new ApiResponse({
        res,
        status: 200,
        data: responseData,
        message: "Grievance details retrieved successfully",
      });
    },
  );

  /**
   * Public API to get grievance status with captcha
   */
  static getPublicGrievanceStatus = asyncHandler(
    async (req: Request, res: Response) => {
      const { id } = req.params;

      const { captchaId, captchaValue } = req.query as {
        captchaId?: string;
        captchaValue?: string;
      };

      if (!captchaId || !captchaValue) {
        throw new ApiError({
          status: 400,
          message: "Both captchaId and captchaValue are required.",
        });
      }

      // Verify Captcha
      try {
        const isValid = await CaptchaService.verifyCaptcha(
          captchaId,
          captchaValue,
        );
        if (!isValid) {
          throw new Error("Invalid Captcha");
        }
      } catch (error: any) {
        throw new ApiError({
          status: 400,
          message: error.message || "Invalid Captcha",
        });
      }

      const publicTimelineTypes: any[] = [
        "COMPLAINT_REGISTERED",
        "STATUS_CHANGE",
        "RESOLVED",
        "COMPLAINT_CLOSED",
        "CITIZEN_FEEDBACK",
      ];

      const maskPhoneNumber = (phone?: string | null) => {
        if (!phone) return phone;
        return phone.length > 4
          ? "X".repeat(phone.length - 4) + phone.slice(-4)
          : phone;
      };

      const grievanceIdParam = Array.isArray(id) ? id[0] : id;

      const grievance = await Grievance.findOne({ grievanceId: grievanceIdParam })
        .select(
          "grievanceId status classification citizenInfo assignedOfficer createdAt",
        )
        .populate({
          path: "classification.service",
          select: "title titleHindi",
        })
        .populate({
          path: "assignedOfficer",
          select: "name",
        });

      if (grievance) {
        const timeline = await TimelineService.getTimelineHistory(
          grievance._id.toString(),
          publicTimelineTypes,
        );

        const maskedCitizenInfo = grievance.citizenInfo
          ? JSON.parse(JSON.stringify(grievance.citizenInfo))
          : null;

        if (maskedCitizenInfo) {
          if (maskedCitizenInfo.mobile) {
            maskedCitizenInfo.mobile = maskPhoneNumber(maskedCitizenInfo.mobile);
          }
          if (maskedCitizenInfo.alternateMobile) {
            maskedCitizenInfo.alternateMobile = maskPhoneNumber(
              maskedCitizenInfo.alternateMobile,
            );
          }
        }

        // Format response to strictly include required fields only
        const responseData = {
          grievanceId: grievance.grievanceId,
          grievanceType: "INTERNAL",
          status: grievance.status,
          isRepeated: Boolean(grievance.isRepeated),
          service: grievance.classification?.service,
          citizenInfo: maskedCitizenInfo,
          assignedOfficer: grievance.assignedOfficer,
          timeline,
        };

        return new ApiResponse({
          res,
          status: 200,
          data: responseData,
          message: "Grievance status retrieved successfully",
        });
      }

      // Fallback to ExternalGrievance if not found in internal grievances
      const externalGrievance = await ExternalGrievance.findOne({
        $or: [
          ...(mongoose.Types.ObjectId.isValid(grievanceIdParam) &&
          /^[0-9a-fA-F]{24}$/.test(grievanceIdParam)
            ? [{ _id: grievanceIdParam }]
            : []),
          { externalComplaintId: grievanceIdParam },
          { internalId: grievanceIdParam },
        ],
      });

      if (!externalGrievance) {
        throw new ApiError({ status: 404, message: "Grievance not found." });
      }

      // Attempt live sync if it has an external ID and isn't totally closed
      if (
        externalGrievance.externalComplaintId &&
        externalGrievance.status !== "CLOSED"
      ) {
        try {
          const result = await ExternalIntegrationService.fetchExternalStatus(
            externalGrievance.departmentCode,
            externalGrievance.externalComplaintId,
          );

          if (result && result.status && result.status !== "UNKNOWN") {
            const latestStatus = result.status;
            let changed = false;

            if (latestStatus !== externalGrievance.status) {
              const oldStatus = externalGrievance.status;
              externalGrievance.status = latestStatus;
              changed = true;

              await TimelineService.logEvent({
                grievanceId: externalGrievance._id as any,
                type: "STATUS_CHANGE" as any,
                actor: {
                  name: "System Sync",
                  role: "System",
                },
                metadata: {
                  ...timelineTemplates.STATUS_CHANGE(oldStatus, latestStatus),
                  oldStatus,
                  newStatus: latestStatus,
                },
              });
            }

            if (result.details) {
              externalGrievance.departmentPayload = {
                ...externalGrievance.departmentPayload,
                ...result.details,
              };
              externalGrievance.markModified("departmentPayload");
              changed = true;
            }

            if (changed) {
              await externalGrievance.save();
            }
          }
        } catch (error) {
          console.warn(
            `[GrievanceController] Public live sync failed for ${externalGrievance.externalComplaintId}`,
            error,
          );
        }
      }

      const externalTimeline = await TimelineService.getTimelineHistory(
        externalGrievance._id.toString(),
        publicTimelineTypes,
      );

      const payload = externalGrievance.departmentPayload || {};
      const externalCitizenName =
        payload.name ||
        payload.complainantName ||
        payload.citizenName ||
        payload.complainant?.name ||
        payload.citizen?.name ||
        undefined;

      const maskedExternalCitizenInfo = {
        ...(externalCitizenName ? { name: externalCitizenName } : {}),
        mobile: maskPhoneNumber(externalGrievance.mobile),
      };

      const externalResponseData = {
        grievanceId:
          externalGrievance.internalId ||
          externalGrievance.externalComplaintId ||
          externalGrievance._id.toString(),
        internalId: externalGrievance.internalId,
        externalComplaintId: externalGrievance.externalComplaintId,
        grievanceType: "EXTERNAL",
        departmentCode: externalGrievance.departmentCode,
        status: externalGrievance.status,
        isRepeated: Boolean(externalGrievance.isRepeated),
        apiSyncStatus: externalGrievance.apiSyncStatus,
        service: null,
        citizenInfo: maskedExternalCitizenInfo,
        assignedOfficer: null,
        createdAt: externalGrievance.createdAt,
        timeline: externalTimeline,
      };

      return new ApiResponse({
        res,
        status: 200,
        data: externalResponseData,
        message: "Grievance status retrieved successfully",
      });
    },
  );

  /**
   * CCE API to get all internal and external complaints by mobile number
   */
  static getGrievancesByMobileForCCE = asyncHandler(
    async (req: Request, res: Response) => {
      const { mobile } = req.query;

      if (!mobile || typeof mobile !== "string") {
        throw new ApiError({
          status: 400,
          message: "Mobile number is required",
        });
      }

      // Internal Grievances
      const internalGrievances = await Grievance.find({
        $or: [
          { "citizenInfo.mobile": { $regex: new RegExp(`${mobile}$`) } },
          {
            "citizenInfo.alternateMobile": { $regex: new RegExp(`${mobile}$`) },
          },
        ],
      })
        .populate("classification.department")
        .populate("classification.service")
        .populate("assignedOfficer")
        .lean();

      // External Grievances
      const externalGrievances = await ExternalGrievance.find({
        mobile: { $regex: new RegExp(`${mobile}$`) },
      }).lean();

      // Combine and sort (newest first)
      const combinedGrievances = [
        ...internalGrievances.map((g: any) => ({ ...g, isRepeated: Boolean(g.isRepeated) })),
        ...externalGrievances.map((g: any) => ({ ...g, isRepeated: Boolean(g.isRepeated) })),
      ].sort((a: any, b: any) => {
        return (
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      });

      return new ApiResponse({
        res,
        status: 200,
        data: combinedGrievances,
        message: "Grievances fetched successfully by mobile number",
      });
    },
  );

  /**
   * CCE: Approve a PENDING citizen grievance and auto-assign to an eligible officer
   */
  static approveAndAutoAssignGrievance = asyncHandler(
    async (req: Request, res: Response) => {
      const id = req.params.id as string;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        throw new ApiError({
          status: 400,
          message: "Invalid grievance id",
        });
      }

      const { remarks } = approveAndAutoAssignSchema.parse(req.body ?? {});
      const actorUserId = (req as any).user?.id || (req as any).user?._id;

      const { grievance, autoAssigned } =
        await GrievanceService.approveAndAutoAssignGrievance(
          id,
          actorUserId,
          remarks,
        );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          grievance,
          autoAssigned,
        },
        message: autoAssigned
          ? "Grievance approved and auto-assigned successfully."
          : "Grievance approved and marked as OPEN; no eligible officer found for auto-assignment.",
      });
    },
  );
}
