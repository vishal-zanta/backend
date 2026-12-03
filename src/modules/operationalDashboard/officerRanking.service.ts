import mongoose from "mongoose";
import moment from "moment";
import { buildPagination } from "../../utils/helpers.js";
import "../address/address.model.js";
import { FieldVisit } from "../fieldVisit/fieldVisit.model.js";
import { Grievance } from "../grievance/grievance.model.js";
import { GrievanceAnalyticLog } from "../grievance/grievanceAnalyticLog.model.js";
import "../roles/role.model.js";
import { Service } from "../services/service.model.js";
import { Timeline } from "../timeline/timeline.model.js";
import { User } from "../users/user.model.js";
import {
  COMPLEXITY_POINTS,
  OfficerRankingQuery,
  resolveRankingDateRange,
  SCORE_WEIGHTS,
} from "./operationalDashboard.dto.js";

const IST_OFFSET = "+05:30";
const RESOLVED_STATUSES = new Set(["RESOLVED", "CLOSED"]);
const DEFAULT_SLA_HOURS = 24;

type ComplexityTier = "easy" | "medium" | "difficult";

interface ServiceMeta {
  sla?: number;
  fieldVisit?: boolean;
  geoTagged?: boolean;
}

interface OfficerAccumulator {
  officerId: string;
  totalAssigned: number;
  totalResolved: number;
  totalPending: number;
  overduePending: number;
  excludedCount: number;
  slaCompliantCount: number;
  slaEvaluatedCount: number;
  breachedAwayCount: number;
  speedScoreSum: number;
  totalResolutionMs: number;
  ratingSum: number;
  ratingCount: number;
  reopenedCount: number;
  completedInspections: number;
  totalInspections: number;
  complexityPoints: number;
  resolvedComplexityPoints: number;
  pendingComplexityPoints: number;
  complexityBreakdown: {
    easy: number;
    medium: number;
    difficult: number;
  };
}

export interface OfficerScoreBreakdown {
  resolutionRate: number;
  quality: number;
  slaPerformance: number;
  workload: number;
  pendingManagement: number;
}

