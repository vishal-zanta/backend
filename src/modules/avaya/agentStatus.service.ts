import { getRedisClient, isRedisAvailable } from "../../libs/redis.lib.js";

export interface AgentStatusData {
  agentId: string;
  extension: string;
  isLoggedIn?: boolean;
  state: "OFFLINE" | "LOGGED_IN" | "READY" | "RINGING" | "ON_CALL" | "HELD" | "BREAK" | "NOT_READY" | "COOLDOWN";
  reason?: string;
  isBreak?: boolean;
  reasonCode?: number;
  breakReason?: string;
  since: string;
  stateStartTime: number;
  timeInCurrentStateSeconds: number;
  callerId?: string;
  calledId?: string;
  lastCallDuration?: number;
  updatedAt: string;

  // Appended call status details (root payload preserved)
  hasActiveCall: boolean;
  callStatus: string;
  isHeld: boolean;
  isMuted: boolean;
  isConsulting: boolean;
  isConference: boolean;
  currentDurationSeconds: number;
  currentDuration: string;
  ringTime?: number | string;
  ringTimeISO?: string;
  answerTime?: number | string;
  answerTimeISO?: string;
  callDetails?: any;
}

const AGENT_PREFIX = "agent:status:";
const EXT_TO_AGENT = "telephony:ext_to_agent:";
const ACTIVE_AGENTS_SET = "telephony:active_agents";
const ACTIVE_CALL_PREFIX = "telephony:call:active:";

// Fallback in-memory map if Redis is temporarily offline
const inMemoryFallback = new Map<string, any>();

