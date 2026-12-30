import { z } from 'zod';
import moment from 'moment';
import { ApiError } from '../../middlewares/errorHandler.js';

export const cceScorecardQuerySchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly']).default('daily'),
  callType: z.enum(['All', 'Inbound', 'Outbound']).default('All'),
  agentId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid agent ObjectId').optional(),
  recentCallsLimit: z.coerce.number().min(1).max(20).default(4),
});

export type CceScorecardQuery = z.infer<typeof cceScorecardQuerySchema>;

export const callStatsQuerySchema = z.object({
  filter: z.enum(['all', 'today', 'daily', 'weekly', 'monthly', 'yearly', 'custom']).default('all'),
  fromDate: z.string().trim().optional(),
  toDate: z.string().trim().optional(),
  callType: z.enum(['All', 'Inbound', 'Outbound']).default('All'),
  status: z.string().trim().optional(),
  evidenceTagged: z.enum(['true', 'false']).optional(),
  search: z.string().trim().optional(),
});

export type CallStatsQuery = z.infer<typeof callStatsQuerySchema>;

export const getCallsQuerySchema = callStatsQuerySchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export type GetCallsQuery = z.infer<typeof getCallsQuerySchema>;

export interface CallStatsDateRange {
  startDate?: Date;
  endDate?: Date;
  filterName: CallStatsQuery['filter'];
}

/**
 * Resolves IST (+05:30) date boundaries for call logs and call stats filtering.
 * When fromDate or toDate is provided (or filter === 'custom'), resolves custom date bounds.
 */
export function resolveCallStatsDateRange(
  query: Pick<CallStatsQuery, 'filter' | 'fromDate' | 'toDate'>
): CallStatsDateRange {
  const { filter, fromDate, toDate } = query;

  if (fromDate || toDate || filter === 'custom') {
    if (!fromDate && !toDate) {
      throw new ApiError({
        status: 400,
        message: 'fromDate or toDate is required when filter is custom',
      });
    }

    const fromMom = fromDate
      ? moment(fromDate).utcOffset('+05:30').startOf('day')
      : undefined;
    const toMom = toDate
      ? moment(toDate).utcOffset('+05:30').endOf('day')
      : undefined;

    if ((fromMom && !fromMom.isValid()) || (toMom && !toMom.isValid())) {
      throw new ApiError({
        status: 400,
        message: 'Invalid fromDate or toDate format',
      });
    }

    if (fromMom && toMom && fromMom.isAfter(toMom)) {
      throw new ApiError({
        status: 400,
        message: 'fromDate cannot be after toDate',
      });
    }

    return {
      startDate: fromMom?.toDate(),
      endDate: toMom?.toDate(),
      filterName: 'custom',
    };
  }

  switch (filter) {
    case 'today':
    case 'daily':
      return {
        startDate: moment().utcOffset('+05:30').startOf('day').toDate(),
        endDate: moment().utcOffset('+05:30').endOf('day').toDate(),
        filterName: filter,
      };
    case 'weekly':
      return {
        startDate: moment().utcOffset('+05:30').subtract(6, 'days').startOf('day').toDate(),
        endDate: moment().utcOffset('+05:30').endOf('day').toDate(),
        filterName: 'weekly',
      };
    case 'monthly':
      return {
        startDate: moment().utcOffset('+05:30').subtract(29, 'days').startOf('day').toDate(),
        endDate: moment().utcOffset('+05:30').endOf('day').toDate(),
        filterName: 'monthly',
      };
    case 'yearly':
      return {
        startDate: moment().utcOffset('+05:30').subtract(11, 'months').startOf('month').toDate(),
        endDate: moment().utcOffset('+05:30').endOf('day').toDate(),
        filterName: 'yearly',
      };
    case 'all':
    default:
      return {
        filterName: 'all',
      };
  }
}
