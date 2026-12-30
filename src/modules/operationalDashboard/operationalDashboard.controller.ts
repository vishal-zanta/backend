import mongoose from "mongoose";
import { Request, Response } from "express";
import moment from "moment";
import { z } from "zod";
import { asyncHandler } from "../../middlewares/asyncHandler.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import ApiResponse from "../../utils/apiResponse.js";
import { ActivityService } from "../activity/activity.service.js";
import { Call } from "../call/call.model.js";
import { ComplaintSource } from "../complaintSource/complaintSource.model.js";
import { ExternalGrievance } from "../externalGrievance/externalGrievance.model.js";
import { Grievance } from "../grievance/grievance.model.js";
import { GrievanceAnalyticLog } from "../grievance/grievanceAnalyticLog.model.js";
import { Role } from "../roles/role.model.js";
import { User } from "../users/user.model.js";
import {
  callVolumeTrafficQuerySchema,
  ccePerformanceQuerySchema,
  citizenInteractionQuerySchema,
  grievanceManagementQuerySchema,
  performanceDashboardQuerySchema,
  resolveOperationalDateRange,
  resolvePeakHoursWindow,
  serviceWiseCountQuerySchema,
  slaPerformanceQuerySchema,
} from "./operationalDashboard.dto.js";
import { PerformanceDashboardService } from "./performanceDashboard.service.js";

const IST_TIMEZONE = "+05:30";
const FIFTEEN_MINUTES_SECONDS = 15 * 60;

function parseValidatedQuery<T extends z.ZodTypeAny>(
  schema: T,
  query: unknown,
): z.infer<T> {
  const validation = schema.safeParse(query);
  if (!validation.success) {
    const message = validation.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join(", ");
    throw new ApiError({ status: 400, message: `Validation failed: ${message}` });
  }
  return validation.data;
}

