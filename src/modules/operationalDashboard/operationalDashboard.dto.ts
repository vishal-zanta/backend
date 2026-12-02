import { z } from "zod";
import moment from "moment";
import { ApiError } from "../../middlewares/errorHandler.js";

const DATE_FORMAT_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_FORMAT_REGEX = /^([01]?\d|2[0-3])(:[0-5]\d)?$/;

export const callVolumeTrafficQuerySchema = z.object({
  filter: z
    .enum(["today", "weekly", "monthly", "custom"])
    .default("weekly"),
  fromDate: z
    .string()
    .trim()
    .regex(DATE_FORMAT_REGEX, "Invalid fromDate format. Expected YYYY-MM-DD")
    .optional(),
  toDate: z
    .string()
    .trim()
    .regex(DATE_FORMAT_REGEX, "Invalid toDate format. Expected YYYY-MM-DD")
    .optional(),
  fromHour: z
    .string()
    .trim()
    .regex(HOUR_FORMAT_REGEX, "Invalid fromHour format. Expected HH or HH:mm (00:00 - 23:59)")
    .optional(),
  toHour: z
    .string()
    .trim()
    .regex(HOUR_FORMAT_REGEX, "Invalid toHour format. Expected HH or HH:mm (00:00 - 23:59)")
    .optional(),
  callType: z.enum(["All", "Inbound", "Outbound"]).default("All"),
});

export type CallVolumeTrafficQuery = z.infer<typeof callVolumeTrafficQuerySchema>;

export const ccePerformanceQuerySchema = callVolumeTrafficQuerySchema
  .omit({ fromHour: true, toHour: true })
  .extend({
    cceId: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{24}$/, "Invalid cceId ObjectId format")
      .optional(),
  });

export type CcePerformanceQuery = z.infer<typeof ccePerformanceQuerySchema>;

export const grievanceManagementQuerySchema = callVolumeTrafficQuerySchema.pick({
  filter: true,
  fromDate: true,
  toDate: true,
});

export type GrievanceManagementQuery = z.infer<typeof grievanceManagementQuerySchema>;

export const citizenInteractionQuerySchema = grievanceManagementQuerySchema;

export type CitizenInteractionQuery = z.infer<typeof citizenInteractionQuerySchema>;

export interface OperationalDateRange {
  currentStart: Date;
  currentEnd: Date;
  lastStart: Date | null;
  lastEnd: Date | null;
  hasPreviousPeriod: boolean;
  formatStr: string;
  filterName: "today" | "weekly" | "monthly" | "custom";
}

export interface PeakHourWindow {
  hasCustomHours: boolean;
  fromMinutes: number;
  toMinutes: number;
  fromHourLabel: string;
  toHourLabel: string;
  startDate: Date;
  endDate: Date;
}

function parseHourStringToMinutes(value: string): number {
  const [hourStr, minStr] = value.split(":");
  const hour = parseInt(hourStr, 10);
  const minute = minStr !== undefined ? parseInt(minStr, 10) : 0;
  return hour * 60 + minute;
}