export interface RankedOfficerEntry {
  rank: number | null;
  rankLabel: string | null;
  officerId: string;
  userCode: string;
  officer: string;
  name: string;
  designation: string;
  designationHindi: string;
  roleLevel: string;
  district: string;
  districtHindi: string;
  districtId: string | null;
  totalAssigned: number;
  resolved: number;
  totalResolved: number;
  pending: number;
  totalPending: number;
  overduePending: number;
  excludedCount: number;
  resolutionPercentage: number;
  avgResolutionTime: string;
  avgResolutionTimeHours: number;
  avgResolutionTimeMs: number;
  slaCompliancePercentage: number;
  slaCompliancePercent: string;
  rating: number | null;
  ratingCount: number;
  ratingDisplay: string;
  complexityPoints: number;
  complexityBreakdown: {
    easy: number;
    medium: number;
    difficult: number;
  };
  qualityScore: number;
  scores: OfficerScoreBreakdown;
  finalScore: number;
  eligibilityStatus: "RANKED" | "INSUFFICIENT_DATA";
  ineligibilityReason?: string;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function round1(value: number): number {
  return Number((value || 0).toFixed(1));
}

function round2(value: number): number {
  return Number((value || 0).toFixed(2));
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

function createEmptyAccumulator(officerId: string): OfficerAccumulator {
  return {
    officerId,
    totalAssigned: 0,
    totalResolved: 0,
    totalPending: 0,
    overduePending: 0,
    excludedCount: 0,
    slaCompliantCount: 0,
    slaEvaluatedCount: 0,
    breachedAwayCount: 0,
    speedScoreSum: 0,
    totalResolutionMs: 0,
    ratingSum: 0,
    ratingCount: 0,
    reopenedCount: 0,
    completedInspections: 0,
    totalInspections: 0,
    complexityPoints: 0,
    resolvedComplexityPoints: 0,
    pendingComplexityPoints: 0,
    complexityBreakdown: { easy: 0, medium: 0, difficult: 0 },
  };
}

function getOrCreateAccumulator(
  map: Map<string, OfficerAccumulator>,
  officerId: string,
): OfficerAccumulator {
  let acc = map.get(officerId);
  if (!acc) {
    acc = createEmptyAccumulator(officerId);
    map.set(officerId, acc);
  }
  return acc;
}

function classifyComplexity(
  grievance: any,
  serviceMeta: ServiceMeta | undefined,
  fieldVisitStatus: string | undefined,
): { tier: ComplexityTier; points: number } {
  const vulnerability = grievance.impact?.vulnerability || {};
  const hasVulnerability = Boolean(
    vulnerability.seniorCitizen ||
      vulnerability.woman ||
      vulnerability.personWithDisability ||
      vulnerability.economicallyWeakerSection,
  );

  const hasActiveFieldVisit = Boolean(
    fieldVisitStatus &&
      fieldVisitStatus !== "NOT_APPLICABLE" &&
      fieldVisitStatus !== "CANCELLED",
  );

  if (
    grievance.assignedPriority === "CRITICAL" ||
    serviceMeta?.fieldVisit === true ||
    hasActiveFieldVisit ||
    (grievance.escalationLevel || 0) > 0
  ) {
    return { tier: "difficult", points: COMPLEXITY_POINTS.difficult };
  }

  if (
    grievance.assignedPriority === "URGENT" ||
    serviceMeta?.geoTagged === true ||
    (serviceMeta?.sla ?? DEFAULT_SLA_HOURS) >= 48 ||
    hasVulnerability ||
    grievance.classification?.isSeasonal === true
  ) {
    return { tier: "medium", points: COMPLEXITY_POINTS.medium };
  }

  return { tier: "easy", points: COMPLEXITY_POINTS.easy };
}

function computeQualityScore(acc: OfficerAccumulator): number {
  const handledBase = acc.totalResolved + acc.reopenedCount;
  const nonReopenRate =
    handledBase > 0
      ? ((handledBase - acc.reopenedCount) / handledBase) * 100
      : acc.totalAssigned > 0
        ? 50
        : 0;

  const signals: Array<{ weight: number; score: number }> = [
    { weight: 0.5, score: nonReopenRate },
  ];

  if (acc.ratingCount > 0) {
    const avgRating = acc.ratingSum / acc.ratingCount;
    signals.push({ weight: 0.35, score: (avgRating / 5) * 100 });
  }

  if (acc.totalInspections > 0) {
    signals.push({
      weight: 0.15,
      score: (acc.completedInspections / acc.totalInspections) * 100,
    });
  }

  const totalWeight = signals.reduce((sum, s) => sum + s.weight, 0);
  const weightedQuality =
    totalWeight > 0
      ? signals.reduce((sum, s) => sum + s.weight * s.score, 0) / totalWeight
      : 0;

  // Penalize complaints that breached SLA and were escalated out of the officer's queue
  const breachPenalty = Math.min(20, acc.breachedAwayCount * 3);
  return clampScore(weightedQuality - breachPenalty);
}

function computeP90(values: number[]): number {
  if (values.length === 0) return 15;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(0.9 * sorted.length) - 1),
  );
  return Math.max(15, sorted[idx]);
}

function getEffectiveWorkloadPoints(acc: OfficerAccumulator): number {
  return acc.resolvedComplexityPoints + 0.25 * acc.pendingComplexityPoints;
}