export class AgentStatusService {
  /**
   * Get single agent status by agentId in sub-millisecond time directly from Redis
   * Appends full active call status details into the root payload without modifying existing root keys.
   */
  static async getAgentStatus(agentId: string): Promise<AgentStatusData> {
    const trimmedId = String(agentId || "").trim();
    if (!trimmedId) {
      return {
        agentId: "",
        extension: "",
        isLoggedIn: false,
        state: "OFFLINE",
        since: new Date().toISOString(),
        stateStartTime: Date.now(),
        timeInCurrentStateSeconds: 0,
        updatedAt: new Date().toISOString(),
        hasActiveCall: false,
        callStatus: "IDLE",
        isHeld: false,
        isMuted: false,
        isConsulting: false,
        isConference: false,
        currentDurationSeconds: 0,
        currentDuration: "00:00",
        callDetails: null,
      };
    }

    const redis = getRedisClient();
    let data: Record<string, string> | null = null;

    if (redis && isRedisAvailable()) {
      try {
        data = await redis.hGetAll(`${AGENT_PREFIX}${trimmedId}`);
      } catch (err: any) {
        console.warn(`[AgentStatusService] Redis hGetAll failed for ${trimmedId}: ${err.message}`);
      }
    }

    if (!data || Object.keys(data).length === 0) {
      data = inMemoryFallback.get(trimmedId) || null;
    }

    const now = Date.now();
    const stateStartTime = data?.stateStartTime ? parseInt(data.stateStartTime, 10) : now;
    const timeInCurrentStateSeconds = stateStartTime > 0 ? Math.max(0, Math.floor((now - stateStartTime) / 1000)) : 0;
    const extension = data?.extension || "";
    const stName = (data?.state as any) || "OFFLINE";
    const isLoggedIn = stName !== "OFFLINE" && stName !== "LOGGED_OUT";

    // Fetch active call details from Redis (survives restarts)
    let callData: Record<string, string> | null = null;
    if (extension && redis && isRedisAvailable()) {
      try {
        callData = await redis.hGetAll(`${ACTIVE_CALL_PREFIX}${extension}`);
      } catch (e) {}
    }

    const hasActiveCall = !!(callData && Object.keys(callData).length > 0);
    let currentDurationSeconds = 0;
    let currentDuration = "00:00";
    let isHeld = false;
    let isMuted = false;
    let isConsulting = false;
    let isConference = false;
    let callStatus = "IDLE";
    let callerId = data?.callerId || "";
    let calledId = data?.calledId || "";
    let ringTime: any = undefined;
    let ringTimeISO: any = undefined;
    let answerTime: any = undefined;
    let answerTimeISO: any = undefined;

    if (hasActiveCall && callData) {
      callStatus = callData.status || (stName === "RINGING" ? "RINGING" : "ON_CALL");
      callerId = callData.callerId || callerId;
      calledId = callData.calledId || calledId;
      isHeld = callData.isHeld === "true" || callStatus === "HELD";
      isMuted = callData.isMuted === "true";
      isConsulting = callData.isConsulting === "true" || callStatus === "CONSULTING";
      isConference = callData.isConference === "true" || callStatus === "CONFERENCE";
      ringTime = callData.ringTime ? parseInt(callData.ringTime, 10) : undefined;
      ringTimeISO = callData.ringTimeISO;
      answerTime = callData.answerTime ? parseInt(callData.answerTime, 10) : undefined;
      answerTimeISO = callData.answerTimeISO;

      if (answerTime && answerTime > 0) {
        currentDurationSeconds = Math.max(0, Math.floor((now - answerTime) / 1000));
        const mins = Math.floor(currentDurationSeconds / 60);
        const secs = currentDurationSeconds % 60;
        currentDuration = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
      }
    }

    const callDetails = hasActiveCall
      ? {
          extension,
          hasActiveCall: true,
          status: callStatus,
          callerId,
          calledId,
          isHeld,
          isMuted,
          isConsulting,
          isConference,
          currentDurationSeconds,
          currentDuration,
          ringTime,
          ringTimeISO,
          answerTime,
          answerTimeISO,
        }
      : null;

    return {
      agentId: trimmedId,
      extension,
      isLoggedIn,
      state: stName,
      reason: data?.reason || "",
      isBreak: stName === ("NOT_READY" as any) || stName === ("BREAK" as any),
      reasonCode: data?.reasonCode ? parseInt(data.reasonCode, 10) : 0,
      breakReason: data?.breakReason || "",
      since: data?.since || new Date().toISOString(),
      stateStartTime,
      timeInCurrentStateSeconds,
      callerId,
      calledId,
      lastCallDuration: data?.lastCallDuration ? parseInt(data.lastCallDuration, 10) : 0,
      updatedAt: data?.updatedAt || new Date().toISOString(),

      // Appended call status details
      hasActiveCall,
      callStatus,
      isHeld,
      isMuted,
      isConsulting,
      isConference,
      currentDurationSeconds,
      currentDuration,
      ringTime,
      ringTimeISO,
      answerTime,
      answerTimeISO,
      callDetails,
    };
  }

  /**
   * Get agent status by extension
   */
  static async getAgentStatusByExtension(extension: string): Promise<AgentStatusData | null> {
    const trimmedExt = String(extension || "").trim();
    if (!trimmedExt) return null;

    const redis = getRedisClient();
    let agentId: string | null = null;

    if (redis && isRedisAvailable()) {
      try {
        agentId = await redis.get(`${EXT_TO_AGENT}${trimmedExt}`);
      } catch (err: any) {
        console.warn(`[AgentStatusService] Redis get ext_to_agent failed: ${err.message}`);
      }
    }

    if (!agentId) {
      // Check in-memory fallback
      for (const [id, val] of inMemoryFallback.entries()) {
        if (val.extension === trimmedExt) {
          agentId = id;
          break;
        }
      }
    }

    if (!agentId) return null;
    return this.getAgentStatus(agentId);
  }

  /**
   * Get all active agents with live status in a single query
   */
  static async getAllActiveAgents(): Promise<AgentStatusData[]> {
    const redis = getRedisClient();
    const result: AgentStatusData[] = [];

    if (redis && isRedisAvailable()) {
      try {
        const agentIds = await redis.sMembers(ACTIVE_AGENTS_SET);
        if (agentIds && agentIds.length > 0) {
          for (const id of agentIds) {
            const st = await this.getAgentStatus(id);
            result.push(st);
          }
          return result;
        }
      } catch (err: any) {
        console.warn(`[AgentStatusService] Redis sMembers failed: ${err.message}`);
      }
    }

    // Fallback to in-memory map
    for (const [id] of inMemoryFallback.entries()) {
      const st = await this.getAgentStatus(id);
      result.push(st);
    }

    return result;
  }