function formatTalkDuration(totalSeconds: number): string {
  const safeSeconds = Math.max(0, Math.round(totalSeconds || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const mins = Math.floor((safeSeconds % 3600) / 60);
  const secs = safeSeconds % 60;

  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m ${secs}s` : `${hours}h ${secs}s`;
  }
  if (mins > 0) {
    return `${mins}m ${secs}s`;
  }
  return `${secs}s`;
}

/**
 * Builds shared MongoDB `$addFields` stages to normalize call duration,
 * answered/missed classification, and IVR outcome buckets consistently
 * across summary metrics and charts.
 */
function buildCallClassificationStages() {
  return [
    {
      $addFields: {
        parsedDuration: {
          $cond: [
            { $gt: [{ $ifNull: ["$durationSeconds", 0] }, 0] },
            "$durationSeconds",
            {
              $cond: [
                {
                  $and: [
                    { $eq: [{ $type: "$duration" }, "string"] },
                    { $regexMatch: { input: "$duration", regex: /^[0-9]+s?$/ } },
                  ],
                },
                {
                  $toInt: {
                    $arrayElemAt: [{ $split: ["$duration", "s"] }, 0],
                  },
                },
                0,
              ],
            },
          ],
        },
        isDroppedFlag: {
          $or: [
            { $eq: ["$status", "Dropped"] },
            {
              $regexMatch: {
                input: { $ifNull: ["$disposition", ""] },
                regex: /drop/i,
              },
            },
          ],
        },
        isTransferredFlag: {
          $or: [
            { $eq: ["$status", "Transferred"] },
            {
              $regexMatch: {
                input: { $ifNull: ["$disposition", ""] },
                regex: /transfer/i,
              },
            },
          ],
        },
        isRejectedFlag: {
          $or: [
            { $eq: ["$status", "Rejected"] },
            {
              $regexMatch: {
                input: { $ifNull: ["$disposition", ""] },
                regex: /reject/i,
              },
            },
          ],
        },
        isExplicitIvrCompletedFlag: {
          $or: [
            { $eq: ["$status", "IVR Completed"] },
            {
              $regexMatch: {
                input: { $ifNull: ["$disposition", ""] },
                regex: /ivr.*complet/i,
              },
            },
          ],
        },
      },
    },
    {
      $addFields: {
        isMissed: {
          $cond: [
            {
              $and: [
                { $not: ["$isDroppedFlag"] },
                { $not: ["$isTransferredFlag"] },
                { $not: ["$isExplicitIvrCompletedFlag"] },
                {
                  $or: [
                    "$isRejectedFlag",
                    { $in: ["$status", ["Missed", "Ringing", "Pending", "Initiated"]] },
                    {
                      $regexMatch: {
                        input: { $ifNull: ["$disposition", ""] },
                        regex: /miss|ring/i,
                      },
                    },
                    {
                      $and: [
                        { $eq: ["$status", "Completed"] },
                        { $eq: ["$parsedDuration", 0] },
                      ],
                    },
                  ],
                },
              ],
            },
            1,
            0,
          ],
        },
      },
    },
    {
      $addFields: {
        isAnswered: {
          $cond: [
            {
              $and: [
                { $not: ["$isDroppedFlag"] },
                { $not: ["$isTransferredFlag"] },
                { $not: ["$isRejectedFlag"] },
                { $eq: ["$isMissed", 0] },
                {
                  $or: [
                    { $in: ["$status", ["Answered", "In Call"]] },
                    {
                      $regexMatch: {
                        input: { $ifNull: ["$disposition", ""] },
                        regex: /answer|talk|connect/i,
                      },
                    },
                    {
                      $and: [
                        { $eq: ["$status", "Completed"] },
                        { $gt: ["$parsedDuration", 0] },
                      ],
                    },
                  ],
                },
              ],
            },
            1,
            0,
          ],
        },
        // Mutually exclusive IVR pie outcome across all calls in the period
        ivrOutcome: {
          $cond: [
            {
              $or: [
                "$isTransferredFlag",
                { $eq: ["$status", "In Call"] },
              ],
            },
            "TRANSFERRED_TO_AGENT",
            {
              $cond: [
                {
                  $or: [
                    "$isDroppedFlag",
                    { $eq: ["$isMissed", 1] },
                    "$isRejectedFlag",
                  ],
                },
                "DROPPED_IN_IVR",
                "IVR_COMPLETED",
              ],
            },
          ],
        },
      },
    },
    {
      $addFields: {
        isWithin15Mins: {
          $cond: [
            {
              $and: [
                { $eq: ["$isAnswered", 1] },
                { $lte: ["$parsedDuration", FIFTEEN_MINUTES_SECONDS] },
              ],
            },
            1,
            0,
          ],
        },
      },
    },
  ];
}

interface PeriodCallSummary {
  totalCalls: number;
  receivedCalls: number;
  outboundCalls: number;
  answeredCalls: number;
  missedCalls: number;
  droppedCalls: number;
  ivrCompletedCalls: number;
  transferredToAgentCalls: number;
  droppedInIvrCalls: number;
  answerRate: number;
  missRate: number;
  avgCallDurationSeconds: number;
}

export class OperationalDashboardController {
  /**
   * Get call volume and traffic analytics for the Operational Dashboard.
   * Includes total/missed/received/answered call metrics, time-series trend
   * for received vs answered calls, and IVR outcome pie chart breakdown.
   */
  static getCallVolumeAndTraffic = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        callVolumeTrafficQuerySchema,
        req.query,
      );
      const { callType, fromHour, toHour } = validatedQuery;

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        formatStr,
        filterName,
      } = resolveOperationalDateRange(validatedQuery);

      const peakWindow = resolvePeakHoursWindow(fromHour, toHour);

      const baseCallTypeFilter: Record<string, unknown> =
        callType !== "All" ? { callType } : {};

      const classificationStages = buildCallClassificationStages();

      const getPeriodSummary = async (
        startDate: Date,
        endDate: Date,
      ): Promise<PeriodCallSummary> => {
        const rows = await Call.aggregate([
          {
            $match: {
              ...baseCallTypeFilter,
              createdAt: { $gte: startDate, $lte: endDate },
            },
          },
          ...classificationStages,
          {
            $group: {
              _id: null,
              totalCalls: { $sum: 1 },
              receivedCalls: {
                $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
              },
              outboundCalls: {
                $sum: { $cond: [{ $eq: ["$callType", "Outbound"] }, 1, 0] },
              },
              answeredCalls: { $sum: "$isAnswered" },
              missedCalls: { $sum: "$isMissed" },
              droppedCalls: {
                $sum: { $cond: ["$isDroppedFlag", 1, 0] },
              },
              ivrCompletedCalls: {
                $sum: {
                  $cond: [{ $eq: ["$ivrOutcome", "IVR_COMPLETED"] }, 1, 0],
                },
              },
              transferredToAgentCalls: {
                $sum: {
                  $cond: [{ $eq: ["$ivrOutcome", "TRANSFERRED_TO_AGENT"] }, 1, 0],
                },
              },
              droppedInIvrCalls: {
                $sum: {
                  $cond: [{ $eq: ["$ivrOutcome", "DROPPED_IN_IVR"] }, 1, 0],
                },
              },
              answeredDurationSum: {
                $sum: {
                  $cond: [{ $eq: ["$isAnswered", 1] }, "$parsedDuration", 0],
                },
              },
            },
          },
        ]);

        const stat = rows[0] || {
          totalCalls: 0,
          receivedCalls: 0,
          outboundCalls: 0,
          answeredCalls: 0,
          missedCalls: 0,
          droppedCalls: 0,
          ivrCompletedCalls: 0,
          transferredToAgentCalls: 0,
          droppedInIvrCalls: 0,
          answeredDurationSum: 0,
        };

        const denominator =
          callType === "Outbound" ? stat.totalCalls : stat.receivedCalls || stat.totalCalls;

        return {
          totalCalls: stat.totalCalls,
          receivedCalls: stat.receivedCalls,
          outboundCalls: stat.outboundCalls,
          answeredCalls: stat.answeredCalls,
          missedCalls: stat.missedCalls,
          droppedCalls: stat.droppedCalls,
          ivrCompletedCalls: stat.ivrCompletedCalls,
          transferredToAgentCalls: stat.transferredToAgentCalls,
          droppedInIvrCalls: stat.droppedInIvrCalls,
          answerRate:
            denominator > 0
              ? Number(((stat.answeredCalls / denominator) * 100).toFixed(1))
              : 0,
          missRate:
            denominator > 0
              ? Number(((stat.missedCalls / denominator) * 100).toFixed(1))
              : 0,
          avgCallDurationSeconds:
            stat.answeredCalls > 0
              ? Math.round(stat.answeredDurationSum / stat.answeredCalls)
              : 0,
        };
      };

      const isMonthlySixWeeks = filterName === "monthly";
      const sixWeeksStart = moment()
        .utcOffset(IST_TIMEZONE)
        .subtract(41, "days")
        .startOf("day")
        .toDate();
      const sixWeeksEnd = moment().utcOffset(IST_TIMEZONE).endOf("day").toDate();

      const barGraphMatchStart = isMonthlySixWeeks ? sixWeeksStart : currentStart;
      const barGraphMatchEnd = isMonthlySixWeeks ? sixWeeksEnd : currentEnd;
      const barGraphFormat = isMonthlySixWeeks ? "%Y-%m-%d" : formatStr;

      const peakHoursPipeline: any[] = [
        {
          $match: {
            ...baseCallTypeFilter,
            createdAt: { $gte: peakWindow.startDate, $lte: peakWindow.endDate },
          },
        },
        ...classificationStages,
        {
          $addFields: {
            istParts: {
              $dateToParts: { date: "$createdAt", timezone: IST_TIMEZONE },
            },
          },
        },
      ];

      if (peakWindow.hasCustomHours) {
        peakHoursPipeline.push({
          $group: {
            _id: {
              hour: "$istParts.hour",
              minute: {
                $subtract: [
                  "$istParts.minute",
                  { $mod: ["$istParts.minute", 5] },
                ],
              },
            },
            incomingCalls: {
              $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
            },
            answeredCalls: { $sum: "$isAnswered" },
          },
        });
      } else {
        peakHoursPipeline.push({
          $group: {
            _id: "$istParts.hour",
            incomingCalls: {
              $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
            },
            answeredCalls: { $sum: "$isAnswered" },
          },
        });
      }

      const [currentPeriod, previousPeriod, barGraphRows, peakHourRows] =
        await Promise.all([
          getPeriodSummary(currentStart, currentEnd),
          hasPreviousPeriod && lastStart && lastEnd
            ? getPeriodSummary(lastStart, lastEnd)
            : Promise.resolve(null),
          Call.aggregate([
            {
              $match: {
                ...baseCallTypeFilter,
                createdAt: { $gte: barGraphMatchStart, $lte: barGraphMatchEnd },
              },
            },
            ...classificationStages,
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: barGraphFormat,
                    date: "$createdAt",
                    timezone: IST_TIMEZONE,
                  },
                },
                totalCalls: { $sum: 1 },
                receivedCalls: {
                  $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
                },
                answeredCalls: { $sum: "$isAnswered" },
                missedCalls: { $sum: "$isMissed" },
              },
            },
            { $sort: { _id: 1 } },
          ]),
          Call.aggregate(peakHoursPipeline),
        ]);

      // Build bar graph buckets matching filter:
      // daily -> hours (0..23), weekly -> Sun/Mon/..., monthly -> Week 1..Week 6, yearly/custom -> adaptive
      const barMap = new Map<string, any>(
        barGraphRows.map((row: any) => [row._id, row]),
      );

      let trafficBarGraph: any[] = [];
      if (isMonthlySixWeeks) {
        for (let w = 0; w < 6; w++) {
          const wStart = moment(sixWeeksStart)
            .utcOffset(IST_TIMEZONE)
            .add(w * 7, "days")
            .startOf("day");
          const wEnd = moment(wStart).add(6, "days").endOf("day");
          let totalCalls = 0;
          let receivedCalls = 0;
          let answeredCalls = 0;
          let missedCalls = 0;

          const dayCur = moment(wStart);
          while (dayCur.isSameOrBefore(wEnd, "day")) {
            const hit = barMap.get(dayCur.format("YYYY-MM-DD"));
            if (hit) {
              totalCalls += hit.totalCalls || 0;
              receivedCalls += hit.receivedCalls || 0;
              answeredCalls += hit.answeredCalls || 0;
              missedCalls += hit.missedCalls || 0;
            }
            dayCur.add(1, "day");
          }

          const weekLabel = `Week ${w + 1}`;
          trafficBarGraph.push({
            _id: weekLabel,
            label: weekLabel,
            fromDate: wStart.format("YYYY-MM-DD"),
            toDate: wEnd.format("YYYY-MM-DD"),
            totalCalls,
            receivedCalls,
            answeredCalls,
            missedCalls,
          });
        }
      } else if (barGraphFormat === "%Y-%m-%d %H:00") {
        const cur = moment(barGraphMatchStart).utcOffset(IST_TIMEZONE).startOf("hour");
        const end = moment(barGraphMatchEnd).utcOffset(IST_TIMEZONE).startOf("hour");
        while (cur.isSameOrBefore(end)) {
          const key = cur.format("YYYY-MM-DD HH:00");
          const hit = barMap.get(key);
          const hourNum = cur.hour();
          trafficBarGraph.push({
            _id: key,
            date: key,
            hour: hourNum,
            time: cur.format("HH:00"),
            label: String(hourNum),
            totalCalls: hit?.totalCalls || 0,
            receivedCalls: hit?.receivedCalls || 0,
            answeredCalls: hit?.answeredCalls || 0,
            missedCalls: hit?.missedCalls || 0,
          });
          cur.add(1, "hour");
        }
      } else if (barGraphFormat === "%Y-%m") {
        const end = moment(barGraphMatchEnd).utcOffset(IST_TIMEZONE).startOf("month");
        const cur = moment(barGraphMatchStart).utcOffset(IST_TIMEZONE).startOf("month");
        const totalMonths = end.diff(cur, "months") + 1;
        while (cur.isSameOrBefore(end, "month")) {
          const key = cur.format("YYYY-MM");
          const hit = barMap.get(key);
          trafficBarGraph.push({
            _id: key,
            date: key,
            label: totalMonths > 12 ? cur.format("MMM YYYY") : cur.format("MMM"),
            totalCalls: hit?.totalCalls || 0,
            receivedCalls: hit?.receivedCalls || 0,
            answeredCalls: hit?.answeredCalls || 0,
            missedCalls: hit?.missedCalls || 0,
          });
          cur.add(1, "month");
        }
      } else {
        const cur = moment(barGraphMatchStart).utcOffset(IST_TIMEZONE).startOf("day");
        const end = moment(barGraphMatchEnd).utcOffset(IST_TIMEZONE).startOf("day");
        while (cur.isSameOrBefore(end, "day")) {
          const key = cur.format("YYYY-MM-DD");
          const hit = barMap.get(key);
          trafficBarGraph.push({
            _id: key,
            date: key,
            label: filterName === "weekly" ? cur.format("ddd") : cur.format("DD MMM"),
            dayName: cur.format("dddd"),
            totalCalls: hit?.totalCalls || 0,
            receivedCalls: hit?.receivedCalls || 0,
            answeredCalls: hit?.answeredCalls || 0,
            missedCalls: hit?.missedCalls || 0,
          });
          cur.add(1, "day");
        }
      }

      // Build Peak Hours line graph (ALWAYS today only)
      const peakTimeline: any[] = [];
      if (peakWindow.hasCustomHours) {
        const slotMap = new Map<string, { incomingCalls: number; answeredCalls: number }>(
          peakHourRows.map((r: any) => [
            `${String(r._id.hour).padStart(2, "0")}:${String(r._id.minute).padStart(2, "0")}`,
            { incomingCalls: r.incomingCalls || 0, answeredCalls: r.answeredCalls || 0 },
          ]),
        );

        const startSlot = peakWindow.fromMinutes - (peakWindow.fromMinutes % 5);
        for (let m = startSlot; m <= peakWindow.toMinutes; m += 5) {
          const hh = String(Math.floor(m / 60)).padStart(2, "0");
          const mm = String(m % 60).padStart(2, "0");
          const timeStr = `${hh}:${mm}`;
          const hit = slotMap.get(timeStr);
          peakTimeline.push({
            time: timeStr,
            label: timeStr,
            incomingCalls: hit?.incomingCalls || 0,
            answeredCalls: hit?.answeredCalls || 0,
          });
        }
      } else {
        const hourMap = new Map<number, { incomingCalls: number; answeredCalls: number }>(
          peakHourRows.map((r: any) => [
            r._id,
            { incomingCalls: r.incomingCalls || 0, answeredCalls: r.answeredCalls || 0 },
          ]),
        );
        for (let h = 0; h < 24; h++) {
          const hit = hourMap.get(h);
          const timeStr = `${String(h).padStart(2, "0")}:00`;
          peakTimeline.push({
            hour: h,
            time: timeStr,
            label: String(h),
            incomingCalls: hit?.incomingCalls || 0,
            answeredCalls: hit?.answeredCalls || 0,
          });
        }
      }

      const pieTotal = currentPeriod.totalCalls;
      const toPercent = (count: number) =>
        pieTotal > 0 ? Number(((count / pieTotal) * 100).toFixed(1)) : 0;

      const pieChart = [
        {
          name: "Total Calls",
          key: "totalCalls",
          count: currentPeriod.totalCalls,
          percentage: currentPeriod.totalCalls > 0 ? 100 : 0,
        },
        {
          name: "Answered Calls",
          key: "answeredCalls",
          count: currentPeriod.answeredCalls,
          percentage: toPercent(currentPeriod.answeredCalls),
        },
        {
          name: "Transfer Calls",
          key: "transferredCalls",
          count: currentPeriod.transferredToAgentCalls,
          percentage: toPercent(currentPeriod.transferredToAgentCalls),
        },
        {
          name: "Drop Calls",
          key: "droppedCalls",
          count: currentPeriod.droppedCalls,
          percentage: toPercent(currentPeriod.droppedCalls),
        },
      ];

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          callType,
          dateRange: {
            fromDate: moment(currentStart).utcOffset(IST_TIMEZONE).format("YYYY-MM-DD"),
            toDate: moment(currentEnd).utcOffset(IST_TIMEZONE).format("YYYY-MM-DD"),
          },
          metrics: {
            currentPeriod,
            previousPeriod,
          },
          charts: {
            trafficBarGraph,
            pieChart,
            peakHoursLineGraph: {
              date: moment().utcOffset(IST_TIMEZONE).format("YYYY-MM-DD"),
              granularity: peakWindow.hasCustomHours ? "5min" : "hour",
              fromHour: peakWindow.fromHourLabel,
              toHour: peakWindow.toHourLabel,
              timeline: peakTimeline,
            },
          },
        },
        message: "Call volume and traffic analytics fetched successfully",
      });
    },
  );

  /**
   * Get CCE performance analytics for the Operational Dashboard.
   * Supports date filters and optional `cceId` to scope all metrics, trend, and agent details
   * to a single CCE (or aggregate across all CCEs when omitted).
   */
  static getCcePerformance = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        ccePerformanceQuerySchema,
        req.query,
      );
      const { cceId, callType } = validatedQuery;

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        formatStr,
        filterName,
      } = resolveOperationalDateRange(validatedQuery);

      let selectedCceUser: any = null;
      let targetAgentObjectIds: mongoose.Types.ObjectId[] | null = null;

      if (cceId) {
        selectedCceUser = await User.findById(cceId)
          .select("name userCode email phone isBreak status roles cceConfig")
          .lean();
        if (!selectedCceUser) {
          throw new ApiError({ status: 404, message: "CCE user not found" });
        }
        targetAgentObjectIds = [new mongoose.Types.ObjectId(cceId)];
      }

      const baseCallMatch: Record<string, unknown> = {};
      if (callType !== "All") {
        baseCallMatch.callType = callType;
      }
      if (targetAgentObjectIds) {
        baseCallMatch.agent = { $in: targetAgentObjectIds };
      }

      const classificationStages = buildCallClassificationStages();

      const getActiveAgentPresence = async () => {
        if (cceId) {
          const activity = await ActivityService.getUserActivity(cceId);
          const isOnline = activity.isOnline;
          return {
            activeAgents: isOnline ? 1 : 0,
            totalAgents: selectedCceUser?.status === "ACTIVE" ? 1 : 0,
            onlineUserIds: isOnline ? new Set<string>([cceId]) : new Set<string>(),
            agentsList: selectedCceUser ? [selectedCceUser] : [],
          };
        }

        const cceRoles = await Role.find({
          level: { $in: ["CCE", "Supervisor"] },
        })
          .select("_id")
          .lean();
        const roleIds = cceRoles.map((r) => r._id);

        const [agentsList, activeCce, activeSupervisors] = await Promise.all([
          roleIds.length > 0
            ? User.find({ roles: { $in: roleIds }, status: "ACTIVE" })
                .select("name userCode email phone isBreak status cceConfig")
                .lean()
            : Promise.resolve([]),
          ActivityService.getActiveUsers("CCE"),
          ActivityService.getActiveUsers("Supervisor"),
        ]);

        const onlineUserIds = new Set<string>([
          ...activeCce.users.map((u) => u.userId),
          ...activeSupervisors.users.map((u) => u.userId),
        ]);

        return {
          activeAgents: onlineUserIds.size,
          totalAgents: agentsList.length,
          onlineUserIds,
          agentsList,
        };
      };

      const fetchPeriodMetrics = async (
        startDate: Date,
        endDate: Date,
        activeAgentsCount: number,
        totalAgentsCount: number,
      ) => {
        const grievanceMatch: Record<string, unknown> = {
          createdAt: { $gte: startDate, $lte: endDate },
        };
        if (targetAgentObjectIds) {
          grievanceMatch.createdBy = { $in: targetAgentObjectIds };
        }

        const [callRows, internalComplaintsCount, externalComplaintsCount, grievanceRatingRows] =
          await Promise.all([
            Call.aggregate([
              {
                $match: {
                  ...baseCallMatch,
                  createdAt: { $gte: startDate, $lte: endDate },
                },
              },
              ...classificationStages,
              {
                $group: {
                  _id: null,
                  totalCalls: { $sum: 1 },
                  receivedCalls: {
                    $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
                  },
                  outboundCalls: {
                    $sum: { $cond: [{ $eq: ["$callType", "Outbound"] }, 1, 0] },
                  },
                  answeredCalls: { $sum: "$isAnswered" },
                  missedCalls: { $sum: "$isMissed" },
                  droppedCalls: {
                    $sum: { $cond: ["$isDroppedFlag", 1, 0] },
                  },
                  transferredCalls: {
                    $sum: { $cond: ["$isTransferredFlag", 1, 0] },
                  },
                  callsWithin15Mins: { $sum: "$isWithin15Mins" },
                  answeredDurationSum: {
                    $sum: {
                      $cond: [{ $eq: ["$isAnswered", 1] }, "$parsedDuration", 0],
                    },
                  },
                  callRatingSum: { $sum: { $ifNull: ["$rating", 0] } },
                  callRatingCount: {
                    $sum: {
                      $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, 1, 0],
                    },
                  },
                },
              },
            ]),
            Grievance.countDocuments(grievanceMatch),
            ExternalGrievance.countDocuments(grievanceMatch),
            Grievance.aggregate([
              {
                $match: {
                  ...grievanceMatch,
                  rating: { $exists: true, $ne: null, $gt: 0 },
                },
              },
              {
                $group: {
                  _id: null,
                  ratingSum: { $sum: "$rating" },
                  ratingCount: { $sum: 1 },
                },
              },
            ]),
          ]);

        const stat = callRows[0] || {
          totalCalls: 0,
          receivedCalls: 0,
          outboundCalls: 0,
          answeredCalls: 0,
          missedCalls: 0,
          droppedCalls: 0,
          transferredCalls: 0,
          callsWithin15Mins: 0,
          answeredDurationSum: 0,
          callRatingSum: 0,
          callRatingCount: 0,
        };

        const gRating = grievanceRatingRows[0] || { ratingSum: 0, ratingCount: 0 };
        const totalRatingSum = (stat.callRatingSum || 0) + (gRating.ratingSum || 0);
        const totalRatingCount = (stat.callRatingCount || 0) + (gRating.ratingCount || 0);

        const avgTalkTimeSeconds =
          stat.answeredCalls > 0
            ? Math.round(stat.answeredDurationSum / stat.answeredCalls)
            : 0;

        return {
          activeAgents: activeAgentsCount,
          totalAgents: totalAgentsCount,
          avgTalkTime: formatTalkDuration(avgTalkTimeSeconds),
          avgTalkTimeSeconds,
          callsWithin15Mins: stat.callsWithin15Mins,
          callsWithin15MinsRate:
            stat.answeredCalls > 0
              ? Number(((stat.callsWithin15Mins / stat.answeredCalls) * 100).toFixed(1))
              : 0,
          totalCalls: stat.totalCalls,
          receivedCalls: stat.receivedCalls,
          outboundCalls: stat.outboundCalls,
          answeredCalls: stat.answeredCalls,
          missedCalls: stat.missedCalls,
          droppedCalls: stat.droppedCalls,
          transferredCalls: stat.transferredCalls,
          totalTalkTimeSeconds: stat.answeredDurationSum,
          complaintsRaised: internalComplaintsCount + externalComplaintsCount,
          csat:
            totalRatingCount > 0
              ? Number((totalRatingSum / totalRatingCount).toFixed(1))
              : 0,
        };
      };

      const presence = await getActiveAgentPresence();

      const [
        currentPeriod,
        previousPeriod,
        trendRows,
        perAgentCallRows,
        perAgentGrievanceRows,
        perAgentExternalRows,
      ] = await Promise.all([
        fetchPeriodMetrics(
          currentStart,
          currentEnd,
          presence.activeAgents,
          presence.totalAgents,
        ),
        hasPreviousPeriod && lastStart && lastEnd
          ? fetchPeriodMetrics(
              lastStart,
              lastEnd,
              presence.activeAgents,
              presence.totalAgents,
            )
          : Promise.resolve(null),
        Call.aggregate([
          {
            $match: {
              ...baseCallMatch,
              createdAt: { $gte: currentStart, $lte: currentEnd },
            },
          },
          ...classificationStages,
          {
            $group: {
              _id: {
                $dateToString: {
                  format: formatStr,
                  date: "$createdAt",
                  timezone: IST_TIMEZONE,
                },
              },
              totalCalls: { $sum: 1 },
              answeredCalls: { $sum: "$isAnswered" },
              missedCalls: { $sum: "$isMissed" },
              callsWithin15Mins: { $sum: "$isWithin15Mins" },
              answeredDurationSum: {
                $sum: {
                  $cond: [{ $eq: ["$isAnswered", 1] }, "$parsedDuration", 0],
                },
              },
            },
          },
          { $sort: { _id: 1 } },
        ]),
        Call.aggregate([
          {
            $match: {
              ...baseCallMatch,
              createdAt: { $gte: currentStart, $lte: currentEnd },
            },
          },
          ...classificationStages,
          {
            $group: {
              _id: "$agent",
              totalCalls: { $sum: 1 },
              receivedCalls: {
                $sum: { $cond: [{ $eq: ["$callType", "Inbound"] }, 1, 0] },
              },
              outboundCalls: {
                $sum: { $cond: [{ $eq: ["$callType", "Outbound"] }, 1, 0] },
              },
              answeredCalls: { $sum: "$isAnswered" },
              missedCalls: { $sum: "$isMissed" },
              droppedCalls: {
                $sum: { $cond: ["$isDroppedFlag", 1, 0] },
              },
              transferredCalls: {
                $sum: { $cond: ["$isTransferredFlag", 1, 0] },
              },
              callsWithin15Mins: { $sum: "$isWithin15Mins" },
              answeredDurationSum: {
                $sum: {
                  $cond: [{ $eq: ["$isAnswered", 1] }, "$parsedDuration", 0],
                },
              },
              ratingSum: { $sum: { $ifNull: ["$rating", 0] } },
              ratingCount: {
                $sum: {
                  $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, 1, 0],
                },
              },
            },
          },
        ]),
        Grievance.aggregate([
          {
            $match: {
              createdAt: { $gte: currentStart, $lte: currentEnd },
              ...(targetAgentObjectIds
                ? { createdBy: { $in: targetAgentObjectIds } }
                : { createdBy: { $ne: null } }),
            },
          },
          {
            $group: {
              _id: "$createdBy",
              count: { $sum: 1 },
              ratingSum: {
                $sum: { $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, "$rating", 0] },
              },
              ratingCount: {
                $sum: { $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, 1, 0] },
              },
            },
          },
        ]),
        ExternalGrievance.aggregate([
          {
            $match: {
              createdAt: { $gte: currentStart, $lte: currentEnd },
              ...(targetAgentObjectIds
                ? { createdBy: { $in: targetAgentObjectIds } }
                : { createdBy: { $ne: null } }),
            },
          },
          {
            $group: {
              _id: "$createdBy",
              count: { $sum: 1 },
            },
          },
        ]),
      ]);

      const performanceTrend = trendRows.map((row: any) => {
        const avgTalkTimeSeconds =
          row.answeredCalls > 0
            ? Math.round(row.answeredDurationSum / row.answeredCalls)
            : 0;
        return {
          _id: row._id,
          date: row._id,
          totalCalls: row.totalCalls,
          answeredCalls: row.answeredCalls,
          missedCalls: row.missedCalls,
          callsWithin15Mins: row.callsWithin15Mins,
          avgTalkTimeSeconds,
          avgTalkTime: formatTalkDuration(avgTalkTimeSeconds),
        };
      });

      const callStatsMap = new Map(
        perAgentCallRows
          .filter((r: any) => r._id)
          .map((r: any) => [r._id.toString(), r]),
      );
      const internalGrievanceMap = new Map(
        perAgentGrievanceRows
          .filter((r: any) => r._id)
          .map((r: any) => [r._id.toString(), r]),
      );
      const externalGrievanceMap = new Map(
        perAgentExternalRows
          .filter((r: any) => r._id)
          .map((r: any) => [r._id.toString(), r.count]),
      );

      // Include any agent present in Calls even if their role changed later
      const knownAgentIds = new Set(
        presence.agentsList.map((a: any) => a._id.toString()),
      );
      const extraCallAgentIds = Array.from(callStatsMap.keys()).filter(
        (id) => !knownAgentIds.has(id),
      );
      const extraAgents =
        extraCallAgentIds.length > 0 && !cceId
          ? await User.find({ _id: { $in: extraCallAgentIds } })
              .select("name userCode email phone isBreak status cceConfig")
              .lean()
          : [];

      const allAgents = [...presence.agentsList, ...extraAgents];

      const agents = allAgents
        .map((agent: any) => {
          const id = agent._id.toString();
          const cStat: any = callStatsMap.get(id) || {};
          const gStat: any = internalGrievanceMap.get(id) || {};
          const extCount = externalGrievanceMap.get(id) || 0;

          const answeredCalls = cStat.answeredCalls || 0;
          const avgTalkTimeSeconds =
            answeredCalls > 0
              ? Math.round((cStat.answeredDurationSum || 0) / answeredCalls)
              : 0;
          const callsWithin15Mins = cStat.callsWithin15Mins || 0;

          const ratingSum = (cStat.ratingSum || 0) + (gStat.ratingSum || 0);
          const ratingCount = (cStat.ratingCount || 0) + (gStat.ratingCount || 0);

          const isOnline = presence.onlineUserIds.has(id);
          let presenceStatus: "Online" | "On Break" | "Offline" = "Offline";
          if (agent.isBreak) presenceStatus = "On Break";
          else if (isOnline) presenceStatus = "Online";

          return {
            _id: agent._id,
            name: agent.name,
            userCode: agent.userCode,
            email: agent.email,
            phone: agent.phone,
            extension: agent.cceConfig?.extension || null,
            status: presenceStatus,
            isOnline,
            isBreak: Boolean(agent.isBreak),
            totalCalls: cStat.totalCalls || 0,
            receivedCalls: cStat.receivedCalls || 0,
            outboundCalls: cStat.outboundCalls || 0,
            answeredCalls,
            missedCalls: cStat.missedCalls || 0,
            droppedCalls: cStat.droppedCalls || 0,
            transferredCalls: cStat.transferredCalls || 0,
            callsWithin15Mins,
            callsWithin15MinsRate:
              answeredCalls > 0
                ? Number(((callsWithin15Mins / answeredCalls) * 100).toFixed(1))
                : 0,
            avgTalkTime: formatTalkDuration(avgTalkTimeSeconds),
            avgTalkTimeSeconds,
            totalTalkTimeSeconds: cStat.answeredDurationSum || 0,
            complaintsRaised: (gStat.count || 0) + extCount,
            csat:
              ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(1)) : 0,
          };
        })
        .sort(
          (a, b) =>
            b.answeredCalls - a.answeredCalls || b.totalCalls - a.totalCalls,
        );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          callType,
          cceId: cceId || null,
          dateRange: {
            fromDate: moment(currentStart).format("YYYY-MM-DD"),
            toDate: moment(currentEnd).format("YYYY-MM-DD"),
          },
          summary: {
            activeAgents: currentPeriod.activeAgents,
            totalAgents: currentPeriod.totalAgents,
            avgTalkTime: currentPeriod.avgTalkTime,
            avgTalkTimeSeconds: currentPeriod.avgTalkTimeSeconds,
            callsWithin15Mins: currentPeriod.callsWithin15Mins,
          },
          metrics: {
            currentPeriod,
            previousPeriod,
          },
          charts: {
            performanceTrend,
          },
          agents,
        },
        message: "CCE performance analytics fetched successfully",
      });
    },
  );

  /**
   * Get Grievance Management analytics for the Operational Dashboard.
   * Combines internal and external grievances for totalTickets, pending (not CLOSED/RESOLVED),
   * resolved (RESOLVED/CLOSED), and escalated counts, plus a 3-line trend
   * (raised, resolved, pending) scoped to 30 days for `today`, 5 weeks for `weekly`,
   * 12 months (`Jan`..`Dec`) for `monthly`, or adaptive buckets for `custom`.
   */
  static getGrievanceManagement = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        grievanceManagementQuerySchema,
        req.query,
      );

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        formatStr,
        filterName,
      } = resolveOperationalDateRange(validatedQuery);

      const resolvedStatuses = ["RESOLVED", "CLOSED"];

      const loggedEscalatedIds = await GrievanceAnalyticLog.distinct("grievance", {
        action: "ESCALATED",
      });

      const buildTrendPipeline = (
        startDate: Date,
        endDate: Date,
        bucketFormat: string,
      ): mongoose.PipelineStage[] => [
        { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
        {
          $group: {
            _id: {
              $dateToString: {
                format: bucketFormat,
                date: "$createdAt",
                timezone: IST_TIMEZONE,
              },
            },
            raised: { $sum: 1 },
            resolved: {
              $sum: {
                $cond: [{ $in: ["$status", resolvedStatuses] }, 1, 0],
              },
            },
            pending: {
              $sum: {
                $cond: [{ $in: ["$status", resolvedStatuses] }, 0, 1],
              },
            },
          },
        },
        { $sort: { _id: 1 } },
      ];

      const getPeriodSummary = async (startDate: Date, endDate: Date) => {
        const escalatedOrConditions: Record<string, unknown>[] = [
          { $eq: ["$status", "ESCALATED"] },
          { $gt: [{ $ifNull: ["$escalationLevel", 0] }, 0] },
        ];
        if (loggedEscalatedIds.length > 0) {
          escalatedOrConditions.push({ $in: ["$_id", loggedEscalatedIds] });
        }

        const [internalRows, externalRows] = await Promise.all([
          Grievance.aggregate([
            { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
            {
              $group: {
                _id: null,
                totalTickets: { $sum: 1 },
                resolved: {
                  $sum: {
                    $cond: [{ $in: ["$status", resolvedStatuses] }, 1, 0],
                  },
                },
                pending: {
                  $sum: {
                    $cond: [{ $in: ["$status", resolvedStatuses] }, 0, 1],
                  },
                },
                escalated: {
                  $sum: {
                    $cond: [{ $or: escalatedOrConditions }, 1, 0],
                  },
                },
              },
            },
          ]),
          ExternalGrievance.aggregate([
            { $match: { createdAt: { $gte: startDate, $lte: endDate } } },
            {
              $group: {
                _id: null,
                totalTickets: { $sum: 1 },
                resolved: {
                  $sum: {
                    $cond: [{ $in: ["$status", resolvedStatuses] }, 1, 0],
                  },
                },
                pending: {
                  $sum: {
                    $cond: [{ $in: ["$status", resolvedStatuses] }, 0, 1],
                  },
                },
                escalated: {
                  $sum: {
                    $cond: [{ $eq: ["$status", "ESCALATED"] }, 1, 0],
                  },
                },
              },
            },
          ]),
        ]);

        const internal = internalRows[0] || {
          totalTickets: 0,
          resolved: 0,
          pending: 0,
          escalated: 0,
        };
        const external = externalRows[0] || {
          totalTickets: 0,
          resolved: 0,
          pending: 0,
          escalated: 0,
        };

        return {
          totalTickets: internal.totalTickets + external.totalTickets,
          pending: internal.pending + external.pending,
          resolved: internal.resolved + external.resolved,
          escalated: internal.escalated + external.escalated,
        };
      };

      // Resolve line-graph window & granularity based on active filter
      const nowIst = moment().utcOffset(IST_TIMEZONE);
      let trendStart = currentStart;
      let trendEnd = currentEnd;
      let trendFormat = formatStr;

      if (filterName === "today") {
        trendStart = moment(nowIst).subtract(29, "days").startOf("day").toDate();
        trendEnd = moment(nowIst).endOf("day").toDate();
        trendFormat = "%Y-%m-%d";
      } else if (filterName === "weekly") {
        trendStart = moment(nowIst)
          .subtract(5 * 7 - 1, "days")
          .startOf("day")
          .toDate();
        trendEnd = moment(nowIst).endOf("day").toDate();
        trendFormat = "%Y-%m-%d";
      } else if (filterName === "monthly") {
        trendStart = moment(nowIst)
          .subtract(11, "months")
          .startOf("month")
          .toDate();
        trendEnd = moment(nowIst).endOf("day").toDate();
        trendFormat = "%Y-%m";
      }

      const trendPipeline = buildTrendPipeline(trendStart, trendEnd, trendFormat);

      const [
        currentPeriod,
        previousPeriod,
        internalTrendRows,
        externalTrendRows,
      ] = await Promise.all([
        getPeriodSummary(currentStart, currentEnd),
        hasPreviousPeriod && lastStart && lastEnd
          ? getPeriodSummary(lastStart, lastEnd)
          : Promise.resolve({
              totalTickets: 0,
              pending: 0,
              resolved: 0,
              escalated: 0,
            }),
        Grievance.aggregate(trendPipeline),
        ExternalGrievance.aggregate(trendPipeline),
      ]);

      const trendMap = new Map<
        string,
        { raised: number; resolved: number; pending: number }
      >();
      for (const row of [...internalTrendRows, ...externalTrendRows]) {
        const prev = trendMap.get(row._id) || {
          raised: 0,
          resolved: 0,
          pending: 0,
        };
        trendMap.set(row._id, {
          raised: prev.raised + (row.raised || 0),
          resolved: prev.resolved + (row.resolved || 0),
          pending: prev.pending + (row.pending || 0),
        });
      }

      const trend: Array<Record<string, unknown>> = [];
      if (filterName === "weekly") {
        for (let w = 0; w < 5; w++) {
          const wStart = moment(trendStart)
            .utcOffset(IST_TIMEZONE)
            .add(w * 7, "days")
            .startOf("day");
          const wEnd = moment(wStart).add(6, "days").endOf("day");
          let raised = 0;
          let resolved = 0;
          let pending = 0;

          const dayCur = moment(wStart);
          while (dayCur.isSameOrBefore(wEnd, "day")) {
            const hit = trendMap.get(dayCur.format("YYYY-MM-DD"));
            if (hit) {
              raised += hit.raised;
              resolved += hit.resolved;
              pending += hit.pending;
            }
            dayCur.add(1, "day");
          }

          const weekLabel = `Week ${w + 1}`;
          trend.push({
            _id: weekLabel,
            label: weekLabel,
            fromDate: wStart.format("YYYY-MM-DD"),
            toDate: wEnd.format("YYYY-MM-DD"),
            raised,
            resolved,
            pending,
          });
        }
      } else if (trendFormat === "%Y-%m-%d %H:00") {
        const cur = moment(trendStart).utcOffset(IST_TIMEZONE).startOf("hour");
        const end = moment(trendEnd).utcOffset(IST_TIMEZONE).startOf("hour");
        while (cur.isSameOrBefore(end)) {
          const key = cur.format("YYYY-MM-DD HH:00");
          const hit = trendMap.get(key);
          trend.push({
            _id: key,
            date: key,
            hour: cur.hour(),
            time: cur.format("HH:00"),
            label: cur.format("HH:00"),
            raised: hit?.raised || 0,
            resolved: hit?.resolved || 0,
            pending: hit?.pending || 0,
          });
          cur.add(1, "hour");
        }
      } else if (trendFormat === "%Y-%m") {
        const cur = moment(trendStart).utcOffset(IST_TIMEZONE).startOf("month");
        const end = moment(trendEnd).utcOffset(IST_TIMEZONE).startOf("month");
        const totalMonths = end.diff(cur, "months") + 1;
        while (cur.isSameOrBefore(end, "month")) {
          const key = cur.format("YYYY-MM");
          const hit = trendMap.get(key);
          trend.push({
            _id: key,
            date: key,
            label: totalMonths > 12 ? cur.format("MMM YYYY") : cur.format("MMM"),
            raised: hit?.raised || 0,
            resolved: hit?.resolved || 0,
            pending: hit?.pending || 0,
          });
          cur.add(1, "month");
        }
      } else {
        const cur = moment(trendStart).utcOffset(IST_TIMEZONE).startOf("day");
        const end = moment(trendEnd).utcOffset(IST_TIMEZONE).startOf("day");
        while (cur.isSameOrBefore(end, "day")) {
          const key = cur.format("YYYY-MM-DD");
          const hit = trendMap.get(key);
          trend.push({
            _id: key,
            date: key,
            label: cur.format("DD MMM"),
            raised: hit?.raised || 0,
            resolved: hit?.resolved || 0,
            pending: hit?.pending || 0,
          });
          cur.add(1, "day");
        }
      }

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: moment(currentStart)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
            toDate: moment(currentEnd)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
          },
          metrics: {
            currentPeriod,
            previousPeriod,
          },
          charts: {
            trend,
          },
        },
        message: "Grievance management analytics fetched successfully",
      });
    },
  );

  /**
   * Get Citizen Interaction analytics for the Operational Dashboard.
   * Combines internal and external grievances grouped by normalized 10-digit mobile
   * for totalInteractions, uniqueCitizens, repeat citizens, and average feedback satisfaction
   * (out of 5), plus internal grievances grouped by service (bar graph) and complaint source
   * (volume + satisfaction).
   */
  static getCitizenInteraction = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        citizenInteractionQuerySchema,
        req.query,
      );

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        filterName,
      } = resolveOperationalDateRange(validatedQuery);

      const buildNormalizedMobileExpr = (fieldPath: string) => ({
        $let: {
          vars: {
            digits: {
              $reduce: {
                input: {
                  $regexFindAll: {
                    input: { $toString: { $ifNull: [fieldPath, ""] } },
                    regex: "[0-9]+",
                  },
                },
                initialValue: "",
                in: { $concat: ["$$value", "$$this.match"] },
              },
            },
          },
          in: {
            $cond: [
              { $gte: [{ $strLenCP: "$$digits" }, 10] },
              {
                $substrCP: [
                  "$$digits",
                  { $subtract: [{ $strLenCP: "$$digits" }, 10] },
                  10,
                ],
              },
              "$$digits",
            ],
          },
        },
      });

      const getPeriodMetrics = async (startDate: Date, endDate: Date) => {
        const matchStage = { createdAt: { $gte: startDate, $lte: endDate } };

        const [internalRows, externalRows] = await Promise.all([
          Grievance.aggregate([
            { $match: matchStage },
            {
              $group: {
                _id: buildNormalizedMobileExpr("$citizenInfo.mobile"),
                count: { $sum: 1 },
                ratingSum: {
                  $sum: {
                    $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, "$rating", 0],
                  },
                },
                ratingCount: {
                  $sum: {
                    $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, 1, 0],
                  },
                },
              },
            },
          ]),
          ExternalGrievance.aggregate([
            { $match: matchStage },
            {
              $group: {
                _id: buildNormalizedMobileExpr("$mobile"),
                count: { $sum: 1 },
              },
            },
          ]),
        ]);

        const mobileCounts = new Map<string, number>();
        let totalInteractions = 0;
        let ratingSum = 0;
        let ratingCount = 0;

        for (const row of internalRows) {
          const count = row.count || 0;
          totalInteractions += count;
          ratingSum += row.ratingSum || 0;
          ratingCount += row.ratingCount || 0;
          if (row._id) {
            mobileCounts.set(row._id, (mobileCounts.get(row._id) || 0) + count);
          }
        }

        for (const row of externalRows) {
          const count = row.count || 0;
          totalInteractions += count;
          if (row._id) {
            mobileCounts.set(row._id, (mobileCounts.get(row._id) || 0) + count);
          }
        }

        let repeat = 0;
        for (const count of mobileCounts.values()) {
          if (count > 1) {
            repeat += 1;
          }
        }

        return {
          totalInteractions,
          uniqueCitizens: mobileCounts.size,
          repeat,
          satisfaction:
            ratingCount > 0 ? Number((ratingSum / ratingCount).toFixed(1)) : 0,
          feedbackCount: ratingCount,
        };
      };

      const currentMatch = { createdAt: { $gte: currentStart, $lte: currentEnd } };

      const [
        currentPeriod,
        previousPeriod,
        byService,
        rawBySource,
        activeSources,
      ] = await Promise.all([
        getPeriodMetrics(currentStart, currentEnd),
        hasPreviousPeriod && lastStart && lastEnd
          ? getPeriodMetrics(lastStart, lastEnd)
          : Promise.resolve({
              totalInteractions: 0,
              uniqueCitizens: 0,
              repeat: 0,
              satisfaction: 0,
              feedbackCount: 0,
            }),
        Grievance.aggregate([
          { $match: currentMatch },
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
              _id: 1,
              name: { $ifNull: ["$serviceDetails.title", "Unknown"] },
              titleHindi: "$serviceDetails.titleHindi",
              count: 1,
            },
          },
          { $sort: { count: -1, name: 1 } },
        ]),
        Grievance.aggregate([
          { $match: currentMatch },
          {
            $group: {
              _id: { $ifNull: ["$channel", "Unknown"] },
              volume: { $sum: 1 },
              ratingSum: {
                $sum: {
                  $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, "$rating", 0],
                },
              },
              ratingCount: {
                $sum: {
                  $cond: [{ $gt: [{ $ifNull: ["$rating", 0] }, 0] }, 1, 0],
                },
              },
            },
          },
          {
            $lookup: {
              from: "complaintsources",
              localField: "_id",
              foreignField: "_id",
              as: "sourceDetails",
            },
          },
          {
            $unwind: {
              path: "$sourceDetails",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $project: {
              _id: 1,
              name: { $ifNull: ["$sourceDetails.title", "Unknown"] },
              volume: 1,
              ratingSum: 1,
              ratingCount: 1,
            },
          },
        ]),
        ComplaintSource.find({ active: true }).select("_id title").lean(),
      ]);

      const sourceMap = new Map<
        string,
        {
          _id: unknown;
          name: string;
          volume: number;
          satisfaction: number;
          feedbackCount: number;
        }
      >();

      for (const src of activeSources) {
        sourceMap.set(src._id.toString(), {
          _id: src._id,
          name: src.title,
          volume: 0,
          satisfaction: 0,
          feedbackCount: 0,
        });
      }

      for (const row of rawBySource) {
        const key = String(row._id);
        const feedbackCount = row.ratingCount || 0;
        const satisfaction =
          feedbackCount > 0
            ? Number(((row.ratingSum || 0) / feedbackCount).toFixed(1))
            : 0;
        sourceMap.set(key, {
          _id: row._id,
          name: String(row.name || "Unknown"),
          volume: row.volume || 0,
          satisfaction,
          feedbackCount,
        });
      }

      const bySource = Array.from(sourceMap.values()).sort(
        (a, b) => b.volume - a.volume || a.name.localeCompare(b.name),
      );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: moment(currentStart)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
            toDate: moment(currentEnd)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
          },
          metrics: {
            currentPeriod,
            previousPeriod,
          },
          charts: {
            byService,
            bySource,
          },
        },
        message: "Citizen interaction analytics fetched successfully",
      });
    },
  );

  /**
   * Get SLA Performance analytics for the Operational Dashboard.
   * Returns overall complaint counts within SLA, beyond SLA, and SLA compliance rate
   * for current and previous periods, plus a per-service breakdown (with department name)
   * for services that have complaints in the filtered window.
   * Supports date filters (today, weekly, monthly, custom) and department filter.
   */
  static getSlaPerformance = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        slaPerformanceQuerySchema,
        req.query,
      );

      const {
        currentStart,
        currentEnd,
        lastStart,
        lastEnd,
        hasPreviousPeriod,
        filterName,
      } = resolveOperationalDateRange(validatedQuery);

      const departmentTokens =
        validatedQuery.department &&
        validatedQuery.department.toLowerCase() !== "all"
          ? validatedQuery.department
              .split(",")
              .map((id) => id.trim())
              .filter(Boolean)
          : [];
      const departmentObjectIds = departmentTokens.map(
        (id) => new mongoose.Types.ObjectId(id),
      );

      const now = new Date();
      const resolvedStatuses = ["RESOLVED", "CLOSED"];
      const loggedEscalatedIds = await GrievanceAnalyticLog.distinct(
        "grievance",
        { action: "ESCALATED" },
      );

      const effectiveDeadlineExpr = {
        $ifNull: ["$slaDeadline", { $ifNull: ["$slaEndDate", null] }],
      };
      const escalatedConditions: Record<string, unknown>[] = [
        { $eq: ["$status", "ESCALATED"] },
        { $gt: [{ $ifNull: ["$escalationLevel", 0] }, 0] },
      ];
      if (loggedEscalatedIds.length > 0) {
        escalatedConditions.push({ $in: ["$_id", loggedEscalatedIds] });
      }
      const notEscalatedExpr = { $not: [{ $or: escalatedConditions }] };

      const isWithinSlaExpr = {
        $cond: [
          { $gt: [effectiveDeadlineExpr, null] },
          {
            $cond: [
              { $in: ["$status", resolvedStatuses] },
              {
                $and: [
                  notEscalatedExpr,
                  {
                    $lte: [
                      { $ifNull: ["$resolvedAt", "$updatedAt"] },
                      effectiveDeadlineExpr,
                    ],
                  },
                ],
              },
              {
                $and: [
                  notEscalatedExpr,
                  { $gte: [effectiveDeadlineExpr, now] },
                ],
              },
            ],
          },
          notEscalatedExpr,
        ],
      };

      const buildMatch = (startDate: Date, endDate: Date) => {
        const match: Record<string, unknown> = {
          createdAt: { $gte: startDate, $lte: endDate },
        };
        if (departmentObjectIds.length > 0) {
          match["classification.department"] = { $in: departmentObjectIds };
        }
        return match;
      };

      const getPeriodSlaMetrics = async (startDate: Date, endDate: Date) => {
        const rows = await Grievance.aggregate([
          { $match: buildMatch(startDate, endDate) },
          {
            $group: {
              _id: null,
              total: { $sum: 1 },
              withinSla: { $sum: { $cond: [isWithinSlaExpr, 1, 0] } },
              beyondSla: { $sum: { $cond: [isWithinSlaExpr, 0, 1] } },
            },
          },
        ]);

        const row = rows[0] || { total: 0, withinSla: 0, beyondSla: 0 };
        const total = row.total || 0;
        const withinSla = row.withinSla || 0;
        const beyondSla = row.beyondSla || 0;
        const complianceRate =
          total > 0 ? Number(((withinSla / total) * 100).toFixed(1)) : 0;

        return {
          total,
          withinSla,
          beyondSla,
          complianceRate,
        };
      };

      const [currentPeriod, previousPeriod, rawByService] = await Promise.all([
        getPeriodSlaMetrics(currentStart, currentEnd),
        hasPreviousPeriod && lastStart && lastEnd
          ? getPeriodSlaMetrics(lastStart, lastEnd)
          : Promise.resolve({
              total: 0,
              withinSla: 0,
              beyondSla: 0,
              complianceRate: 0,
            }),
        Grievance.aggregate([
          { $match: buildMatch(currentStart, currentEnd) },
          {
            $group: {
              _id: "$classification.service",
              departmentId: { $first: "$classification.department" },
              total: { $sum: 1 },
              withinSla: { $sum: { $cond: [isWithinSlaExpr, 1, 0] } },
              beyondSla: { $sum: { $cond: [isWithinSlaExpr, 0, 1] } },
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
            $lookup: {
              from: "departments",
              let: {
                deptId: {
                  $ifNull: ["$serviceDetails.department", "$departmentId"],
                },
              },
              pipeline: [
                { $match: { $expr: { $eq: ["$_id", "$$deptId"] } } },
                { $project: { _id: 1, title: 1, titleHindi: 1 } },
              ],
              as: "departmentDetails",
            },
          },
          {
            $unwind: {
              path: "$departmentDetails",
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $project: {
              _id: 1,
              name: { $ifNull: ["$serviceDetails.title", "Unknown"] },
              titleHindi: "$serviceDetails.titleHindi",
              departmentId: "$departmentDetails._id",
              departmentName: {
                $ifNull: ["$departmentDetails.title", "Unknown"],
              },
              departmentNameHindi: "$departmentDetails.titleHindi",
              withinSla: 1,
              beyondSla: 1,
              total: 1,
            },
          },
          { $sort: { total: -1, name: 1 } },
        ]),
      ]);

      const byService = rawByService.map((row: any) => {
        const total = row.total || 0;
        const withinSla = row.withinSla || 0;
        const beyondSla = row.beyondSla || 0;
        const complianceRate =
          total > 0 ? Number(((withinSla / total) * 100).toFixed(1)) : 0;

        return {
          _id: row._id,
          serviceId: row._id,
          name: row.name || "Unknown",
          serviceName: row.name || "Unknown",
          titleHindi: row.titleHindi || "",
          nameHindi: row.titleHindi || "",
          departmentId: row.departmentId || null,
          departmentName: row.departmentName || "Unknown",
          departmentNameHindi: row.departmentNameHindi || "",
          withinSla,
          beyondSla,
          total,
          complianceRate,
        };
      });

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: moment(currentStart)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
            toDate: moment(currentEnd)
              .utcOffset(IST_TIMEZONE)
              .format("YYYY-MM-DD"),
          },
          department: departmentTokens.length > 0 ? departmentTokens : "all",
          metrics: {
            currentPeriod,
            previousPeriod,
          },
          charts: {
            byService,
          },
        },
        message: "SLA performance analytics fetched successfully",
      });
    },
  );

  /**
   * Get Performance Dashboard analytics (SLA compliance, breach rate, avg resolution time,
   * service-wise & district-wise performance, time-delayed services, escalation levels & by-service,
   * aging analysis, and officer ranking report).
   */
  static getPerformanceDashboard = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        performanceDashboardQuerySchema,
        req.query,
      );

      const data =
        await PerformanceDashboardService.getPerformanceDashboard(
          validatedQuery,
        );

      return new ApiResponse({
        res,
        status: 200,
        data,
        message: "Performance dashboard analytics fetched successfully",
      });
    },
  );

  /**
   * Get service-wise grievance count for the Operational Dashboard
   * with date filter (today, weekly, monthly, custom) and single-select district filter.
   */
  static getServiceWiseCount = asyncHandler(
    async (req: Request, res: Response) => {
      const validatedQuery = parseValidatedQuery(
        serviceWiseCountQuerySchema,
        req.query,
      );

      const { currentStart, currentEnd, filterName } =
        resolveOperationalDateRange(validatedQuery);

      const match: Record<string, unknown> = {
        createdAt: { $gte: currentStart, $lte: currentEnd },
      };

      if (
        validatedQuery.district &&
        validatedQuery.district.toLowerCase() !== "all"
      ) {
        match["location.district"] = new mongoose.Types.ObjectId(
          validatedQuery.district,
        );
      }

      const services = await Grievance.aggregate([
        { $match: match },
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
            _id: 1,
            serviceId: "$_id",
            name: { $ifNull: ["$serviceDetails.title", "Unknown"] },
            titleHindi: "$serviceDetails.titleHindi",
            count: 1,
          },
        },
        { $sort: { count: -1, name: 1 } },
      ]);

      const totalCount = services.reduce(
        (acc: number, item: any) => acc + (item.count || 0),
        0,
      );

      return new ApiResponse({
        res,
        status: 200,
        data: {
          filter: filterName,
          dateRange: {
            fromDate: currentStart,
            toDate: currentEnd,
          },
          district: validatedQuery.district || "all",
          totalCount,
          services,
        },
        message: "Service-wise grievance count fetched successfully",
      });
    },
  );
}