export class OfficerRankingService {
  /**
   * Computes fair, multi-factor performance rankings for all officers
   * within the same reporting period and optional district/department filters.
   */
  private static async computeAllOfficerRankings(
    query: Omit<OfficerRankingQuery, "limit" | "page" | "includeInsufficientData">,
  ) {
    const { currentStart, currentEnd, filterName } =
      resolveRankingDateRange(query);
    const now = new Date();

    const baseMatch: Record<string, unknown> = {
      assignedOfficer: { $ne: null },
      status: { $ne: "CANCELLED" },
      $or: [
        { createdAt: { $gte: currentStart, $lte: currentEnd } },
        { assignedAt: { $gte: currentStart, $lte: currentEnd } },
        { resolvedAt: { $gte: currentStart, $lte: currentEnd } },
      ],
    };

    if (query.district && query.district.toLowerCase() !== "all") {
      baseMatch["location.district"] = new mongoose.Types.ObjectId(
        query.district,
      );
    }

    if (query.department && query.department.toLowerCase() !== "all") {
      baseMatch["classification.department"] = new mongoose.Types.ObjectId(
        query.department,
      );
    }

    const logDateFilter = { createdAt: { $gte: currentStart, $lte: currentEnd } };

    const [grievances, services, escalatedLogs, transferredOutLogs] =
      await Promise.all([
        Grievance.find(baseMatch)
          .select(
            "_id assignedOfficer status assignedPriority escalationLevel createdAt assignedAt slaStartDate slaDeadline slaEndDate resolvedAt updatedAt rating reOpenReason classification impact",
          )
          .lean(),
        Service.find({})
          .select("_id sla fieldVisit geoTagged")
          .lean(),
        GrievanceAnalyticLog.find({
          action: "ESCALATED",
          ...logDateFilter,
        })
          .select("grievance metadata")
          .lean(),
        GrievanceAnalyticLog.find({
          action: "ASSIGNED",
          "metadata.previousOfficer": { $ne: null },
          ...logDateFilter,
        })
          .select("grievance metadata")
          .lean(),
      ]);

    const serviceMap = new Map<string, ServiceMeta>();
    for (const svc of services) {
      serviceMap.set(String(svc._id), {
        sla: svc.sla,
        fieldVisit: svc.fieldVisit,
        geoTagged: svc.geoTagged,
      });
    }

    const grievanceIds = grievances.map((g) => g._id);

    const [fieldVisits, timelineEvents] =
      grievanceIds.length > 0
        ? await Promise.all([
            FieldVisit.find({ grievance: { $in: grievanceIds } })
              .select("grievance status")
              .lean(),
            Timeline.find({
              grievance: { $in: grievanceIds },
              type: { $in: ["STATUS_CHANGE", "ESCALATED"] },
            })
              .select("grievance type metadata")
              .lean(),
          ])
        : [[], []];

    const fieldVisitMap = new Map<string, string>();
    for (const fv of fieldVisits) {
      fieldVisitMap.set(String(fv.grievance), fv.status);
    }

    const reopenedGrievanceIds = new Set<string>();
    const cancelledGrievanceIds = new Set<string>();
    for (const ev of timelineEvents as any[]) {
      const gid = String(ev.grievance);
      const nextStatus = String(
        ev.metadata?.newStatus || ev.metadata?.status || "",
      ).toUpperCase();
      if (nextStatus === "REOPENED") {
        reopenedGrievanceIds.add(gid);
      }
      if (nextStatus === "CANCELLED") {
        cancelledGrievanceIds.add(gid);
      }
    }

    const breachedByOfficer = new Map<string, Set<string>>();
    for (const log of escalatedLogs as any[]) {
      const breachedOfficerId = log.metadata?.breachedOfficer
        ? String(log.metadata.breachedOfficer)
        : null;
      if (!breachedOfficerId) continue;
      let set = breachedByOfficer.get(breachedOfficerId);
      if (!set) {
        set = new Set<string>();
        breachedByOfficer.set(breachedOfficerId, set);
      }
      set.add(String(log.grievance));
    }

    const transferredOutCountByOfficer = new Map<string, number>();
    for (const log of transferredOutLogs as any[]) {
      const prevOfficerId = log.metadata?.previousOfficer
        ? String(log.metadata.previousOfficer)
        : null;
      if (!prevOfficerId) continue;
      transferredOutCountByOfficer.set(
        prevOfficerId,
        (transferredOutCountByOfficer.get(prevOfficerId) || 0) + 1,
      );
    }

    const accumulatorMap = new Map<string, OfficerAccumulator>();
    const currentGrievancesByOfficer = new Map<string, Set<string>>();

    for (const g of grievances as any[]) {
      const officerId = String(g.assignedOfficer);
      const gid = String(g._id);
      const acc = getOrCreateAccumulator(accumulatorMap, officerId);

      // Exclude cancelled complaints (outside officer's control)
      if (cancelledGrievanceIds.has(gid)) {
        acc.excludedCount += 1;
        continue;
      }

      let heldSet = currentGrievancesByOfficer.get(officerId);
      if (!heldSet) {
        heldSet = new Set<string>();
        currentGrievancesByOfficer.set(officerId, heldSet);
      }
      heldSet.add(gid);

      acc.totalAssigned += 1;

      const svcMeta = g.classification?.service
        ? serviceMap.get(String(g.classification.service))
        : undefined;
      const fvStatus = fieldVisitMap.get(gid);
      const { tier, points } = classifyComplexity(g, svcMeta, fvStatus);

      acc.complexityPoints += points;
      acc.complexityBreakdown[tier] += 1;

      const isResolved = RESOLVED_STATUSES.has(g.status);
      const isReopened =
        g.status === "REOPENED" ||
        Boolean(g.reOpenReason && String(g.reOpenReason).trim()) ||
        reopenedGrievanceIds.has(gid);
      if (isReopened) {
        acc.reopenedCount += 1;
      }

      if (fvStatus && fvStatus !== "NOT_APPLICABLE") {
        acc.totalInspections += 1;
        if (fvStatus === "COMPLETED") {
          acc.completedInspections += 1;
        }
      }

      if (typeof g.rating === "number" && g.rating > 0) {
        acc.ratingSum += g.rating;
        acc.ratingCount += 1;
      }

      const startDate = new Date(
        g.slaStartDate || g.assignedAt || g.createdAt,
      );
      const slaHours = svcMeta?.sla || DEFAULT_SLA_HOURS;
      const explicitDeadline = g.slaDeadline || g.slaEndDate;
      const deadlineDate = explicitDeadline
        ? new Date(explicitDeadline)
        : new Date(startDate.getTime() + slaHours * 3600_000);

      const officerBreachedSet = breachedByOfficer.get(officerId);
      const wasEscalated =
        g.status === "ESCALATED" ||
        (g.escalationLevel || 0) > 0 ||
        Boolean(officerBreachedSet?.has(gid));

      acc.slaEvaluatedCount += 1;

      if (isResolved) {
        acc.totalResolved += 1;
        acc.resolvedComplexityPoints += points;

        const resolvedDate = new Date(g.resolvedAt || g.updatedAt);
        const durationMs = Math.max(
          0,
          resolvedDate.getTime() - startDate.getTime(),
        );
        const allowedMs = Math.max(
          3600_000,
          deadlineDate.getTime() - startDate.getTime(),
        );

        acc.totalResolutionMs += durationMs;

        const withinSla =
          !wasEscalated && resolvedDate.getTime() <= deadlineDate.getTime();
        if (withinSla) {
          acc.slaCompliantCount += 1;
          const ratio = Math.min(1, durationMs / allowedMs);
          acc.speedScoreSum += 80 + 20 * (1 - ratio);
        } else {
          const decayScore = 80 * (allowedMs / Math.max(1, durationMs));
          acc.speedScoreSum += wasEscalated
            ? Math.min(60, decayScore)
            : decayScore;
        }
      } else {
        acc.totalPending += 1;
        acc.pendingComplexityPoints += points;

        const isOverdue =
          wasEscalated || now.getTime() > deadlineDate.getTime();
        if (isOverdue) {
          acc.overduePending += 1;
        } else {
          acc.slaCompliantCount += 1;
        }
      }
    }

    // Factor in complaints that breached SLA under this officer and were escalated away,
    // and track outgoing transferred complaints in excludedCount for transparency.
    for (const [officerId, acc] of accumulatorMap.entries()) {
      const heldSet = currentGrievancesByOfficer.get(officerId) || new Set();
      const breachedSet = breachedByOfficer.get(officerId);
      if (breachedSet) {
        for (const breachedGid of breachedSet) {
          if (!heldSet.has(breachedGid)) {
            acc.breachedAwayCount += 1;
            acc.slaEvaluatedCount += 1;
          }
        }
      }
      acc.excludedCount += transferredOutCountByOfficer.get(officerId) || 0;
    }

    const officerIds = Array.from(accumulatorMap.keys()).map(
      (id) => new mongoose.Types.ObjectId(id),
    );

    const users =
      officerIds.length > 0
        ? await User.find({ _id: { $in: officerIds } })
            .select("name userCode roles district status")
            .populate("roles", "designationEnglish designationHindi level")
            .populate("district", "name_en name_local")
            .lean()
        : [];

    const userMap = new Map<string, any>();
    for (const u of users) {
      userMap.set(String(u._id), u);
    }

    const accumulators = Array.from(accumulatorMap.values()).filter((acc) =>
      userMap.has(acc.officerId),
    );

    const eligibleAccumulators = accumulators.filter(
      (acc) =>
        acc.totalAssigned >= query.minAssigned &&
        acc.totalResolved >= query.minResolved,
    );

    // Log-normalized 90th-percentile workload benchmark so high-volume outliers
    // cannot dominate the leaderboard by sheer ticket count alone.
    const workloadBenchmark = computeP90(
      (eligibleAccumulators.length > 0
        ? eligibleAccumulators
        : accumulators
      ).map(getEffectiveWorkloadPoints),
    );

    const buildEntry = (
      acc: OfficerAccumulator,
      isEligible: boolean,
    ): RankedOfficerEntry => {
      const user = userMap.get(acc.officerId);
      const primaryRole = Array.isArray(user?.roles) ? user.roles[0] : null;
      const userDistrict = user?.district || null;

      const resolutionPercentage =
        acc.totalAssigned > 0
          ? (acc.totalResolved / acc.totalAssigned) * 100
          : 0;
      const resolutionRateScore = clampScore(resolutionPercentage);

      const qualityScore = computeQualityScore(acc);

      const slaCompliancePercentage =
        acc.slaEvaluatedCount > 0
          ? (acc.slaCompliantCount / acc.slaEvaluatedCount) * 100
          : 0;
      const avgSpeedScore =
        acc.totalResolved > 0 ? acc.speedScoreSum / acc.totalResolved : 0;
      const slaScore = clampScore(
        acc.totalResolved > 0
          ? 0.6 * slaCompliancePercentage + 0.4 * avgSpeedScore
          : 0.6 * slaCompliancePercentage,
      );

      const effectiveWorkload = getEffectiveWorkloadPoints(acc);
      const workloadScore = clampScore(
        (Math.log1p(effectiveWorkload) / Math.log1p(workloadBenchmark)) * 100,
      );

      const onTimePendingRatio =
        acc.totalPending > 0
          ? ((acc.totalPending - acc.overduePending) / acc.totalPending) * 100
          : 100;
      const pendingBacklogScore =
        acc.totalAssigned > 0
          ? (1 - acc.totalPending / acc.totalAssigned) * 100
          : 100;
      const pendingManagementScore = clampScore(
        0.6 * onTimePendingRatio + 0.4 * pendingBacklogScore,
      );

      const finalScore = round2(
        resolutionRateScore * SCORE_WEIGHTS.resolutionRate +
          qualityScore * SCORE_WEIGHTS.quality +
          slaScore * SCORE_WEIGHTS.slaPerformance +
          workloadScore * SCORE_WEIGHTS.workload +
          pendingManagementScore * SCORE_WEIGHTS.pendingManagement,
      );

      const avgResolutionMs =
        acc.totalResolved > 0
          ? Math.round(acc.totalResolutionMs / acc.totalResolved)
          : 0;
      const avgResolutionHours = round1(avgResolutionMs / 3600_000);
      const avgRating =
        acc.ratingCount > 0 ? round1(acc.ratingSum / acc.ratingCount) : null;
      const roundedSlaPct = round1(slaCompliancePercentage);

      let ineligibilityReason: string | undefined;
      if (!isEligible) {
        const reasons: string[] = [];
        if (acc.totalAssigned < query.minAssigned) {
          reasons.push(
            `Assigned complaints (${acc.totalAssigned}) below minimum threshold (${query.minAssigned})`,
          );
        }
        if (acc.totalResolved < query.minResolved) {
          reasons.push(
            `Resolved complaints (${acc.totalResolved}) below minimum threshold (${query.minResolved})`,
          );
        }
        ineligibilityReason = reasons.join("; ");
      }

      return {
        rank: null,
        rankLabel: null,
        officerId: acc.officerId,
        userCode: user?.userCode || "",
        officer: user?.name || "Unknown",
        name: user?.name || "Unknown",
        designation: primaryRole?.designationEnglish || "Officer",
        designationHindi: primaryRole?.designationHindi || "",
        roleLevel: primaryRole?.level || "",
        district: userDistrict?.name_en || "N/A",
        districtHindi: userDistrict?.name_local || "",
        districtId: userDistrict?._id ? String(userDistrict._id) : null,
        totalAssigned: acc.totalAssigned,
        resolved: acc.totalResolved,
        totalResolved: acc.totalResolved,
        pending: acc.totalPending,
        totalPending: acc.totalPending,
        overduePending: acc.overduePending,
        excludedCount: acc.excludedCount,
        resolutionPercentage: round1(resolutionPercentage),
        avgResolutionTime: formatDuration(avgResolutionMs),
        avgResolutionTimeHours: avgResolutionHours,
        avgResolutionTimeMs: avgResolutionMs,
        slaCompliancePercentage: roundedSlaPct,
        slaCompliancePercent: `${roundedSlaPct}%`,
        rating: avgRating,
        ratingCount: acc.ratingCount,
        ratingDisplay: avgRating !== null ? `★ ${avgRating}/5` : "N/A",
        complexityPoints: acc.complexityPoints,
        complexityBreakdown: acc.complexityBreakdown,
        qualityScore: round1(qualityScore),
        scores: {
          resolutionRate: round1(resolutionRateScore),
          quality: round1(qualityScore),
          slaPerformance: round1(slaScore),
          workload: round1(workloadScore),
          pendingManagement: round1(pendingManagementScore),
        },
        finalScore,
        eligibilityStatus: isEligible ? "RANKED" : "INSUFFICIENT_DATA",
        ...(ineligibilityReason ? { ineligibilityReason } : {}),
      };
    };

    const rankedEntries = eligibleAccumulators
      .map((acc) => buildEntry(acc, true))
      .sort((a, b) => {
        if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
        if (b.slaCompliancePercentage !== a.slaCompliancePercentage) {
          return b.slaCompliancePercentage - a.slaCompliancePercentage;
        }
        if (b.qualityScore !== a.qualityScore) {
          return b.qualityScore - a.qualityScore;
        }
        if (a.avgResolutionTimeMs !== b.avgResolutionTimeMs) {
          return a.avgResolutionTimeMs - b.avgResolutionTimeMs;
        }
        return b.totalResolved - a.totalResolved;
      })
      .map((entry, idx) => ({
        ...entry,
        rank: idx + 1,
        rankLabel: `#${idx + 1}`,
      }));

    const insufficientDataEntries = accumulators
      .filter(
        (acc) =>
          acc.totalAssigned < query.minAssigned ||
          acc.totalResolved < query.minResolved,
      )
      .map((acc) => buildEntry(acc, false))
      .sort((a, b) => {
        if (b.totalResolved !== a.totalResolved) {
          return b.totalResolved - a.totalResolved;
        }
        return b.totalAssigned - a.totalAssigned;
      });

    return {
      filterName,
      dateRange: {
        fromDate: moment(currentStart).utcOffset(IST_OFFSET).format("YYYY-MM-DD"),
        toDate: moment(currentEnd).utcOffset(IST_OFFSET).format("YYYY-MM-DD"),
      },
      rankedEntries,
      insufficientDataEntries,
    };
  }

