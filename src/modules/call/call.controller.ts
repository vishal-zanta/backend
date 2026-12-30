import { Request, Response } from 'express';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import ApiResponse from '../../utils/apiResponse.js';
import { ApiError } from '../../middlewares/errorHandler.js';
import { Call } from './call.model.js';
import { User } from '../users/user.model.js';
import { Grievance } from '../grievance/grievance.model.js';
import { ExternalGrievance } from '../externalGrievance/externalGrievance.model.js';
import { buildPagination } from '../../utils/helpers.js';
import mongoose from 'mongoose';
import moment from 'moment';
import {
  cceScorecardQuerySchema,
  callStatsQuerySchema,
  CallStatsQuery,
  getCallsQuerySchema,
  resolveCallStatsDateRange,
} from './call.dto.js';
import { extractLast10Digits, resolveCitizenNamesByMobiles } from '../citizen/citizenLookup.helper.js';

/**
 * Builds the RBAC agent filter shared by call logs and call stats so CCE, Supervisor, and Admin see the same call scope.
 */
async function buildCallRbacQuery(req: Request): Promise<Record<string, any>> {
  const userRoles = (req as any).user?.roles || [];
  const rawUserId = (req as any).user?._id || (req as any).user?.id;
  const userObjectId =
    rawUserId && mongoose.Types.ObjectId.isValid(String(rawUserId))
      ? new mongoose.Types.ObjectId(String(rawUserId))
      : rawUserId;

  const isAdmin = userRoles.some((r: any) => r.level === 'Admin');
  const isSupervisor = userRoles.some((r: any) => r.level === 'Supervisor');

  if (isAdmin) {
    return {};
  }

  if (isSupervisor) {
    const cces = await User.find({ supervisor: userObjectId }).select('_id');
    const cceIds = cces.map((cce) => cce._id);
    return { agent: { $in: [...cceIds, userObjectId] } };
  }

  // CCE and fallback roles only see their own calls
  return { agent: userObjectId };
}

/**
 * Builds the shared MongoDB filter query for both call logs and call stats.
 */
async function buildCallFilterQuery(req: Request, validatedQuery: CallStatsQuery) {
  const { startDate, endDate, filterName } = resolveCallStatsDateRange(validatedQuery);
  const query: Record<string, any> = await buildCallRbacQuery(req);

  if (startDate || endDate) {
    const createdAtRange: Record<string, Date> = {};
    if (startDate) createdAtRange.$gte = startDate;
    if (endDate) createdAtRange.$lte = endDate;
    query.createdAt = createdAtRange;
  }
  if (validatedQuery.callType !== 'All') {
    query.callType = validatedQuery.callType;
  }
  if (validatedQuery.status) {
    query.status = validatedQuery.status;
  }
  if (validatedQuery.evidenceTagged !== undefined) {
    query.evidenceTagged = validatedQuery.evidenceTagged === 'true';
  }
  if (validatedQuery.search) {
    const escapedSearch = validatedQuery.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const searchRegex = new RegExp(escapedSearch, 'i');
    query.$or = [
      { callId: searchRegex },
      { complaintIdString: searchRegex },
      { citizenMobile: searchRegex },
    ];
  }

  return { query, startDate, endDate, filterName };
}

export class CallController {
  
  /**
   * Get all calls based on role
   * Admin: all calls
   * Supervisor: calls assigned to their CCEs
   * CCE: their own calls
   */
  static getCalls = asyncHandler(async (req: Request, res: Response) => {
    const validatedQuery = getCallsQuerySchema.parse(req.query);
    const { page, limit } = validatedQuery;
    const skip = (page - 1) * limit;

    const { query } = await buildCallFilterQuery(req, validatedQuery);

    const totalCount = await Call.countDocuments(query);
    const pagination = buildPagination({ page, limit, totalCount });

    const calls = await Call.find(query)
      .populate('agent', 'name userCode')
      .populate('taggedBy', 'name userCode')
      .populate('complaintId', 'grievanceId status citizenInfo.fullName')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const citizenNameMap = await resolveCitizenNamesByMobiles(
      calls.map((c: any) => c.citizenMobile)
    );

    const enrichedCalls = calls.map((c: any) => {
      const last10 = extractLast10Digits(c.citizenMobile);
      const citizenName =
        (last10 ? citizenNameMap.get(last10) : undefined) ||
        c.complaintId?.citizenInfo?.fullName ||
        null;
      return {
        ...c,
        citizenName,
      };
    });

    return new ApiResponse({
      res,
      status: 200,
      data: {
        docs: enrichedCalls,
        pagination
      },
      message: 'Calls fetched successfully'
    });
  });