function formatMinutesToHHmm(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Resolves today's IST (+05:30) window for the Peak Hours line graph.
 * When `fromHour` and `toHour` are provided, validates that both are present,
 * `fromHour < toHour`, and the span is at most 2 hours (120 minutes).
 */
export function resolvePeakHoursWindow(
  fromHour?: string,
  toHour?: string,
): PeakHourWindow {
  const todayStart = moment().utcOffset("+05:30").startOf("day");
  const todayEnd = moment().utcOffset("+05:30").endOf("day");

  if (!fromHour && !toHour) {
    return {
      hasCustomHours: false,
      fromMinutes: 0,
      toMinutes: 23 * 60,
      fromHourLabel: "00:00",
      toHourLabel: "23:00",
      startDate: todayStart.toDate(),
      endDate: todayEnd.toDate(),
    };
  }

  if (!fromHour || !toHour) {
    throw new ApiError({
      status: 400,
      message: "Both fromHour and toHour are required when filtering peak hours",
    });
  }

  const fromMinutes = parseHourStringToMinutes(fromHour);
  const toMinutes = parseHourStringToMinutes(toHour);

  if (fromMinutes >= toMinutes) {
    throw new ApiError({
      status: 400,
      message: "fromHour must be earlier than toHour",
    });
  }

  if (toMinutes - fromMinutes > 120) {
    throw new ApiError({
      status: 400,
      message: "Peak hours range cannot exceed 2 hours (120 minutes)",
    });
  }

  const startDate = moment(todayStart).add(fromMinutes, "minutes").toDate();
  const endDate = moment(todayStart)
    .add(toMinutes, "minutes")
    .endOf("minute")
    .toDate();

  return {
    hasCustomHours: true,
    fromMinutes,
    toMinutes,
    fromHourLabel: formatMinutesToHHmm(fromMinutes),
    toHourLabel: formatMinutesToHHmm(toMinutes),
    startDate,
    endDate,
  };
}

/**
 * Resolves current and previous date windows along with MongoDB `$dateToString`
 * bucket format for operational dashboard queries.
 */
export function resolveOperationalDateRange(
  query: Pick<CallVolumeTrafficQuery, "filter" | "fromDate" | "toDate">,
): OperationalDateRange {
  const { filter, fromDate, toDate } = query;

  if (fromDate || toDate || filter === "custom") {
    if (fromDate && !moment(fromDate, "YYYY-MM-DD", true).isValid()) {
      throw new ApiError({
        status: 400,
        message: "Invalid fromDate format. Expected YYYY-MM-DD",
      });
    }
    if (toDate && !moment(toDate, "YYYY-MM-DD", true).isValid()) {
      throw new ApiError({
        status: 400,
        message: "Invalid toDate format. Expected YYYY-MM-DD",
      });
    }

    const fromMom = fromDate
      ? moment(fromDate, "YYYY-MM-DD").utcOffset("+05:30").startOf("day")
      : moment().utcOffset("+05:30").subtract(6, "days").startOf("day");
    const toMom = toDate
      ? moment(toDate, "YYYY-MM-DD").utcOffset("+05:30").endOf("day")
      : moment().utcOffset("+05:30").endOf("day");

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
    const lastEnd = new Date(currentStart.getTime() - 1);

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

  switch (filter) {
    case "today": {
      return {
        currentStart: moment().utcOffset("+05:30").startOf("day").toDate(),
        currentEnd: moment().utcOffset("+05:30").endOf("day").toDate(),
        lastStart: moment().utcOffset("+05:30").subtract(1, "day").startOf("day").toDate(),
        lastEnd: moment().utcOffset("+05:30").subtract(1, "day").endOf("day").toDate(),
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d %H:00",
        filterName: "today",
      };
    }
    case "monthly": {
      return {
        currentStart: moment().utcOffset("+05:30").subtract(29, "days").startOf("day").toDate(),
        currentEnd: moment().utcOffset("+05:30").endOf("day").toDate(),
        lastStart: moment().utcOffset("+05:30").subtract(59, "days").startOf("day").toDate(),
        lastEnd: moment().utcOffset("+05:30").subtract(30, "days").endOf("day").toDate(),
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d",
        filterName: "monthly",
      };
    }
    case "weekly":
    default: {
      return {
        currentStart: moment().utcOffset("+05:30").subtract(6, "days").startOf("day").toDate(),
        currentEnd: moment().utcOffset("+05:30").endOf("day").toDate(),
        lastStart: moment().utcOffset("+05:30").subtract(13, "days").startOf("day").toDate(),
        lastEnd: moment().utcOffset("+05:30").subtract(7, "days").endOf("day").toDate(),
        hasPreviousPeriod: true,
        formatStr: "%Y-%m-%d",
        filterName: "weekly",
      };
    }
  }
}