  /**
   * Returns paginated ranked officers (e.g., top 10, 20, 50, or any limit)
   * alongside insufficient-data officers and scoring rules metadata.
   */
  static async getOfficerRankings(query: OfficerRankingQuery) {
    const {
      filterName,
      dateRange,
      rankedEntries,
      insufficientDataEntries,
    } = await this.computeAllOfficerRankings(query);

    const pagination = buildPagination({
      page: query.page,
      limit: query.limit,
      totalCount: rankedEntries.length,
    });

    const rankings = rankedEntries.slice(
      pagination.offset,
      pagination.offset + pagination.limit,
    );

    return {
      filter: filterName,
      dateRange,
      criteria: {
        weights: {
          complaintResolutionRate: "30%",
          resolutionQuality: "25%",
          resolutionTimeSla: "20%",
          workloadHandled: "15%",
          pendingComplaintManagement: "10%",
        },
        complexityPoints: COMPLEXITY_POINTS,
        eligibilityThreshold: {
          minAssigned: query.minAssigned,
          minResolved: query.minResolved,
        },
      },
      summary: {
        totalRankedOfficers: rankedEntries.length,
        totalInsufficientDataOfficers: insufficientDataEntries.length,
        totalOfficersEvaluated:
          rankedEntries.length + insufficientDataEntries.length,
      },
      pagination,
      rankings,
      insufficientDataOfficers: query.includeInsufficientData
        ? insufficientDataEntries
        : [],
    };
  }
}