  /**
   * Batch fetch live agent statuses from Redis in parallel (sub-millisecond at scale).
   * Falls back to `httpFallback` only when Redis is unavailable.
   */
  static async getAgentStatuses(
    agentIds: string[],
    httpFallback?: (agentId: string) => Promise<any>
  ): Promise<Map<string, any>> {
    const uniqueIds = Array.from(
      new Set(agentIds.map((id) => String(id || "").trim()).filter(Boolean))
    );
    const statusMap = new Map<string, any>();
    if (uniqueIds.length === 0) return statusMap;

    if (isRedisAvailable()) {
      const results = await Promise.all(uniqueIds.map((id) => this.getAgentStatus(id)));
      uniqueIds.forEach((id, idx) => {
        statusMap.set(id, results[idx]);
      });
      return statusMap;
    }

    if (httpFallback) {
      const results = await Promise.allSettled(uniqueIds.map((id) => httpFallback(id)));
      uniqueIds.forEach((id, idx) => {
        const res = results[idx];
        statusMap.set(id, res.status === "fulfilled" ? res.value : null);
      });
    }

    return statusMap;
  }

  /**
   * Whether an Avaya/Redis state string represents an active call.
   */
  static isLiveCallState(state?: string): boolean {
    const normalized = String(state || "").toUpperCase().trim();
    return ["RINGING", "ON_CALL", "TALKING", "HELD", "CONSULTING", "CONFERENCE"].includes(normalized);
  }

  /**
   * Whether Avaya/Redis explicitly confirms the agent is NOT on a call (idle, break, or offline).
   */
  static isExplicitlyNotOnCall(avayaData: any): boolean {
    if (!avayaData || avayaData.hasActiveCall === true) return false;
    const normalized = String(avayaData.state || avayaData.data?.state || "").toUpperCase().trim();
    return [
      "READY_FREE",
      "READY",
      "OFFLINE",
      "LOGGED_OUT",
      "NOT_READY",
      "BREAK",
      "COOLDOWN",
      "WORKING_AFTER_CALL",
    ].includes(normalized);
  }

  /**
   * MongoDB filter for recent active calls so stale unclosed Call records never poison live status.
   */
  static getRecentActiveCallFilter(includePending = false) {
    const now = Date.now();
    const fiveMinutesAgo = new Date(now - 5 * 60 * 1000);
    const fourHoursAgo = new Date(now - 4 * 60 * 60 * 1000);
    const preConnectStatuses = includePending
      ? ["Ringing", "Initiated", "Pending"]
      : ["Ringing", "Initiated"];

    return {
      $or: [
        { status: { $in: preConnectStatuses }, createdAt: { $gte: fiveMinutesAgo } },
        { status: "In Call", createdAt: { $gte: fourHoursAgo } },
      ],
    };
  }

