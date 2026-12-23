import { Citizen } from './citizen.model.js';
import { Grievance } from '../grievance/grievance.model.js';

/**
 * Extracts digits and returns the last 10 digits if at least 10 digits exist.
 */
export function extractLast10Digits(phone: unknown): string {
  if (phone === undefined || phone === null) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/**
 * Builds a MongoDB filter matching a mobile number by its last 10 digits.
 * Input must be digits-only (from extractLast10Digits).
 */
export function buildLast10MobileFilter(last10: string): string | { $regex: string } {
  return last10.length === 10 ? { $regex: `${last10}$` } : last10;
}

/**
 * Resolves a Citizen profile and citizenName by matching the last 10 digits of a phone number.
 * Priority: Citizen.fullName -> latest Grievance.citizenInfo.fullName -> null.
 */
export async function resolveCitizenByMobile(
  phone: unknown,
  options: { populateAddress?: boolean } = {}
): Promise<{ citizen: any | null; citizenName: string | null; last10: string }> {
  const last10 = extractLast10Digits(phone);
  if (!last10) {
    return { citizen: null, citizenName: null, last10: '' };
  }

  const mobileFilter = buildLast10MobileFilter(last10);
  let citizenQuery = Citizen.findOne({ mobile: mobileFilter }).sort({ updatedAt: -1 });

  if (options.populateAddress) {
    citizenQuery = citizenQuery
      .populate('address.district')
      .populate('address.block')
      .populate('address.panchayat')
      .populate('address.urbanPanchayat')
      .populate('address.ward')
      .populate('address.village')
      .populate('address.thana');
  }

  const citizen = await citizenQuery.lean();
  let citizenName: string | null =
    typeof citizen?.fullName === 'string' && citizen.fullName.trim()
      ? citizen.fullName.trim()
      : null;

  if (!citizenName) {
    const latestGrievance = await Grievance.findOne({ 'citizenInfo.mobile': mobileFilter })
      .sort({ createdAt: -1 })
      .select('citizenInfo.fullName')
      .lean();
    const gName = (latestGrievance as any)?.citizenInfo?.fullName;
    if (typeof gName === 'string' && gName.trim()) {
      citizenName = gName.trim();
    }
  }

  return { citizen, citizenName, last10 };
}

/**
 * Batch-resolves citizen names keyed by last 10 digits for a list of phone numbers.
 * Priority: Citizen.fullName -> latest Grievance.citizenInfo.fullName.
 */
export async function resolveCitizenNamesByMobiles(
  mobiles: Array<string | undefined | null>
): Promise<Map<string, string>> {
  const nameMap = new Map<string, string>();
  const uniqueLast10 = Array.from(
    new Set(mobiles.map((m) => extractLast10Digits(m)).filter((d) => d.length > 0))
  );

  if (uniqueLast10.length === 0) {
    return nameMap;
  }

  const matchers = uniqueLast10.map((d) => (d.length === 10 ? new RegExp(`${d}$`) : d));

  const citizens = await Citizen.find({ mobile: { $in: matchers } })
    .sort({ updatedAt: -1 })
    .select('mobile fullName')
    .lean();

  for (const c of citizens) {
    const key = extractLast10Digits(c.mobile);
    if (key && !nameMap.has(key) && typeof c.fullName === 'string' && c.fullName.trim()) {
      nameMap.set(key, c.fullName.trim());
    }
  }

  const missingLast10 = uniqueLast10.filter((d) => !nameMap.has(d));
  if (missingLast10.length > 0) {
    const missingMatchers = missingLast10.map((d) => (d.length === 10 ? new RegExp(`${d}$`) : d));
    const grievances = await Grievance.find({ 'citizenInfo.mobile': { $in: missingMatchers } })
      .sort({ createdAt: -1 })
      .select('citizenInfo.mobile citizenInfo.fullName')
      .lean();

    for (const g of grievances) {
      const key = extractLast10Digits((g as any)?.citizenInfo?.mobile);
      const fullName = (g as any)?.citizenInfo?.fullName;
      if (key && !nameMap.has(key) && typeof fullName === 'string' && fullName.trim()) {
        nameMap.set(key, fullName.trim());
      }
    }
  }

  return nameMap;
}

/**
 * Builds the standardized screenPop payload for socket events and /telephony/agent/status activeCall.
 * Always matches Citizen and Grievance records using the last 10 digits of phoneRaw.
 */
export async function buildScreenPop(phoneRaw: unknown): Promise<{
  callerMobile: string;
  isRegisteredCitizen: boolean;
  citizenName: string | null;
  citizen: any | null;
  recentGrievances: any[];
}> {
  const last10 = extractLast10Digits(phoneRaw);
  const callerMobile = phoneRaw ? String(phoneRaw).trim() : last10;

  if (!last10) {
    return {
      callerMobile,
      isRegisteredCitizen: false,
      citizenName: null,
      citizen: null,
      recentGrievances: [],
    };
  }

  const mobileFilter = buildLast10MobileFilter(last10);

  const [registeredCitizen, rawGrievances] = await Promise.all([
    Citizen.findOne({ mobile: mobileFilter })
      .sort({ updatedAt: -1 })
      .populate('address.district')
      .populate('address.block')
      .populate('address.panchayat')
      .populate('address.urbanPanchayat')
      .populate('address.ward')
      .populate('address.village')
      .populate('address.thana')
      .lean(),
    Grievance.find({ 'citizenInfo.mobile': mobileFilter })
      .select('grievanceId status priority classification citizenInfo.fullName citizenInfo.address createdAt')
      .sort({ createdAt: -1 })
      .limit(5)
      .lean(),
  ]);

  let citizenName: string | null =
    typeof registeredCitizen?.fullName === 'string' && registeredCitizen.fullName.trim()
      ? registeredCitizen.fullName.trim()
      : null;

  if (!citizenName) {
    for (const g of rawGrievances) {
      const gName = (g as any)?.citizenInfo?.fullName;
      if (typeof gName === 'string' && gName.trim()) {
        citizenName = gName.trim();
        break;
      }
    }
  }

  let effectiveCitizen: any | null = registeredCitizen ? { ...registeredCitizen } : null;
  if (effectiveCitizen && !effectiveCitizen.fullName && citizenName) {
    effectiveCitizen.fullName = citizenName;
  } else if (!effectiveCitizen && citizenName) {
    const latestGrievanceAddress = (rawGrievances[0] as any)?.citizenInfo?.address;
    effectiveCitizen = {
      fullName: citizenName,
      mobile: last10,
      ...(latestGrievanceAddress ? { address: latestGrievanceAddress } : {}),
    };
  }

  const recentGrievances = rawGrievances.map((g: any) => ({
    _id: g._id,
    grievanceId: g.grievanceId,
    status: g.status,
    priority: g.priority,
    classification: g.classification,
    createdAt: g.createdAt,
  }));

  return {
    callerMobile,
    isRegisteredCitizen: !!registeredCitizen,
    citizenName,
    citizen: effectiveCitizen,
    recentGrievances,
  };
}