  /**
   * Get call statistics (total calls, evidence tags, missed calls, avg call time in seconds)
   * Scoped by RBAC (CCE sees own calls, Supervisor sees team calls, Admin sees all)
   */
  static getCallStats = asyncHandler(async (req: Request, res: Response) => {
    const validatedQuery = callStatsQuerySchema.parse(req.query);
    const { query: match, startDate, endDate, filterName } = await buildCallFilterQuery(
      req,
      validatedQuery
    );

    const rows = await Call.aggregate([
      { $match: match },
      {
        $addFields: {
          parsedDuration: {
            $cond: [
              { $gt: [{ $ifNull: ['$durationSeconds', 0] }, 0] },
              '$durationSeconds',
              {
                $cond: [
                  {
                    $and: [
                      { $eq: [{ $type: '$duration' }, 'string'] },
                      { $regexMatch: { input: '$duration', regex: /^[0-9]+s?$/ } },
                    ],
                  },
                  {
                    $toInt: {
                      $arrayElemAt: [{ $split: ['$duration', 's'] }, 0],
                    },
                  },
                  0,
                ],
              },
            ],
          },
          isDroppedOrTransferredOrRejected: {
            $or: [
              { $in: ['$status', ['Dropped', 'Transferred', 'Rejected']] },
              { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /drop|transfer|reject/i } },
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
                  { $eq: ['$isDroppedOrTransferredOrRejected', false] },
                  {
                    $or: [
                      { $eq: ['$status', 'Missed'] },
                      { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /miss/i } },
                      {
                        $and: [
                          { $eq: ['$parsedDuration', 0] },
                          { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /ring/i } },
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
        $group: {
          _id: null,
          totalCalls: { $sum: 1 },
          evidenceTags: {
            $sum: { $cond: [{ $eq: ['$evidenceTagged', true] }, 1, 0] },
          },
          missedCalls: { $sum: '$isMissed' },
          totalDurationSeconds: {
            $sum: {
              $cond: [{ $gt: ['$parsedDuration', 0] }, '$parsedDuration', 0],
            },
          },
          durationCallCount: {
            $sum: {
              $cond: [{ $gt: ['$parsedDuration', 0] }, 1, 0],
            },
          },
        },
      },
    ]);

    const stat = rows[0] || {};
    const totalCalls = stat.totalCalls || 0;
    const evidenceTags = stat.evidenceTags || 0;
    const missedCalls = stat.missedCalls || 0;
    const durationCallCount = stat.durationCallCount || 0;
    const avgCallTimeSeconds =
      durationCallCount > 0 ? Math.round((stat.totalDurationSeconds || 0) / durationCallCount) : 0;

    return new ApiResponse({
      res,
      status: 200,
      data: {
        filter: filterName,
        dateRange: startDate || endDate ? { startDate: startDate || null, endDate: endDate || null } : null,
        totalCalls,
        evidenceTags,
        missedCalls,
        avgCallTimeSeconds,
      },
      message: 'Call statistics fetched successfully',
    });
  });

  /**
   * Mark a call as evidence
   */
  static markAsEvidence = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { evidenceReason } = req.body;
    const userId = (req as any).user?._id || (req as any).user?.id;

   

    // Check if valid ObjectId or CallId string
    const query = mongoose.isValidObjectId(id) 
      ? { _id: id } 
      : { callId: id };

    const callDoc = await Call.findOne(query);

    if (!callDoc) {
      throw new ApiError({ status: 404, message: "Call not found" });
    }

    callDoc.evidenceTagged = true;
    callDoc.evidenceReason = evidenceReason||"";
    callDoc.taggedBy = userId;
    callDoc.taggedDate = new Date();

    await callDoc.save();

    return new ApiResponse({
      res,
      status: 200,
      data: callDoc,
      message: "Call successfully marked as evidence"
    });
  });

  /**
   * Get CCE scorecard counts for comparison (Daily: Today vs Yesterday, Weekly: This Week vs Last Week)
   */
  static getCceScorecardCounts = asyncHandler(async (req: Request, res: Response) => {
    const validatedQuery = cceScorecardQuerySchema.parse(req.query);
    const { period, callType, agentId, recentCallsLimit } = validatedQuery;

    const userRoles = (req as any).user?.roles || [];
    const userId = (req as any).user?._id || (req as any).user?.id;

    const isAdmin = userRoles.some(
      (r: any) => r.level === 'Admin' || /admin/i.test(r.level || '')
    );
    const isSupervisor = userRoles.some(
      (r: any) =>
        r.level === 'Supervisor' ||
        /supervisor|ccs/i.test(r.level || '') ||
        /supervisor|ccs/i.test(r.designationEnglish || '')
    );
    const isCCE = userRoles.some(
      (r: any) => r.level === 'CCE' || /cce/i.test(r.level || '')
    );

    let agentFilter: any;
    if (isSupervisor) {
      // CCS (Call Centre Supervisor): fetch all CCEs managed under this supervisor
      const cces = await User.find({ supervisor: userId }).select('_id');
      const cceIds = cces.map((c) => c._id);

      if (agentId) {
        // If supervisor requested a specific CCE, ensure they are under this supervisor or self
        const isUnderSupervisor = cceIds.some((id: any) => id.toString() === agentId.toString());
        if (isUnderSupervisor || agentId.toString() === userId.toString()) {
          agentFilter = { agent: new mongoose.Types.ObjectId(agentId) };
        } else {
          agentFilter = { agent: { $in: [...cceIds, new mongoose.Types.ObjectId(userId)] } };
        }
      } else {
        // All calls for CCEs under this CCS (plus supervisor's own calls)
        agentFilter = { agent: { $in: [...cceIds, new mongoose.Types.ObjectId(userId)] } };
      }
    } else if (isCCE) {
      // CCE: strictly use logged-in user id (ignore any external agentId param)
      agentFilter = { agent: new mongoose.Types.ObjectId(userId) };
    } else if (isAdmin) {
      if (agentId) {
        agentFilter = { agent: new mongoose.Types.ObjectId(agentId) };
      } else {
        agentFilter = {}; // All agents across system
      }
    } else {
      agentFilter = { agent: new mongoose.Types.ObjectId(userId) };
    }

    let currentRange: { start: Date; end: Date; label: string };
    let previousRange: { start: Date; end: Date; label: string };

    if (period === 'weekly') {
      currentRange = {
        start: moment().startOf('isoWeek').toDate(),
        end: moment().endOf('isoWeek').toDate(),
        label: 'This Week',
      };
      previousRange = {
        start: moment().subtract(1, 'weeks').startOf('isoWeek').toDate(),
        end: moment().subtract(1, 'weeks').endOf('isoWeek').toDate(),
        label: 'Last Week',
      };
    } else if (period === 'monthly') {
      currentRange = {
        start: moment().startOf('month').toDate(),
        end: moment().endOf('month').toDate(),
        label: 'This Month',
      };
      previousRange = {
        start: moment().subtract(1, 'months').startOf('month').toDate(),
        end: moment().subtract(1, 'months').endOf('month').toDate(),
        label: 'Last Month',
      };
    } else {
      // default: daily
      currentRange = {
        start: moment().startOf('day').toDate(),
        end: moment().endOf('day').toDate(),
        label: 'Today',
      };
      previousRange = {
        start: moment().subtract(1, 'days').startOf('day').toDate(),
        end: moment().subtract(1, 'days').endOf('day').toDate(),
        label: 'Yesterday',
      };
    }

    const fetchCounts = async (start: Date, end: Date) => {
      const match: any = {
        ...agentFilter,
        createdAt: { $gte: start, $lte: end },
      };

      if (callType && callType !== 'All') {
        match.callType = callType;
      }

      const rows = await Call.aggregate([
        { $match: match },
        {
          $addFields: {
            parsedDuration: {
              $cond: [
                { $gt: [{ $ifNull: ['$durationSeconds', 0] }, 0] },
                '$durationSeconds',
                {
                  $cond: [
                    {
                      $and: [
                        { $eq: [{ $type: '$duration' }, 'string'] },
                        { $regexMatch: { input: '$duration', regex: /^[0-9]+s?$/ } },
                      ],
                    },
                    {
                      $toInt: {
                        $arrayElemAt: [{ $split: ['$duration', 's'] }, 0],
                      },
                    },
                    0,
                  ],
                },
              ],
            },
            hasComplaint: {
              $cond: [
                {
                  $or: [
                    { $gt: [{ $ifNull: ['$complaintId', null] }, null] },
                    {
                      $and: [
                        { $gt: [{ $ifNull: ['$complaintIdString', null] }, null] },
                        { $ne: ['$complaintIdString', ''] },
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
            isDropped: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$status', 'Dropped'] },
                    { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /drop/i } },
                  ],
                },
                1,
                0,
              ],
            },
            isTransferred: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$status', 'Transferred'] },
                    { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /transfer/i } },
                  ],
                },
                1,
                0,
              ],
            },
            isRejected: {
              $cond: [
                {
                  $or: [
                    { $eq: ['$status', 'Rejected'] },
                    { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /reject/i } },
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
            isMissed: {
              $cond: [
                {
                  $and: [
                    { $eq: ['$isDropped', 0] },
                    { $eq: ['$isTransferred', 0] },
                    { $eq: ['$isRejected', 0] },
                    {
                      $or: [
                        { $eq: ['$status', 'Missed'] },
                        { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /miss/i } },
                        {
                          $and: [
                            { $eq: ['$parsedDuration', 0] },
                            { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /ring/i } },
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
                    { $eq: ['$isDropped', 0] },
                    { $eq: ['$isTransferred', 0] },
                    { $eq: ['$isRejected', 0] },
                    { $eq: ['$isMissed', 0] },
                    {
                      $or: [
                        { $in: ['$status', ['Answered', 'In Call']] },
                        { $regexMatch: { input: { $ifNull: ['$disposition', ''] }, regex: /answer|talk|connect/i } },
                        {
                          $and: [
                            { $eq: ['$status', 'Completed'] },
                            { $gt: ['$parsedDuration', 0] },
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
          $group: {
            _id: null,
            total: { $sum: 1 },
            inbound: { $sum: { $cond: [{ $eq: ['$callType', 'Inbound'] }, 1, 0] } },
            outbound: { $sum: { $cond: [{ $eq: ['$callType', 'Outbound'] }, 1, 0] } },
            received: { $sum: { $cond: [{ $eq: ['$callType', 'Inbound'] }, 1, 0] } },
            answered: { $sum: '$isAnswered' },
            dropped: { $sum: '$isDropped' },
            transferred: { $sum: '$isTransferred' },
            rejected: { $sum: '$isRejected' },
            missed: { $sum: '$isMissed' },
            complaintRaised: { $sum: '$hasComplaint' },
            totalTalkTimeSeconds: {
              $sum: {
                $cond: [{ $eq: ['$isAnswered', 1] }, '$parsedDuration', 0],
              },
            },
            talkTimeCount: { $sum: '$isAnswered' },
            callRatingSum: { $sum: { $ifNull: ['$rating', 0] } },
            callRatingCount: {
              $sum: { $cond: [{ $gt: [{ $ifNull: ['$rating', 0] }, 0] }, 1, 0] },
            },
            slaCompliantCount: {
              $sum: {
                $cond: [
                  { $eq: ['$answeredWithinSla', true] },
                  1,
                  {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$isAnswered', 1] },
                          { $lte: ['$parsedDuration', 300] },
                        ],
                      },
                      1,
                      0,
                    ],
                  },
                ],
              },
            },
            totalSlaCalls: {
              $sum: {
                $cond: [
                  { $ne: ['$answeredWithinSla', null] },
                  1,
                  '$isAnswered',
                ],
              },
            },
          },
        },
      ]);

      // Parallel queries on Grievances for agent ratings and complaints by source
      const grievanceBaseMatch: any = {
        createdAt: { $gte: start, $lte: end },
      };
      if (agentFilter.agent) {
        grievanceBaseMatch.createdBy = agentFilter.agent;
      }

      const [grievanceRatingAgg, complaintsBySourceAgg, externalDeptAgg] = await Promise.all([
        Grievance.aggregate([
          { $match: { ...grievanceBaseMatch, rating: { $exists: true, $ne: null, $gt: 0 } } },
          {
            $group: {
              _id: null,
              ratingSum: { $sum: '$rating' },
              ratingCount: { $sum: 1 },
            },
          },
        ]),
        Grievance.aggregate([
          { $match: grievanceBaseMatch },
          {
            $group: {
              _id: '$channel',
              count: { $sum: 1 },
            },
          },
          {
            $lookup: {
              from: 'complaintsources',
              localField: '_id',
              foreignField: '_id',
              as: 'sourceData',
            },
          },
          {
            $unwind: {
              path: '$sourceData',
              preserveNullAndEmptyArrays: true,
            },
          },
          {
            $project: {
              sourceId: '$_id',
              sourceName: { $ifNull: ['$sourceData.title', 'Direct / Internal'] },
              name: { $ifNull: ['$sourceData.title', 'Direct / Internal'] },
              count: 1,
              _id: 0,
            },
          },
          { $sort: { count: -1 as const } },
        ]),
        ExternalGrievance.aggregate([
          { $match: grievanceBaseMatch },
          {
            $group: {
              _id: '$departmentCode',
              count: { $sum: 1 },
            },
          },
          {
            $project: {
              sourceName: { $concat: ['External - ', '$_id'] },
              name: { $concat: ['External - ', '$_id'] },
              departmentCode: '$_id',
              count: 1,
              _id: 0,
            },
          },
          { $sort: { count: -1 as const } },
        ]),
      ]);

      const complaintsBySource = [
        ...complaintsBySourceAgg,
        ...externalDeptAgg,
      ];

      const stat = rows[0] || {};
      const gRating = grievanceRatingAgg[0] || {};

      const totalComplaintsBySource = complaintsBySource.reduce((acc, curr) => acc + curr.count, 0);
      const effectiveComplaintRaised = Math.max(stat.complaintRaised || 0, totalComplaintsBySource);

      const ratingSum = (stat.callRatingSum || 0) + (gRating.ratingSum || 0);
      const ratingCount = (stat.callRatingCount || 0) + (gRating.ratingCount || 0);

      return {
        received: stat.received || 0,
        answered: stat.answered || 0,
        missed: stat.missed || 0,
        rejected: stat.rejected || 0,
        dropped: stat.dropped || 0,
        transferred: stat.transferred || 0,
        complaintRaised: effectiveComplaintRaised,
        complaintsBySource,
        inbound: stat.inbound || 0,
        outbound: stat.outbound || 0,
        total: stat.total || 0,
        totalTalkTimeSeconds: stat.totalTalkTimeSeconds || 0,
        talkTimeCount: stat.talkTimeCount || 0,
        ratingSum,
        ratingCount,
        slaCompliantCount: stat.slaCompliantCount || stat.answered || 0,
        totalSlaCalls: stat.totalSlaCalls || stat.answered || 0,
      };
    };

    const fetchRecentCalls = async (limit: number) => {
      const recentDocs = await Call.find(agentFilter)
        .populate('agent', 'name userCode')
        .populate('complaintId', 'grievanceId status citizenInfo.fullName')
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

      const citizenNameMap = await resolveCitizenNamesByMobiles(
        recentDocs.map((c: any) => c.citizenMobile)
      );

      return recentDocs.map((c: any) => {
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
        const last10 = extractLast10Digits(c.citizenMobile);
        const citizenName =
          (last10 ? citizenNameMap.get(last10) : undefined) ||
          c.complaintId?.citizenInfo?.fullName ||
          null;

        return {
          id: c.callId,
          callId: c.callId,
          time,
          agent: c.agent?.name || "",
          citizenMobile: c.citizenMobile || null,
          citizenName,
          duration: formattedDuration,
          complaintId: complaintId || null,
          disposition: c.disposition || "Call ended",
          status,
          callType: c.callType || "Inbound",
          createdAt: c.createdAt,
        };
      });
    };

    const [currentCounts, previousCounts, recentCalls] = await Promise.all([
      fetchCounts(currentRange.start, currentRange.end),
      fetchCounts(previousRange.start, previousRange.end),
      fetchRecentCalls(recentCallsLimit || 4),
    ]);

    return new ApiResponse({
      res,
      status: 200,
      data: {
        role: isSupervisor ? 'Supervisor' : (isAdmin ? 'Admin' : 'CCE'),
        scope: isSupervisor ? (agentId ? 'agent' : 'team') : (isAdmin ? (agentId ? 'agent' : 'all') : 'agent'),
        period,
        labels: {
          current: currentRange.label,
          previous: previousRange.label,
        },
        current: currentCounts,
        previous: previousCounts,
        sourceWiseComplaints: currentCounts.complaintsBySource,
        recentCalls,
      },
      message: isSupervisor && !agentId
        ? 'Supervisor team scorecard counts fetched successfully'
        : 'Scorecard counts fetched successfully',
    });
  });
}