  /**
   * Update agent status in Redis
   * Preserves stateStartTime across active call sub-states (hold, consult, conference, unhold)
   */
  static async updateAgentState(
    agentId: string,
    extension: string,
    state: string,
    reason = "",
    callerId = "",
    calledId = "",
    lastCallDuration = 0,
    reasonCode?: number,
    breakReason?: string
  ) {
    const trimmedId = String(agentId || "").trim();
    if (!trimmedId) return;

    const nowMs = Date.now();
    const nowIso = new Date().toISOString();

    const callStates = ["ON_CALL", "TALKING", "HELD", "CONSULTING", "CONFERENCE", "RINGING"];
    const isNowOnCall = callStates.includes(state.toUpperCase());

    const redis = getRedisClient();
    let stateStartTimeVal = String(nowMs);
    let sinceVal = nowIso;

    // Check if agent was already on an active call to preserve the call timer
    const existingMem = inMemoryFallback.get(trimmedId);
    let oldState = existingMem?.state;
    let oldStateStartTime = existingMem?.stateStartTime;
    let oldSince = existingMem?.since;

    if (!oldState && redis && isRedisAvailable()) {
      try {
        const stored = await redis.hGetAll(`${AGENT_PREFIX}${trimmedId}`);
        if (stored && stored.state) {
          oldState = stored.state;
          oldStateStartTime = stored.stateStartTime;
          oldSince = stored.since;
        }
      } catch (e) {}
    }

    // Preserve call start time across hold, consult, conference, unhold transitions
    if (oldState && callStates.includes(oldState.toUpperCase()) && isNowOnCall) {
      if (oldStateStartTime) {
        stateStartTimeVal = String(oldStateStartTime);
      }
      if (oldSince) {
        sinceVal = String(oldSince);
      }
    }

    const upperState = state.toUpperCase();
    const isBreakState = upperState === "NOT_READY" || upperState === "BREAK";
    let existingReasonCode = "0";
    let existingBreakReason = "";
    if (isBreakState) {
      if (existingMem?.reasonCode) existingReasonCode = String(existingMem.reasonCode);
      if (existingMem?.breakReason) existingBreakReason = String(existingMem.breakReason);
      if ((!existingBreakReason || existingReasonCode === "0") && redis && isRedisAvailable()) {
        try {
          const stored = await redis.hGetAll(`${AGENT_PREFIX}${trimmedId}`);
          if (stored?.reasonCode) existingReasonCode = stored.reasonCode;
          if (stored?.breakReason) existingBreakReason = stored.breakReason;
        } catch (e) {}
      }
    }

    const finalReasonCode = reasonCode !== undefined ? String(Math.max(0, reasonCode)) : (isBreakState ? existingReasonCode : "0");
    const finalBreakReason = breakReason !== undefined ? breakReason : (isBreakState ? existingBreakReason : "");

    const fields: Record<string, string> = {
      agentId: trimmedId,
      extension: extension || "",
      state: upperState,
      reason: reason || (isBreakState && finalBreakReason ? finalBreakReason : ""),
      reasonCode: finalReasonCode,
      breakReason: finalBreakReason,
      since: sinceVal,
      stateStartTime: stateStartTimeVal,
      callerId: callerId || "",
      calledId: calledId || "",
      lastCallDuration: String(lastCallDuration || 0),
      updatedAt: nowIso,
    };

    inMemoryFallback.set(trimmedId, fields);

    if (redis && isRedisAvailable()) {
      try {
        await redis.hSet(`${AGENT_PREFIX}${trimmedId}`, fields);

        if (extension) {
          await redis.set(`${EXT_TO_AGENT}${extension}`, trimmedId);
          await redis.set(`telephony:agent_to_ext:${trimmedId}`, extension);
        }

        if (state.toUpperCase() === "OFFLINE" || state.toUpperCase() === "LOGGED_OUT") {
          await redis.sRem(ACTIVE_AGENTS_SET, trimmedId);
        } else {
          await redis.sAdd(ACTIVE_AGENTS_SET, trimmedId);
        }
      } catch (err: any) {
        console.warn(`[AgentStatusService] Redis state update error for ${trimmedId}: ${err.message}`);
      }
    }
  }

  /**
   * Clear an agent's active session and extension mapping in Redis and in-memory fallback on logout.
   */
  static async clearAgentSession(agentId: string, extension?: string): Promise<void> {
    const trimmedId = String(agentId || "").trim();
    const trimmedExt = String(extension || "").trim();

    if (trimmedId) {
      inMemoryFallback.delete(trimmedId);
    }

    const redis = getRedisClient();
    if (redis && isRedisAvailable()) {
      try {
        const ops: Promise<unknown>[] = [];
        if (trimmedId) {
          ops.push(redis.sRem(ACTIVE_AGENTS_SET, trimmedId));
          ops.push(redis.del(`${AGENT_PREFIX}${trimmedId}`));
          ops.push(redis.del(`telephony:agent_to_ext:${trimmedId}`));
        }
        if (trimmedExt) {
          ops.push(redis.del(`${EXT_TO_AGENT}${trimmedExt}`));
        }
        await Promise.all(ops);
      } catch (err: any) {
        console.warn(`[AgentStatusService] Redis clearAgentSession error: ${err.message}`);
      }
    }
  }
}
