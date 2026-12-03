import mongoose from "mongoose";
import moment from "moment";
import "../address/address.model.js";
import "../departments/department.model.js";
import { Grievance } from "../grievance/grievance.model.js";
import { GrievanceAnalyticLog } from "../grievance/grievanceAnalyticLog.model.js";
import "../roles/role.model.js";
import "../services/service.model.js";
import { User } from "../users/user.model.js";
import { WorkflowLevel } from "../workflowLevel/workflowLevel.model.js";
import { OfficerRankingService } from "./officerRanking.service.js";
import {
  PerformanceDashboardQuery,
  resolvePerformanceDateRange,
} from "./operationalDashboard.dto.js";

const IST_OFFSET = "+05:30";
const RESOLVED_STATUSES = ["RESOLVED", "CLOSED"];
const REJECTED_STATUSES = ["REJECTED", "CANCELLED"];
const PENDING_STATUSES = [
  "OPEN",
  "IN_PROGRESS",
  "PENDING",
  "REOPENED",
  "ESCALATED",
] as const;

const AGING_BUCKETS = [
  { key: "0-1d", label: "0-1 day", minDays: 0, maxDays: 1 },
  { key: "1-3d", label: "1-3 days", minDays: 1, maxDays: 3 },
  { key: "3-7d", label: "3-7 days", minDays: 3, maxDays: 7 },
  { key: "7-15d", label: "7-15 days", minDays: 7, maxDays: 15 },
  { key: "15-30d", label: "15-30 days", minDays: 15, maxDays: 30 },
  { key: "30+d", label: "30+ days", minDays: 30, maxDays: Infinity },
] as const;

function round1(value: number): number {
  return Number((value || 0).toFixed(1));
}

function formatDuration(ms: number): string {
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
}

function formatRoleLevelLabel(
  level?: string,
  designationEnglish?: string,
): string {
  const raw = (level || "").trim();
  switch (raw.toLowerCase()) {
    case "l1":
      return "L1";
    case "l2":
      return "L2";
    case "zone":
      return "Zone Admin";
    case "ulb":
      return "ULB Admin";
    case "division":
      return "Division";
    case "suda":
      return "SUDA";
    default:
      return raw || (designationEnglish || "").trim() || "Officer";
  }
}

