import { Request, Response } from 'express';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import ApiResponse from '../../utils/apiResponse.js';
import { ApiError } from '../../middlewares/errorHandler.js';
import { AvayaService } from './avaya.service.js';
import { Call } from '../call/call.model.js';
import { Grievance } from '../grievance/grievance.model.js';
import { buildLast10MobileFilter, extractLast10Digits, resolveCitizenByMobile } from '../citizen/citizenLookup.helper.js';
import '../address/address.model.js';
import { User } from '../users/user.model.js';
import { TimelineService } from '../timeline/timeline.service.js';
import { timelineTemplates } from '../timeline/timeline.template.js';
import { getIO } from '../../config/socket.js';
import mongoose from 'mongoose';
import clog from '../../utils/customLog.js';
import { ActivityService } from '../activity/activity.service.js';
import { AgentStatusService } from './agentStatus.service.js';
import { Break } from '../breaks/break.model.js';
import { resolveBreakReason } from '../breaks/break.constants.js';

const WFO_RECORDING_BASE_URL =
  process.env.WFO_RECORDING_BASE_URL ||
  'https://10.144.30.55/Ultra/DynaAsp/vCRMQuery.aspx';

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function formatIstTimestamp(date: Date): string {
  const parts = istFormatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function buildWfoRecordingUrl(startTime: Date, endTime: Date, ucid: string): string {
  const sTime = formatIstTimestamp(new Date(startTime.getTime() - 30_000));
  const eTime = formatIstTimestamp(new Date(endTime.getTime() + 30_000));
  return `${WFO_RECORDING_BASE_URL}?sTime=${encodeURIComponent(sTime)}&eTime=${encodeURIComponent(eTime)}&switchcallid=${encodeURIComponent(ucid)}&world=etm`;
}

export class AvayaController {

  /**
   * Helper to emit socket events once.
   * Passing an array of rooms to io.to([...]) ensures Socket.io automatically deduplicates
   * sockets across rooms, so a client connected to both user room and extension room receives the event only ONCE.
   */
  public static emitSocketEvent(eventName: string, data: any, userId?: string, extension?: string) {
    try {
      const io = getIO();
      const rooms: string[] = [];
      if (userId) rooms.push(userId.toString());
      if (extension) {
        const extStr = String(extension).trim();
        rooms.push(`extension:${extStr}`);
        rooms.push(extStr);
      }

      if (rooms.length === 0) {
        clog.warn(`[Socket] emitSocketEvent called with no target room for "${eventName}"`);
        return;
      }

      // Count connected sockets in target rooms for logging
      let totalRecipients = 0;
      rooms.forEach((r) => {
        totalRecipients += io.sockets?.adapter?.rooms?.get(r)?.size || 0;
      });

      clog.info(`[Socket] Broadcasting "${eventName}" across cluster`, {
        targetRooms: rooms,
        localSocketsFound: totalRecipients,
        event: data?.event || eventName,
        extension: extension || data?.extension
      });

      io.to(rooms).emit(eventName, data);
    } catch (e: any) {
      clog.warn(`[Socket] Socket emission failed for "${eventName}":`, e?.message);
    }
  }

  /**
   * Process incoming telephony event (invoked by both BullMQ Worker and Webhook endpoint)
   * Updates database, sends socket notifications, and syncs live Redis agent state table.
   */
  public static async processTelephonyEvent(body: any): Promise<any> {
    const { event, extension, callerId, calledId, durationSeconds, timestamp, ucid } = body || {};
    const eventTime = timestamp || new Date().toISOString();
    const cleanUcid = ucid ? String(ucid).trim() : '';

    if (!event || !extension) {
      return { success: false, message: 'event and extension are required' };
    }

    const extStr = String(extension).trim();
    const normalizedEvent = String(event).toUpperCase().trim();

    // Find agent by extension (string match)
    const agent = await User.findOne({ 'cceConfig.extension': extStr }).lean();
    const agentId = agent?.cceConfig?.agentId || extStr;

    const emitEvent = (eventName: string, data: any) => {
      AvayaController.emitSocketEvent(eventName, data, agent?._id?.toString(), extStr);
    };

    const cleanCaller = extractLast10Digits(callerId);
    const cleanCalled = extractLast10Digits(calledId);
    const isOutbound = String(callerId || '').trim() === extStr;
    const citizenPhoneRaw = isOutbound ? (calledId || callerId) : (callerId || calledId);
    const cleanCitizenNumber = extractLast10Digits(citizenPhoneRaw);

    // 1. RINGING / ALERTING / OFFERED
    if (normalizedEvent === 'RINGING' || normalizedEvent === 'ALERTING' || normalizedEvent === 'OFFERED') {
      await AgentStatusService.updateAgentState(
        agentId,
        extStr,
        'RINGING',
        '',
        cleanCaller || callerId,
        cleanCalled || calledId
      );

      const { citizen, citizenName } = await resolveCitizenByMobile(citizenPhoneRaw, {
        populateAddress: true,
      });
      const recentGrievances = cleanCitizenNumber
        ? await Grievance.find({ 'citizenInfo.mobile': buildLast10MobileFilter(cleanCitizenNumber) })
            .select('grievanceId status priority classification createdAt')
            .sort({ createdAt: -1 }).limit(5).lean()
        : [];

      const callId = `CALL-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;
      const callDoc = await Call.create({
        callId,
        ...(cleanUcid ? { ucid: cleanUcid } : {}),
        agent: agent?._id,
        callType: isOutbound ? 'Outbound' : 'Inbound',
        citizenMobile: cleanCitizenNumber || citizenPhoneRaw,
        complaintId: recentGrievances[0]?._id,
        complaintIdString: recentGrievances[0]?.grievanceId,
        status: 'Ringing',
        disposition: 'Call Ringing',
        duration: '0s',
        recordingDuration: '0s'
      });

      const payload = {
        event: 'RINGING', callId: callDoc.callId, ucid: callDoc.ucid || cleanUcid || undefined, extension: extStr, callerId, calledId, timestamp: eventTime,
        citizenName,
        screenPop: { callerMobile: cleanCitizenNumber || citizenPhoneRaw, isRegisteredCitizen: !!citizen, citizenName, citizen, recentGrievances }
      };
      emitEvent('call:ringing', payload);
      return { success: true, message: 'RINGING event processed', data: payload };
    }

    // 2. ANSWERED / TALKING / ESTABLISHED / CONNECTED
    if (normalizedEvent === 'ANSWERED' || normalizedEvent === 'TALKING' || normalizedEvent === 'ESTABLISHED' || normalizedEvent === 'CONNECTED') {
      await AgentStatusService.updateAgentState(
        agentId,
        extStr,
        'ON_CALL',
        '',
        cleanCaller || callerId,
        cleanCalled || calledId
      );

      let callDoc = null;
      if (agent?._id) {
        callDoc = await Call.findOne({
          agent: agent._id,
          status: { $in: ['Ringing', 'Initiated', 'Pending', 'In Call'] }
        }).sort({ createdAt: -1 });
      }

      // Only search by mobile if no agent was found for this extension
      if (!agent?._id && !callDoc && (cleanCaller || cleanCalled || callerId || calledId)) {
        callDoc = await Call.findOne({
          citizenMobile: { $in: [cleanCaller, cleanCalled, callerId, calledId].filter(Boolean) },
          status: { $in: ['Ringing', 'Initiated', 'Pending', 'In Call'] }
        }).sort({ createdAt: -1 });
      }

      if (callDoc) {
        callDoc.status = 'In Call';
        callDoc.disposition = 'Call answered';
        if (cleanUcid && !callDoc.ucid) {
          callDoc.ucid = cleanUcid;
        }
        await callDoc.save();
      }

      const { citizenName } = await resolveCitizenByMobile(citizenPhoneRaw);
      const payload = { event: 'ANSWERED', callId: callDoc?.callId, ucid: callDoc?.ucid || cleanUcid || undefined, extension: extStr, callerId, calledId, citizenName, timestamp: eventTime, agentStatus: 'In Call' };
      emitEvent('call:answered', payload);
      return { success: true, message: `${normalizedEvent} event processed as ANSWERED`, data: payload };
    }

    // 3. DROPPED / DISCONNECTED / IDLE / HANGUP
    if (normalizedEvent === 'DROPPED' || normalizedEvent === 'DISCONNECTED' || normalizedEvent === 'IDLE' || normalizedEvent === 'HANGUP') {
      const durSec = durationSeconds || 0;
      const duration = `${durSec}s`;
      let callDoc = null;

      // Update agent state to COOLDOWN / AFTER_CALL_WORK in Redis (no forced auto-optin)
      await AgentStatusService.updateAgentState(
        agentId,
        extStr,
        'COOLDOWN',
        'AFTER_CALL_WORK',
        '',
        '',
        durSec
      );

      // Scope call completion strictly to this agent's own call.
      if (agent?._id) {
        callDoc = await Call.findOne({
          agent: agent._id,
          status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
        }).sort({ createdAt: -1 });
      }

      // Only search by mobile if no agent was found for this extension
      if (!agent?._id && !callDoc && (cleanCaller || cleanCalled || callerId || calledId)) {
        callDoc = await Call.findOne({
          citizenMobile: { $in: [cleanCaller, cleanCalled, callerId, calledId].filter(Boolean) },
          status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
        }).sort({ createdAt: -1 });
      }

      if (callDoc) {
        callDoc.status = 'Completed';
        callDoc.disposition = 'Call ended';
        callDoc.duration = duration;
        callDoc.recordingDuration = duration;
        if (cleanUcid && !callDoc.ucid) {
          callDoc.ucid = cleanUcid;
        }
        const effectiveUcid = callDoc.ucid || cleanUcid;
        if (effectiveUcid) {
          const parsedEnd = timestamp ? new Date(timestamp) : new Date();
          const endTime = Number.isNaN(parsedEnd.getTime()) ? new Date() : parsedEnd;
          const startTime = callDoc.createdAt ? new Date(callDoc.createdAt) : new Date(endTime.getTime() - durSec * 1000);
          callDoc.recordingUrl = buildWfoRecordingUrl(startTime, endTime, effectiveUcid);
        }
        await callDoc.save();
      }

      const payload = { event: 'DROPPED', callId: callDoc?.callId, ucid: callDoc?.ucid || cleanUcid || undefined, extension: extStr, callerId, calledId, durationSeconds: durSec, timestamp: eventTime, agentStatus: 'COOLDOWN' };
      emitEvent('call:dropped', payload);
      return { success: true, message: `${normalizedEvent} event processed as DROPPED`, data: payload };
    }

    // 4. HELD / HOLD
    if (normalizedEvent === 'HELD' || normalizedEvent === 'HOLD') {
      await AgentStatusService.updateAgentState(agentId, extStr, 'HELD', '', callerId, calledId);
      const payload = { event: 'HELD', extension: extStr, callerId, calledId, timestamp: eventTime, agentStatus: 'On Hold' };
      emitEvent('call:hold', payload);
      return { success: true, message: 'HELD event processed', data: payload };
    }

    // 5. UNHELD / RETRIEVED
    if (normalizedEvent === 'UNHELD' || normalizedEvent === 'RETRIEVED') {
      await AgentStatusService.updateAgentState(agentId, extStr, 'ON_CALL', '', callerId, calledId);
      const payload = { event: 'UNHELD', extension: extStr, callerId, calledId, timestamp: eventTime, agentStatus: 'In Call' };
      emitEvent('call:unhold', payload);
      return { success: true, message: 'UNHELD event processed', data: payload };
    }

    // 6. READY / AGENT_READY / READY_FREE — Cooldown finished on Avaya PBX (or agent pressed Ready)
    if (normalizedEvent === 'READY' || normalizedEvent === 'AGENT_READY' || normalizedEvent === 'READY_FREE') {
      await AgentStatusService.updateAgentState(agentId, extStr, 'READY_FREE', 'AVAYA_READY', '', '', 0, 0, '');
      const payload = { event: 'READY_FREE', extension: extStr, agentId, agentStatus: 'READY_FREE', isBreak: false, reasonCode: 0, breakReason: '', timestamp: eventTime };
      emitEvent('call:ready', payload);
      emitEvent('agent:ready', payload);
      return { success: true, message: 'Agent automatically transitioned to READY_FREE from Avaya PBX', data: payload };
    }

    // 7. NOT_READY / BREAK — Agent went on Break / AUX on Avaya PBX
    if (normalizedEvent === 'NOT_READY' || normalizedEvent === 'BREAK') {
      const liveStatus = await AgentStatusService.getAgentStatus(agentId);
      const resolved = resolveBreakReason(
        body?.reasonCode ?? liveStatus?.reasonCode,
        body?.breakReason ?? body?.reason ?? liveStatus?.breakReason
      );
      await AgentStatusService.updateAgentState(
        agentId,
        extStr,
        'NOT_READY',
        resolved.breakReason || 'NOT_READY',
        '',
        '',
        0,
        resolved.reasonCode,
        resolved.breakReason
      );
      const payload = {
        event: 'NOT_READY',
        extension: extStr,
        agentId,
        agentStatus: 'ON_BREAK',
        isBreak: true,
        reasonCode: resolved.reasonCode,
        breakReason: resolved.breakReason,
        timestamp: eventTime
      };
      emitEvent('agent:break', payload);
      return { success: true, message: 'Agent transitioned to NOT_READY/BREAK', data: payload };
    }

    // Generic fallback: emit event so frontend is always notified of custom PBX events
    const genericPayload = { event: normalizedEvent, extension: extStr, callerId, calledId, timestamp: eventTime };
    emitEvent(`call:${normalizedEvent.toLowerCase()}`, genericPayload);
    return { success: true, message: `Event ${event} acknowledged and emitted as call:${normalizedEvent.toLowerCase()}` };
  }

  /**
   * Webhook Receiver — backward compatible HTTP endpoint for PBX events
   */
  static handleWebhook = asyncHandler(async (req: Request, res: Response) => {
    clog.info("avaya webhook received", req.body);
    const result = await AvayaController.processTelephonyEvent(req.body);
    const statusCode = result?.success === false ? 400 : 200;
    return res.status(statusCode).json(result);
  });

  /**
   * Sub-millisecond lookup of live agent status directly from Redis table
   * GET /api/v1/telephony/agent/:agentId/live-status
   */
  static getAgentLiveStatus = asyncHandler(async (req: Request, res: Response) => {
    const agentId = String(req.params.agentId || '');
    const status = await AgentStatusService.getAgentStatus(agentId);
    return res.status(200).json({ success: true, data: status });
  });

  /**
   * Instant lookup of all active agents live statuses
   * GET /api/v1/telephony/agents/live-status
   */
  static getAllAgentsLiveStatus = asyncHandler(async (_req: Request, res: Response) => {
    const agents = await AgentStatusService.getAllActiveAgents();
    return res.status(200).json({ success: true, total: agents.length, data: agents });
  });

  /**
   * Make Outbound Call (Click-to-Call)
   * Body: { clientNumber, grievanceId? }
   */
  static makeCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    const { clientNumber, grievanceId } = req.body;

    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });
    if (!clientNumber) throw new ApiError({ status: 400, message: 'clientNumber is required' });

    const data = await AvayaService.makeCall(extension, clientNumber);
    const avayaUcid = (data && typeof data === 'object' && data.ucid) ? String(data.ucid).trim() : '';

    const complaintObjectId = (grievanceId && mongoose.isValidObjectId(grievanceId)) ? grievanceId : undefined;

    const callId = `CALL-${new Date().getFullYear()}-${Math.floor(10000 + Math.random() * 90000)}`;
    const callDoc = await Call.create({
      callId,
      ...(avayaUcid ? { ucid: avayaUcid } : {}),
      agent: user.id || user._id, callType: 'Outbound',
      citizenMobile: clientNumber, complaintIdString: grievanceId, complaintId: complaintObjectId,
      status: 'Initiated', disposition: 'Call placed', duration: '0s', recordingDuration: '0s'
    });

    if (complaintObjectId) {
      await TimelineService.logEvent({
        grievanceId: complaintObjectId, type: 'CALL_OUTBOUND',
        actor: { id: user.id || user._id, name: user.name, role: user.roles?.[0]?.level || 'Agent' },
        metadata: timelineTemplates.CALL_OUTBOUND(clientNumber),
      });
    }

    // Emit socket event for the initiated outbound call
    const payload = {
      event: 'INITIATED',
      callId: callDoc.callId,
      ucid: callDoc.ucid,
      extension: String(extension).trim(),
      callerId: String(extension).trim(),
      calledId: clientNumber,
      timestamp: new Date().toISOString(),
      agentStatus: 'Dialing',
      call: callDoc
    };
    AvayaController.emitSocketEvent('call:initiated', payload, (user.id || user._id)?.toString(), String(extension).trim());

    return new ApiResponse({ res, status: 200, data: { avaya: data, call: callDoc }, message: 'Call initiated successfully' });
  });

  /**
   * Pickup / Answer Incoming Call
   * Body: {} (no body needed, uses agent's configured extension)
   */
  static pickupCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;

    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const avayaData = await AvayaService.answerCall(extension);

    const callDoc = await Call.findOne({
      agent: user.id || user._id, status: { $in: ['Ringing', 'Initiated', 'Pending'] }
    }).sort({ createdAt: -1 });

    if (callDoc) {
      callDoc.status = 'In Call';
      callDoc.disposition = 'Call answered';
      await callDoc.save();
    }

    const payload = { event: 'ANSWERED', callId: callDoc?.callId, extension, timestamp: new Date().toISOString(), agentStatus: 'In Call' };
    AvayaController.emitSocketEvent('call:answered', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data: { call: callDoc, avaya: avayaData }, message: 'Call picked up successfully' });
  });

  /**
   * Hold Call
   * Body: {}
   */
  static holdCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.holdCall(extension);

    const callDoc = await Call.findOne({
      agent: user.id || user._id,
      status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
    }).sort({ createdAt: -1 });

    if (callDoc) {
      callDoc.disposition = 'On Hold';
      await callDoc.save();
    }

    const payload = { event: 'HELD', callId: callDoc?.callId, extension, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:hold', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data, message: 'Call placed on hold successfully' });
  });

  /**
   * Unhold / Retrieve Call
   * Body: {}
   */
  static unholdCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.unholdCall(extension);

    const callDoc = await Call.findOne({
      agent: user.id || user._id,
      status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
    }).sort({ createdAt: -1 });

    if (callDoc) {
      callDoc.disposition = 'Call answered';
      await callDoc.save();
    }

    const payload = { event: 'UNHELD', callId: callDoc?.callId, extension, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:unhold', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data, message: 'Call retrieved from hold successfully' });
  });

  /**
   * Mute Call
   * Body: {}
   */
  static muteCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.muteCall(extension);

    const payload = { event: 'MUTED', extension, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:mute', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data, message: 'Call muted successfully' });
  });

  /**
   * Unmute Call
   * Body: {}
   */
  static unmuteCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.unmuteCall(extension);

    const payload = { event: 'UNMUTED', extension, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:unmute', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data, message: 'Call unmuted successfully' });
  });

  /**
   * Drop / Hangup Call
   * Body: {}
   */
  static dropCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.dropCall(extension);
    const avayaUcid = (data && typeof data === 'object' && data.ucid) ? String(data.ucid).trim() : '';

    const callDoc = await Call.findOne({
      agent: user.id || user._id,
      status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
    }).sort({ createdAt: -1 });

    let durationSeconds = 0;
    if (callDoc) {
      const endTime = new Date();
      const startTime = callDoc.createdAt ? new Date(callDoc.createdAt) : endTime;
      durationSeconds = Math.max(0, Math.floor((endTime.getTime() - startTime.getTime()) / 1000));
      callDoc.status = 'Completed';
      callDoc.disposition = 'Call dropped';
      callDoc.duration = `${durationSeconds}s`;
      callDoc.recordingDuration = `${durationSeconds}s`;
      if (avayaUcid && !callDoc.ucid) {
        callDoc.ucid = avayaUcid;
      }
      const effectiveUcid = callDoc.ucid || avayaUcid;
      if (effectiveUcid) {
        callDoc.recordingUrl = buildWfoRecordingUrl(startTime, endTime, effectiveUcid);
      }
      await callDoc.save();
    }

    const payload = {
      event: 'DROPPED',
      callId: callDoc?.callId,
      ucid: callDoc?.ucid || avayaUcid || undefined,
      extension,
      durationSeconds,
      timestamp: new Date().toISOString(),
      agentStatus: 'Available'
    };
    AvayaController.emitSocketEvent('call:dropped', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data: { call: callDoc, avaya: data }, message: 'Call dropped successfully' });
  });

  /**
   * Transfer Call
   * Blind transfer: Body { targetUserId } -> translates targetUserId to target extension and transfers
   * Complete attended transfer: Body {} (no targetUserId) -> completes transfer after consultation
   */
  static transferCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const targetUserId = req.body.targetUserId || req.body.userId;
    let destination: string | undefined = undefined;

    if (targetUserId) {
      if (!mongoose.isValidObjectId(targetUserId)) {
        throw new ApiError({ status: 400, message: 'Invalid targetUserId' });
      }
      const targetUser = await User.findById(targetUserId).select('name userCode cceConfig');
      if (!targetUser || !targetUser.cceConfig?.extension) {
        throw new ApiError({ status: 400, message: 'Selected target user does not have a telephony extension configured' });
      }
      destination = targetUser.cceConfig.extension;
    }

    const data = await AvayaService.transferCall(extension, destination);

    const callDoc = await Call.findOne({
      agent: user.id || user._id,
      status: { $in: ['In Call', 'Ringing', 'Initiated', 'Pending'] }
    }).sort({ createdAt: -1 });

    if (callDoc) {
      callDoc.disposition = destination ? `Transferred to ${destination}` : 'Attended transfer completed';
      await callDoc.save();
    }

    const payload = {
      event: 'TRANSFERRED',
      callId: callDoc?.callId,
      extension,
      destination,
      timestamp: new Date().toISOString()
    };
    AvayaController.emitSocketEvent('call:transferred', payload, (user.id || user._id)?.toString(), extension);
    if (targetUserId && destination) {
      AvayaController.emitSocketEvent('call:transferred', payload, targetUserId.toString(), destination);
    }

    return new ApiResponse({
      res,
      status: 200,
      data,
      message: destination ? `Call transferred to extension ${destination} successfully` : 'Attended transfer completed successfully'
    });
  });

  /**
   * Consultation Call (Put customer on hold & consult supervisor/cce)
   * Body: { targetUserId }
   */
  static consultCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const targetUserId = req.body.targetUserId || req.body.userId;
    if (!targetUserId) {
      throw new ApiError({ status: 400, message: 'targetUserId is required for consultation call' });
    }
    if (!mongoose.isValidObjectId(targetUserId)) {
      throw new ApiError({ status: 400, message: 'Invalid targetUserId' });
    }

    const targetUser = await User.findById(targetUserId).select('name userCode cceConfig');
    if (!targetUser || !targetUser.cceConfig?.extension) {
      throw new ApiError({ status: 400, message: 'Selected target user does not have a telephony extension configured' });
    }

    const destination = targetUser.cceConfig.extension;
    const data = await AvayaService.consultCall(extension, destination);

    const payload = {
      event: 'CONSULTING',
      extension,
      destination,
      targetUser: { id: targetUser._id, name: targetUser.name, userCode: targetUser.userCode, extension: destination },
      timestamp: new Date().toISOString()
    };
    AvayaController.emitSocketEvent('call:consulting', payload, (user.id || user._id)?.toString(), extension);
    AvayaController.emitSocketEvent('call:consulting', payload, targetUserId.toString(), destination);

    return new ApiResponse({
      res,
      status: 200,
      data,
      message: `Consultation call initiated to ${targetUser.name} (${destination})`
    });
  });

  /**
   * Cancel Consultation Call (Drop consult & return to customer)
   * Body: {}
   */
  static cancelConsultCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.cancelConsultCall(extension);

    const payload = { event: 'CONSULT_CANCELLED', extension, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:consult_cancelled', payload, (user.id || user._id)?.toString(), extension);

    return new ApiResponse({ res, status: 200, data, message: 'Consultation call cancelled successfully' });
  });

  /**
   * Conference Call (Merge ongoing consult into 3-way conference OR add party)
   * Body: { targetUserId? }
   */
  static conferenceCall = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;
    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const targetUserId = req.body.targetUserId || req.body.userId;
    let destination: string | undefined = undefined;

    if (targetUserId) {
      if (!mongoose.isValidObjectId(targetUserId)) {
        throw new ApiError({ status: 400, message: 'Invalid targetUserId' });
      }
      const targetUser = await User.findById(targetUserId).select('name userCode cceConfig');
      if (!targetUser || !targetUser.cceConfig?.extension) {
        throw new ApiError({ status: 400, message: 'Selected target user does not have a telephony extension configured' });
      }
      destination = targetUser.cceConfig.extension;
    }

    const data = await AvayaService.conferenceCall(extension, destination);

    const payload = { event: 'CONFERENCE_STARTED', extension, destination, timestamp: new Date().toISOString() };
    AvayaController.emitSocketEvent('call:conference', payload, (user.id || user._id)?.toString(), extension);
    if (targetUserId && destination) {
      AvayaController.emitSocketEvent('call:conference', payload, targetUserId.toString(), destination);
    }

    return new ApiResponse({ res, status: 200, data, message: 'Conference call initiated successfully' });
  });

  /**
   * Get Available Transfer & Consult Targets
   * Lists parent supervisor, other supervisors, and fellow CCE agents who:
   * 1. Have a valid telephony extension and agentId
   * 2. Are actively logged in (lastLogin within 24h and not logged out)
   * 3. Are NOT on break (isBreak is false)
   * 4. Are NOT currently busy on another active call
   * 5. Are in READY_FREE state in Avaya
   */
  static getTransferTargets = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const currentUserId = (user.id || user._id).toString();

    // 1. Fetch current user to identify their parent supervisor
    const currentUser = await User.findById(currentUserId)
      .select('supervisor roles')
      .lean();

    const parentSupervisorId = currentUser?.supervisor?.toString();

    // 2. Find agents with recent ongoing calls in MongoDB (bounded by recency)
    const activeCalls = await Call.find(AgentStatusService.getRecentActiveCallFilter()).select('agent').lean();

    const busyAgentIds = new Set(
      activeCalls.map((c: any) => c.agent?.toString()).filter(Boolean)
    );

    // 3. Query active users who:
    // - Have an extension and agentId configured
    // - Are not on break (isBreak: false)
    // - Logged in within the last 24 hours
    // - Have NOT logged out since last login (adminLogout < lastLogin)
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const candidateUsers = await User.find({
      _id: { $ne: currentUserId },
      status: 'ACTIVE',
      'cceConfig.extension': { $exists: true, $nin: ['', null] },
      'cceConfig.agentId': { $exists: true, $nin: ['', null] },
      isBreak: { $ne: true },
      lastLogin: { $exists: true, $ne: null, $gte: twentyFourHoursAgo },
      $or: [
        { adminLogout: { $exists: false } },
        { adminLogout: null },
        { $expr: { $gt: ['$lastLogin', '$adminLogout'] } }
      ]
    })
      .select('name userCode email phone roles supervisor cceConfig isBreak lastLogin adminLogout')
      .populate('roles', 'designationEnglish level')
      .populate('supervisor', 'name userCode')
      .lean();

    let io: any = null;
    try {
      io = getIO();
    } catch (e) {}

    // Filter out users on break, logged out, or offline in parallel
    const preFiltered = candidateUsers.filter((u) => {
      if (u.isBreak) return false;
      if (u.adminLogout && u.lastLogin && new Date(u.adminLogout).getTime() >= new Date(u.lastLogin).getTime()) {
        return false;
      }
      return true;
    });

    const activityResults = await Promise.all(
      preFiltered.map(async (u) => {
        const uId = u._id.toString();
        const isSocketConnected = io ? (io.sockets?.adapter?.rooms?.get(uId)?.size ?? 0) > 0 : false;
        let isRedisOnline = false;
        try {
          const activity = await ActivityService.getUserActivity(uId);
          isRedisOnline = !!activity?.isOnline;
        } catch (e) {}
        return isSocketConnected || isRedisOnline;
      })
    );

    const eligibleCandidates: Array<{ user: any; isLiveOnline: boolean }> = [];
    preFiltered.forEach((u, idx) => {
      const isLiveOnline = activityResults[idx];
      if (req.query.onlineOnly === 'true' && !isLiveOnline) {
        return;
      }
      eligibleCandidates.push({ user: u, isLiveOnline });
    });

    // Check real-time Avaya state via Redis (sub-millisecond, HTTP fallback if Redis down)
    const targetAgentIds = eligibleCandidates
      .map(({ user: candUser }) => candUser.cceConfig?.agentId)
      .filter(Boolean) as string[];

    const avayaStatusMap = await AgentStatusService.getAgentStatuses(targetAgentIds, (agentId) =>
      AvayaService.getAgentStatus(agentId, { timeout: 2000 })
    );

    let parentSupervisor: any = null;
    const supervisors: any[] = [];
    const cces: any[] = [];
    const all: any[] = [];

    for (let i = 0; i < eligibleCandidates.length; i++) {
      const { user: u, isLiveOnline } = eligibleCandidates[i];
      const uId = u._id.toString();
      const agentId = u.cceConfig?.agentId;
      const avayaStatus = agentId ? avayaStatusMap.get(agentId) || null : null;

      const avayaState = avayaStatus?.state || avayaStatus?.data?.state;
      const isLoggedIn = avayaStatus?.isLoggedIn ?? avayaStatus?.data?.isLoggedIn;
      const hasActiveCall = avayaStatus?.hasActiveCall ?? avayaStatus?.data?.hasActiveCall ?? false;

      // Only show agents whose Avaya status is READY_FREE/READY and not on an active call
      if (
        (avayaState !== 'READY_FREE' && avayaState !== 'READY') ||
        isLoggedIn === false ||
        hasActiveCall
      ) {
        continue;
      }

      // Secondary guard: if Avaya status wasn't explicit, respect recent MongoDB active call
      if (!avayaStatus && busyAgentIds.has(uId)) {
        continue;
      }
      const isSuper = (u.roles as any[])?.some(
        (r: any) => r.level?.toLowerCase() === 'supervisor' || r.designationEnglish?.toLowerCase().includes('supervisor')
      );
      const isCCE = (u.roles as any[])?.some(
        (r: any) => r.level?.toLowerCase() === 'cce' || r.designationEnglish?.toLowerCase().includes('cce')
      );
      const isParent = parentSupervisorId ? uId === parentSupervisorId : false;

      const userSummary = {
        _id: u._id,
        name: u.name,
        userCode: u.userCode,
        email: u.email,
        phone: u.phone,
        extension: u.cceConfig?.extension,
        agentId: u.cceConfig?.agentId,
        status: 'AVAILABLE',
        avayaStatus,
        isBreak: false,
        isOnline: isLiveOnline,
        isSupervisor: isSuper,
        isCCE: isCCE,
        isParentSupervisor: isParent,
        roleName: (u.roles as any[])?.[0]?.designationEnglish || (u.roles as any[])?.[0]?.level || 'Agent',
        lastLogin: u.lastLogin
      };

      all.push(userSummary);

      if (isParent) {
        parentSupervisor = userSummary;
      } else if (isSuper) {
        supervisors.push(userSummary);
      } else {
        cces.push(userSummary);
      }
    }

    return new ApiResponse({
      res,
      status: 200,
      data: {
        parentSupervisor,
        supervisors,
        cces,
        all
      },
      message: 'Available logged-in transfer targets fetched successfully'
    });
  });

  /**
   * Get Agent Status — checks Avaya, if not logged in auto-connects (like login flow)
   */
  static getAgentStatus = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const { agentId, extension, password } = user?.cceConfig || {};

    if (!agentId || !extension) {
      throw new ApiError({ status: 400, message: 'CCE config (agentId, extension) is not configured for this user' });
    }

    let avayaStatus: any = null;
    try {
      avayaStatus = await AvayaService.getAgentStatus(agentId);
    } catch (e: any) {
      avayaStatus = { isLoggedIn: false, state: 'UNKNOWN', error: e?.message };
    }

    let reconnected = false;
    if (!avayaStatus?.isLoggedIn || avayaStatus?.state === 'LOGGED_OUT' || avayaStatus?.state === 'OFFLINE') {
      try {
        await AvayaService.agentLogin(agentId, extension, password || '123456');
        const webhookUrl = process.env.AVAYA_WEBHOOK_URL || 'https://backend.bugslayer.in/api/v1/telephony/webhook';
        await AvayaService.monitorExtensions([extension], webhookUrl);
        
        // Query Avaya directly to verify whether the softphone was actually available and logged in
        const freshStatus = await AvayaService.getAgentStatus(agentId);
        if (freshStatus?.isLoggedIn && freshStatus?.state !== 'LOGGED_OUT' && freshStatus?.state !== 'OFFLINE') {
          avayaStatus = freshStatus;
          reconnected = true;
        } else {
          // Softphone is not registered/available on Avaya PBX
          avayaStatus = {
            isLoggedIn: false,
            state: 'LOGGED_OUT',
            agentId,
            extension,
            message: 'Station/Softphone is not registered on Avaya PBX'
          };
          reconnected = false;
        }
      } catch (e: any) {
        // PBX or softphone unavailable
        avayaStatus = {
          isLoggedIn: false,
          state: 'LOGGED_OUT',
          agentId,
          extension,
          message: 'Softphone is not available or Avaya rejected login'
        };
        reconnected = false;
      }
    }

    const activeCall = await Call.findOne({
      agent: user.id || user._id,
      ...AgentStatusService.getRecentActiveCallFilter(true)
    }).sort({ createdAt: -1 }).lean();

    const avayaState = String(avayaStatus?.state || avayaStatus?.data?.state || '').toUpperCase().trim();
    const isOnBreak = Boolean(user.isBreak || avayaStatus?.isBreak || avayaState === 'NOT_READY' || avayaState === 'BREAK');

    const activeBreak = isOnBreak
      ? await Break.findOne({ user: user.id || user._id, endTime: { $exists: false } }).sort({ startTime: -1 }).lean()
      : null;

    const resolvedBreak = isOnBreak
      ? resolveBreakReason(
          avayaStatus?.reasonCode || activeBreak?.reasonCode,
          avayaStatus?.breakReason || activeBreak?.breakReason
        )
      : { reasonCode: 0, breakReason: '' };

    let unifiedStatus = 'OFFLINE';
    const avayaIdleOrOffline = AgentStatusService.isExplicitlyNotOnCall(avayaStatus);

    if (!avayaStatus?.isLoggedIn || avayaState === 'LOGGED_OUT' || avayaState === 'OFFLINE' || avayaState === 'UNKNOWN') {
      unifiedStatus = 'OFFLINE';
    } else if (isOnBreak) {
      unifiedStatus = 'ON_BREAK';
    } else if (avayaState === 'RINGING' || (!avayaIdleOrOffline && activeCall?.status === 'Ringing')) {
      unifiedStatus = 'RINGING';
    } else if (AgentStatusService.isLiveCallState(avayaState) || (!avayaIdleOrOffline && activeCall?.status === 'In Call')) {
      unifiedStatus = 'IN_CALL';
    } else if (avayaState === 'COOLDOWN' || avayaState === 'WORKING_AFTER_CALL') {
      unifiedStatus = 'COOLDOWN';
    } else if (avayaState === 'READY' || avayaState === 'READY_FREE') {
      unifiedStatus = 'AVAILABLE';
    } else {
      unifiedStatus = avayaState || 'OFFLINE';
    }

    return new ApiResponse({
      res, status: 200,
      data: {
        agentId,
        extension,
        isBreak: isOnBreak,
        reasonCode: isOnBreak ? resolvedBreak.reasonCode : 0,
        breakReason: isOnBreak ? resolvedBreak.breakReason : '',
        breakInfo: {
          isBreak: isOnBreak,
          reasonCode: isOnBreak ? resolvedBreak.reasonCode : 0,
          breakReason: isOnBreak ? resolvedBreak.breakReason : '',
          startTime: activeBreak?.startTime || null
        },
        unifiedStatus,
        avayaStatus,
        activeCall,
        reconnected
      },
      message: reconnected ? 'Agent was disconnected, auto-reconnected to Avaya' : 'Agent status fetched successfully'
    });
  });

  /**
   * Manually set current agent to READY state on Avaya PBX (exits cooldown / break immediately)
   * POST /api/v1/telephony/agent/ready
   */
  static setAgentReady = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const userId = user?.id || user?._id;
    const agentId = user?.cceConfig?.agentId;
    const extension = user?.cceConfig?.extension || '';

    if (!agentId) {
      throw new ApiError({ status: 400, message: 'CCE agentId is not configured for this user' });
    }

    const avayaData = await AvayaService.setAgentBreak(agentId, false);

    // Close any active break record and clear user.isBreak flag so DB stays in sync with Avaya READY
    if (userId) {
      await Break.updateMany(
        { user: userId, endTime: { $exists: false } },
        { $set: { endTime: new Date() } }
      );
      await User.findByIdAndUpdate(userId, { $set: { isBreak: false } });
    }

    await AgentStatusService.updateAgentState(
      agentId,
      String(extension).trim(),
      'READY_FREE',
      'MANUAL_READY',
      '',
      '',
      0,
      0,
      ''
    );

    const payload = {
      event: 'READY_FREE',
      extension: String(extension).trim(),
      agentId,
      agentStatus: 'READY_FREE',
      isBreak: false,
      reasonCode: 0,
      breakReason: '',
      timestamp: new Date().toISOString()
    };
    AvayaController.emitSocketEvent('call:ready', payload, userId?.toString(), String(extension).trim());
    AvayaController.emitSocketEvent('agent:ready', payload, userId?.toString(), String(extension).trim());

    return new ApiResponse({
      res,
      status: 200,
      data: {
        agentId,
        extension,
        state: 'READY_FREE',
        unifiedStatus: 'AVAILABLE',
        isBreak: false,
        reasonCode: 0,
        breakReason: '',
        avaya: avayaData
      },
      message: 'Agent manually set to READY state successfully'
    });
  });

  /**
   * Get Active Call Details for current agent's extension
   */
  static getActiveCallDetails = asyncHandler(async (req: Request, res: Response) => {
    const user = req.user as any;
    const extension = user?.cceConfig?.extension;

    if (!extension) throw new ApiError({ status: 400, message: 'CCE extension is not configured for this user' });

    const data = await AvayaService.getActiveCallDetails(extension);
    const extStr = String(extension).trim();

    if (data && typeof data === 'object') {
      const target =
        data.data && typeof data.data === 'object' && !Array.isArray(data.data)
          ? data.data
          : data;

      const candidates = [
        target.callerId,
        target.calledId,
        target.remoteNumber,
        target.phoneNumber,
        target.citizenMobile,
        target.ani,
        target.dnis,
        target.callingNumber,
        target.calledNumber,
        target.otherParty,
        target.partyNumber,
      ];

      let citizenPhoneRaw = candidates.find((val) => {
        if (!val) return false;
        const trimmed = String(val).trim();
        return trimmed !== extStr && extractLast10Digits(trimmed).length >= 10;
      });

      if (!citizenPhoneRaw) {
        const liveStatus = await AgentStatusService.getAgentStatusByExtension(extStr);
        const fallbackCandidates = [liveStatus?.callerId, liveStatus?.calledId];
        citizenPhoneRaw = fallbackCandidates.find((val) => {
          if (!val) return false;
          const trimmed = String(val).trim();
          return trimmed !== extStr && extractLast10Digits(trimmed).length >= 10;
        });
      }

      const { citizenName, citizen } = await resolveCitizenByMobile(citizenPhoneRaw);
      target.citizenName = citizenName;
      if (citizen) {
        target.citizen = citizen;
      }
    }

    return new ApiResponse({ res, status: 200, data, message: 'Active call details fetched successfully' });
  });

  /**
   * Get Call History from Avaya
   */
  static getCallHistory = asyncHandler(async (req: Request, res: Response) => {
    const data = await AvayaService.getCallHistory();
    return new ApiResponse({ res, status: 200, data, message: 'Call history fetched successfully' });
  });
}