export class PerformanceDashboardService {
  /**
   * Builds SLA, service, district, escalation, aging, and officer ranking analytics
   * for the Operational Performance Dashboard.
   */
  static async getPerformanceDashboard(query: PerformanceDashboardQuery) {
    const { currentStart, currentEnd, lastStart, lastEnd, filterName } =
      resolvePerformanceDateRange(query);
    const now = new Date();

    const buildBaseMatch = (startDate: Date, endDate: Date) => {
      const match: Record<string, unknown> = {
        createdAt: { $gte: startDate, $lte: endDate },
      };
      if (query.district && query.district.toLowerCase() !== "all") {
        match["location.district"] = new mongoose.Types.ObjectId(
          query.district,
        );
      }
      if (query.department && query.department.toLowerCase() !== "all") {
        match["classification.department"] = new mongoose.Types.ObjectId(
          query.department,
        );
      }
      return match;
    };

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
    const isEscalatedExpr = { $or: escalatedConditions };
    const notEscalatedExpr = { $not: [isEscalatedExpr] };

    const isWithinSlaExpr = {
      $cond: [
        { $gt: [effectiveDeadlineExpr, null] },
        {
          $cond: [
            { $in: ["$status", RESOLVED_STATUSES] },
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

    const resolutionMsExpr = {
      $cond: [
        { $in: ["$status", RESOLVED_STATUSES] },
        {
          $max: [
            0,
            {
              $subtract: [
                { $ifNull: ["$resolvedAt", "$updatedAt"] },
                {
                  $ifNull: [
                    "$slaStartDate",
                    { $ifNull: ["$assignedAt", "$createdAt"] },
                  ],
                },
              ],
            },
          ],
        },
        null,
      ],
    };

    const getPeriodSummary = async (startDate: Date, endDate: Date) => {
      const rows = await Grievance.aggregate([
        { $match: buildBaseMatch(startDate, endDate) },
        {
          $group: {
            _id: null,
            totalComplaints: { $sum: 1 },
            withinSlaCount: { $sum: { $cond: [isWithinSlaExpr, 1, 0] } },
            breachedCount: { $sum: { $cond: [isWithinSlaExpr, 0, 1] } },
            avgResolutionTimeMs: { $avg: resolutionMsExpr },
          },
        },
      ]);

      const row = rows[0] || {
        totalComplaints: 0,
        withinSlaCount: 0,
        breachedCount: 0,
        avgResolutionTimeMs: 0,
      };
      const totalComplaints = row.totalComplaints || 0;
      const withinSlaCount = row.withinSlaCount || 0;
      const breachedCount = row.breachedCount || 0;
      const avgSlaCompliance =
        totalComplaints > 0
          ? round1((withinSlaCount / totalComplaints) * 100)
          : 0;
      const avgBreachRate =
        totalComplaints > 0
          ? round1((breachedCount / totalComplaints) * 100)
          : 0;
      const avgResolutionTimeMs = Math.round(row.avgResolutionTimeMs || 0);

      return {
        totalComplaints,
        withinSlaCount,
        breachedCount,
        avgSlaCompliance,
        avgBreachRate,
        avgResolutionTime: formatDuration(avgResolutionTimeMs),
        avgResolutionTimeHours: round1(avgResolutionTimeMs / 3600_000),
        avgResolutionTimeMs,
      };
    };

    const currentMatch = buildBaseMatch(currentStart, currentEnd);

    const [
      currentPeriod,
      previousPeriod,
      rawServiceStats,
      districtWisePerformance,
      agingRaw,
      escalationLevels,
      officerRankingResult,
    ] = await Promise.all([
      getPeriodSummary(currentStart, currentEnd),
      getPeriodSummary(lastStart, lastEnd),
      Grievance.aggregate([
        { $match: currentMatch },
        {
          $group: {
            _id: "$classification.service",
            departmentId: { $first: "$classification.department" },
            total: { $sum: 1 },
            withinSla: { $sum: { $cond: [isWithinSlaExpr, 1, 0] } },
            beyondSla: { $sum: { $cond: [isWithinSlaExpr, 0, 1] } },
            escalatedCount: { $sum: { $cond: [isEscalatedExpr, 1, 0] } },
            avgResolutionTimeMs: { $avg: resolutionMsExpr },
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
            escalatedCount: 1,
            total: 1,
            avgResolutionTimeMs: 1,
          },
        },
      ]),
      Grievance.aggregate([
        {
          $match: {
            ...currentMatch,
            "location.district": { $exists: true, $ne: null },
          },
        },
        {
          $group: {
            _id: "$location.district",
            total: { $sum: 1 },
            resolved: {
              $sum: { $cond: [{ $in: ["$status", RESOLVED_STATUSES] }, 1, 0] },
            },
            pending: {
              $sum: { $cond: [{ $in: ["$status", PENDING_STATUSES] }, 1, 0] },
            },
            rejected: {
              $sum: { $cond: [{ $in: ["$status", REJECTED_STATUSES] }, 1, 0] },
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
            districtId: "$_id",
            name: { $ifNull: ["$districtDetails.name_en", "Unknown"] },
            name_local: "$districtDetails.name_local",
            nameHindi: "$districtDetails.name_local",
            total: 1,
            resolved: 1,
            pending: 1,
            rejected: 1,
          },
        },
        { $sort: { total: -1, name: 1 } },
      ]),
      Grievance.find({
        ...currentMatch,
        status: { $in: PENDING_STATUSES },
      })
        .select("createdAt")
        .lean(),
      this.computeEscalationLevels(currentMatch, currentStart, currentEnd),
      OfficerRankingService.getOfficerRankings({
        filter: filterName,
        fromDate: query.fromDate,
        toDate: query.toDate,
        district: query.district,
        department: query.department,
        limit: query.rankingLimit,
        page: 1,
        minAssigned: query.minAssigned,
        minResolved: query.minResolved,
        includeInsufficientData: true,
      }),
    ]);

    const normalizedServices = rawServiceStats.map((row: any) => {
      const total = row.total || 0;
      const withinSla = row.withinSla || 0;
      const beyondSla = row.beyondSla || 0;
      const escalatedCount = row.escalatedCount || 0;
      const avgResolutionTimeMs = Math.round(row.avgResolutionTimeMs || 0);
      const slaComplianceRate =
        total > 0 ? round1((withinSla / total) * 100) : 0;
      const breachRate = total > 0 ? round1((beyondSla / total) * 100) : 0;
      const escalationRate =
        total > 0 ? round1((escalatedCount / total) * 100) : 0;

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
        slaComplianceRate,
        breachRate,
        escalatedCount,
        escalationRate,
        avgResolutionTime: formatDuration(avgResolutionTimeMs),
        avgResolutionTimeHours: round1(avgResolutionTimeMs / 3600_000),
      };
    });

    const serviceWisePerformance = [...normalizedServices].sort(
      (a, b) => b.total - a.total || a.name.localeCompare(b.name),
    );

    const timeDelayedServices = [...normalizedServices]
      .sort(
        (a, b) =>
          b.breachRate - a.breachRate ||
          b.beyondSla - a.beyondSla ||
          a.name.localeCompare(b.name),
      )
      .map((s) => ({
        _id: s._id,
        serviceId: s.serviceId,
        name: s.name,
        serviceName: s.serviceName,
        titleHindi: s.titleHindi,
        nameHindi: s.nameHindi,
        departmentId: s.departmentId,
        departmentName: s.departmentName,
        departmentNameHindi: s.departmentNameHindi,
        total: s.total,
        withinSla: s.withinSla,
        beyondSla: s.beyondSla,
        breachRate: s.breachRate,
        slaComplianceRate: s.slaComplianceRate,
        avgResolutionTime: s.avgResolutionTime,
        avgResolutionTimeHours: s.avgResolutionTimeHours,
      }));

    const escalationByServiceCategory = [...normalizedServices]
      .filter((s) => s.escalatedCount > 0)
      .sort(
        (a, b) =>
          b.escalatedCount - a.escalatedCount ||
          b.total - a.total ||
          a.name.localeCompare(b.name),
      )
      .map((s) => ({
        _id: s._id,
        serviceId: s.serviceId,
        name: s.name,
        serviceName: s.serviceName,
        titleHindi: s.titleHindi,
        nameHindi: s.nameHindi,
        departmentId: s.departmentId,
        departmentName: s.departmentName,
        departmentNameHindi: s.departmentNameHindi,
        escalatedCount: s.escalatedCount,
        total: s.total,
        escalationRate: s.escalationRate,
      }));

    const bucketCounts = AGING_BUCKETS.map((bucket) => ({
      key: bucket.key,
      label: bucket.label,
      count: 0,
    }));

    const nowMs = now.getTime();
    for (const item of agingRaw) {
      const ageDays = Math.max(
        0,
        (nowMs - new Date(item.createdAt).getTime()) / (1000 * 60 * 60 * 24),
      );
      const bucketIdx = AGING_BUCKETS.findIndex((b, index) => {
        if (index === 0) return ageDays >= b.minDays && ageDays <= b.maxDays;
        return ageDays > b.minDays && ageDays <= b.maxDays;
      });
      if (bucketIdx !== -1) {
        bucketCounts[bucketIdx].count += 1;
      }
    }

    const totalAgingPending = agingRaw.length;
    const agingAnalysis = bucketCounts.map((b) => ({
      ...b,
      percentage:
        totalAgingPending > 0 ? round1((b.count / totalAgingPending) * 100) : 0,
    }));

    return {
      filter: filterName,
      dateRange: {
        fromDate: moment(currentStart).utcOffset(IST_OFFSET).format("YYYY-MM-DD"),
        toDate: moment(currentEnd).utcOffset(IST_OFFSET).format("YYYY-MM-DD"),
      },
      metrics: {
        currentPeriod,
        previousPeriod,
      },
      charts: {
        serviceWisePerformance,
        districtWisePerformance,
        timeDelayedServices,
        escalationLevels,
        escalationByServiceCategory,
        agingAnalysis,
      },
      officerRankingReport: {
        summary: officerRankingResult.summary,
        criteria: officerRankingResult.criteria,
        pagination: officerRankingResult.pagination,
        rankings: officerRankingResult.rankings,
        insufficientDataOfficers:
          officerRankingResult.insufficientDataOfficers,
      },
    };
  }

  /**
   * Computes escalation transition groups (e.g., "L1 → L2", "L2 → Zone Admin")
   * from real escalation logs paired with officer roles, falling back to
   * department workflow levels when transition logs are absent.
   */
  private static async computeEscalationLevels(
    currentMatch: Record<string, unknown>,
    currentStart: Date,
    currentEnd: Date,
  ) {
    const scopedGrievances = await Grievance.find(currentMatch)
      .select("_id status escalationLevel classification.department")
      .lean();

    if (scopedGrievances.length === 0) {
      return [];
    }

    const scopedIds = scopedGrievances.map((g) => g._id);

    const [escalatedLogs, assignedLogs, workflows] = await Promise.all([
      GrievanceAnalyticLog.find({
        grievance: { $in: scopedIds },
        action: "ESCALATED",
        createdAt: { $gte: currentStart, $lte: currentEnd },
      })
        .sort({ createdAt: 1 })
        .lean(),
      GrievanceAnalyticLog.find({
        grievance: { $in: scopedIds },
        action: "ASSIGNED",
        createdAt: { $gte: currentStart, $lte: currentEnd },
      })
        .sort({ createdAt: 1 })
        .lean(),
      WorkflowLevel.find({ active: true })
        .populate("levels.role", "level designationEnglish")
        .lean(),
    ]);

    const userIds = new Set<string>();
    for (const log of escalatedLogs as any[]) {
      if (log.metadata?.breachedOfficer) {
        userIds.add(String(log.metadata.breachedOfficer));
      }
    }
    for (const log of assignedLogs as any[]) {
      if (log.assignedTo) userIds.add(String(log.assignedTo));
      if (log.metadata?.previousOfficer) {
        userIds.add(String(log.metadata.previousOfficer));
      }
    }

    const users =
      userIds.size > 0
        ? await User.find({
            _id: {
              $in: Array.from(userIds).map(
                (id) => new mongoose.Types.ObjectId(id),
              ),
            },
          })
            .select("_id roles")
            .populate("roles", "level designationEnglish")
            .lean()
        : [];

    const userLabelMap = new Map<string, string>();
    for (const u of users as any[]) {
      const role = Array.isArray(u.roles) ? u.roles[0] : null;
      userLabelMap.set(
        String(u._id),
        formatRoleLevelLabel(role?.level, role?.designationEnglish),
      );
    }

    const workflowMap = new Map<string, any[]>();
    for (const wf of workflows as any[]) {
      if (wf.department) {
        workflowMap.set(
          String(wf.department),
          [...(wf.levels || [])].sort((a, b) => a.order - b.order),
        );
      }
    }

    // Index escalation-triggered ASSIGNED logs by grievance + previousOfficer
    const assignedByGrievance = new Map<string, any[]>();
    for (const log of assignedLogs as any[]) {
      const gid = String(log.grievance);
      const list = assignedByGrievance.get(gid) || [];
      list.push(log);
      assignedByGrievance.set(gid, list);
    }

    const transitionCounts = new Map<
      string,
      { label: string; fromLevel: string; toLevel: string; count: number }
    >();
    const grievancesWithLogs = new Set<string>();

    const recordTransition = (fromLevel: string, toLevel: string) => {
      const label = `${fromLevel} → ${toLevel}`;
      const existing = transitionCounts.get(label);
      if (existing) {
        existing.count += 1;
      } else {
        transitionCounts.set(label, {
          label,
          fromLevel,
          toLevel,
          count: 1,
        });
      }
    };

    const grievanceDeptMap = new Map<string, string>();
    for (const g of scopedGrievances as any[]) {
      if (g.classification?.department) {
        grievanceDeptMap.set(String(g._id), String(g.classification.department));
      }
    }

    for (const log of escalatedLogs as any[]) {
      const gid = String(log.grievance);
      grievancesWithLogs.add(gid);

      const breachedOfficerId = log.metadata?.breachedOfficer
        ? String(log.metadata.breachedOfficer)
        : null;
      const candidates = assignedByGrievance.get(gid) || [];
      const matchingAssign = candidates.find((a) => {
        const prev = a.metadata?.previousOfficer
          ? String(a.metadata.previousOfficer)
          : null;
        const isEscalationAssign =
          a.metadata?.assignedBy === "SYSTEM_CRON" ||
          a.metadata?.assignedBy === "CITIZEN_REOPEN";
        return (
          (breachedOfficerId && prev === breachedOfficerId && isEscalationAssign) ||
          (breachedOfficerId && prev === breachedOfficerId) ||
          isEscalationAssign
        );
      });

      const fromLabel = breachedOfficerId
        ? userLabelMap.get(breachedOfficerId)
        : undefined;
      const toLabel = matchingAssign?.assignedTo
        ? userLabelMap.get(String(matchingAssign.assignedTo))
        : undefined;

      if (fromLabel && toLabel) {
        recordTransition(fromLabel, toLabel);
        continue;
      }

      // Workflow fallback if officer roles are unavailable
      const deptId = grievanceDeptMap.get(gid);
      const wfLevels = deptId ? workflowMap.get(deptId) : undefined;
      if (wfLevels && wfLevels.length >= 2) {
        const fromIdx = fromLabel
          ? wfLevels.findIndex(
              (l) =>
                formatRoleLevelLabel(
                  l.role?.level,
                  l.role?.designationEnglish,
                ) === fromLabel,
            )
          : 0;
        const safeFromIdx = fromIdx >= 0 && fromIdx < wfLevels.length - 1 ? fromIdx : 0;
        const fRole = wfLevels[safeFromIdx]?.role;
        const tRole = wfLevels[safeFromIdx + 1]?.role;
        recordTransition(
          fromLabel || formatRoleLevelLabel(fRole?.level, fRole?.designationEnglish),
          toLabel || formatRoleLevelLabel(tRole?.level, tRole?.designationEnglish),
        );
      } else {
        recordTransition(fromLabel || "L1", toLabel || "L2");
      }
    }

    // Include escalated grievances that don't have GrievanceAnalyticLog entries
    for (const g of scopedGrievances as any[]) {
      const gid = String(g._id);
      if (grievancesWithLogs.has(gid)) continue;
      const escLevel = g.escalationLevel || 0;
      if (escLevel <= 0 && g.status !== "ESCALATED") continue;

      const levelIdx = Math.max(1, escLevel);
      const deptId = g.classification?.department
        ? String(g.classification.department)
        : undefined;
      const wfLevels = deptId ? workflowMap.get(deptId) : undefined;

      if (wfLevels && wfLevels.length > levelIdx) {
        const fRole = wfLevels[levelIdx - 1]?.role;
        const tRole = wfLevels[levelIdx]?.role;
        recordTransition(
          formatRoleLevelLabel(fRole?.level, fRole?.designationEnglish),
          formatRoleLevelLabel(tRole?.level, tRole?.designationEnglish),
        );
      } else {
        recordTransition(`Level ${levelIdx - 1}`, `Level ${levelIdx}`);
      }
    }

    const items = Array.from(transitionCounts.values()).sort(
      (a, b) => b.count - a.count || a.label.localeCompare(b.label),
    );
    const totalEscalations = items.reduce((sum, item) => sum + item.count, 0);

    return items.map((item) => ({
      ...item,
      percentage:
        totalEscalations > 0
          ? round1((item.count / totalEscalations) * 100)
          : 0,
    }));
  }
}
