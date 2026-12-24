
import jwt from "jsonwebtoken";
import config from "../../config/index.js";

import { StatusCodes } from "http-status-codes";
import { ApiError } from "../../middlewares/errorHandler.js";
import { User, type IUser } from "../users/user.model.js";
import { AgentStatusService } from "../avaya/agentStatus.service.js";
import { AvayaService } from "../avaya/avaya.service.js";
import { ActivityService } from "../activity/activity.service.js";

const JWT_EXPIRES_IN = "1d";

export interface ExtensionAvailabilityResult {
  extension: string;
  available: boolean;
  inUse: boolean;
  reason: string;
  inUseBy: {
    userId?: string;
    cceId?: string;
    name?: string;
    userCode?: string;
    agentId?: string;
    state?: string;
    source: "CRM" | "AVAYA" | "REDIS";
  } | null;
}

const EXTENSION_IN_USE_PATTERN =
  /already.*(in\s*use|logged\s*in|used|occupied|active)|in\s*use\s*by\s*another|station.*(busy|in\s*use)|extension.*(busy|in\s*use)/i;

function isExtensionInUseError(message: string): boolean {
  return EXTENSION_IN_USE_PATTERN.test(message);
}

/**
 * Check in real-time whether a telephony extension is currently in use by another
 * active CRM user (Redis/DB) or logged-in Avaya agent.
 */
export async function checkExtensionAvailability(
  extension: string,
  currentUserId?: string
): Promise<ExtensionAvailabilityResult> {
  const trimmedExt = String(extension || "").trim();
  if (!trimmedExt) {
    throw new ApiError({
      status: StatusCodes.BAD_REQUEST,
      message: "Extension number is required",
    });
  }

  // 1. Check Redis / in-memory AgentStatusService mapping for this extension
  const liveExtStatus = await AgentStatusService.getAgentStatusByExtension(trimmedExt);
  if (
    liveExtStatus &&
    liveExtStatus.agentId &&
    liveExtStatus.state !== "OFFLINE"
  ) {
    const mappedUser = await User.findOne({
      "cceConfig.agentId": liveExtStatus.agentId,
      status: "ACTIVE",
    })
      .select("_id name userCode cceConfig")
      .lean();

    const mappedUserId = mappedUser?._id?.toString();
    if (!mappedUserId || mappedUserId !== currentUserId) {
      // Confirm with Avaya if possible, or trust active Redis session if Avaya is unreachable
      let avayaConfirmedActive = true;
      try {
        const avayaStatus = await AvayaService.getAgentStatus(liveExtStatus.agentId, {
          timeout: 3000,
        });
        const avayaState = String(avayaStatus?.state || "").toUpperCase();
        if (
          avayaStatus?.isLoggedIn === false ||
          avayaState === "LOGGED_OUT" ||
          avayaState === "OFFLINE"
        ) {
          avayaConfirmedActive = false;
        }
      } catch {
        // Avaya unreachable; rely on CRM Redis state if user is actively online
        if (mappedUserId) {
          const activity = await ActivityService.getUserActivity(mappedUserId);
          avayaConfirmedActive = activity.isOnline;
        }
      }

      if (avayaConfirmedActive) {
        return {
          extension: trimmedExt,
          available: false,
          inUse: true,
          reason: `Extension ${trimmedExt} is already in use by ${mappedUser?.name || liveExtStatus.agentId}`,
          inUseBy: {
            userId: mappedUserId,
            cceId: mappedUserId,
            name: mappedUser?.name,
            userCode: mappedUser?.userCode,
            agentId: liveExtStatus.agentId,
            state: liveExtStatus.state,
            source: "REDIS",
          },
        };
      }
    }
  }

  // 2. Check active CRM users currently holding this extension in DB
  const usersWithExt = await User.find({
    "cceConfig.extension": trimmedExt,
    status: "ACTIVE",
    ...(currentUserId ? { _id: { $ne: currentUserId } } : {}),
  })
    .select("_id name userCode cceConfig")
    .lean();

  for (const otherUser of usersWithExt) {
    const otherUserId = otherUser._id.toString();

    // 2a. Check live CRM browser presence
    const activity = await ActivityService.getUserActivity(otherUserId);
    if (activity.isOnline) {
      return {
        extension: trimmedExt,
        available: false,
        inUse: true,
        reason: `Extension ${trimmedExt} is already in use by ${otherUser.name}`,
        inUseBy: {
          userId: otherUserId,
          cceId: otherUserId,
          name: otherUser.name,
          userCode: otherUser.userCode,
          agentId: otherUser.cceConfig?.agentId,
          state: activity.screenState,
          source: "CRM",
        },
      };
    }

    // 2b. Check Avaya live status for that user's agentId even if browser pulse expired
    if (otherUser.cceConfig?.agentId) {
      try {
        const avayaStatus = await AvayaService.getAgentStatus(
          otherUser.cceConfig.agentId,
          { timeout: 3000 }
        );
        const avayaState = String(avayaStatus?.state || "").toUpperCase();
        const isLoggedInOnSameExt =
          avayaStatus?.isLoggedIn === true &&
          avayaState !== "LOGGED_OUT" &&
          avayaState !== "OFFLINE" &&
          (!avayaStatus?.extension || String(avayaStatus.extension).trim() === trimmedExt);

        if (isLoggedInOnSameExt) {
          return {
            extension: trimmedExt,
            available: false,
            inUse: true,
            reason: `Extension ${trimmedExt} is already logged in on Avaya by ${otherUser.name}`,
            inUseBy: {
              userId: otherUserId,
              cceId: otherUserId,
              name: otherUser.name,
              userCode: otherUser.userCode,
              agentId: otherUser.cceConfig.agentId,
              state: avayaState || "LOGGED_IN",
              source: "AVAYA",
            },
          };
        }
      } catch {
        // Avaya unavailable or agent not logged in; treat as offline
      }
    }
  }

  // 3. Check Avaya PBX directly for this extension
  try {
    const extStatus = await AvayaService.getExtensionStatus(trimmedExt, {
      timeout: 3000,
    });
    if (extStatus?.inUse === true || extStatus?.isLoggedIn === true) {
      const avayaAgentId = extStatus?.agentId ? String(extStatus.agentId).trim() : undefined;
      const mappedUser = avayaAgentId
        ? await User.findOne({
            "cceConfig.agentId": avayaAgentId,
            status: "ACTIVE",
          })
            .select("_id name userCode cceConfig")
            .lean()
        : null;

      const mappedUserId = mappedUser?._id?.toString();
      if (!mappedUserId || mappedUserId !== currentUserId) {
        return {
          extension: trimmedExt,
          available: false,
          inUse: true,
          reason: `Extension ${trimmedExt} is already in use on Avaya by ${mappedUser?.name || avayaAgentId || "another agent"}`,
          inUseBy: {
            userId: mappedUserId,
            cceId: mappedUserId,
            name: mappedUser?.name,
            userCode: mappedUser?.userCode,
            agentId: avayaAgentId,
            state: extStatus?.state || "LOGGED_IN",
            source: "AVAYA",
          },
        };
      }
    }
  } catch {
    // Avaya bridge unreachable; rely on Redis/DB checks above
  }

  return {
    extension: trimmedExt,
    available: true,
    inUse: false,
    reason: `Extension ${trimmedExt} is available`,
    inUseBy: null,
  };
}

/**
 * Check whether an extension reported as in-use is actually occupied by the same CCE agent
 * (for example, after an ungraceful disconnect without calling logout).
 */
async function isExtensionOccupiedBySameAgent(
  agentId: string,
  extension: string
): Promise<boolean> {
  try {
    const avayaStatus = await AvayaService.getAgentStatus(agentId, {
      timeout: 3000,
    });
    const avayaState = String(avayaStatus?.state || "").toUpperCase();
    if (
      avayaStatus?.isLoggedIn === true &&
      avayaState !== "LOGGED_OUT" &&
      avayaState !== "OFFLINE" &&
      (!avayaStatus?.extension || String(avayaStatus.extension).trim() === extension)
    ) {
      return true;
    }
  } catch {
    // Fall back to Redis extension-to-agent mapping if Avaya status lookup fails
  }

  const liveExtStatus = await AgentStatusService.getAgentStatusByExtension(extension);
  return !!(
    liveExtStatus &&
    liveExtStatus.agentId === agentId &&
    liveExtStatus.state !== "OFFLINE"
  );
}

/**
 * Handle CCE extension assignment & Avaya login during CRM login.
 * - Blocks login (409) if the extension is already used by another active user/agent.
 * - Allows login if the extension is already occupied by the same CCE agent.
 * - Allows CRM login if Avaya PBX/softphone is unavailable or unregistered.
 * - Persists the login extension onto user.cceConfig.extension (clearing stale offline holders).
 */
export async function handleCceExtensionOnLogin(
  user: IUser,
  extensionInput?: string
): Promise<{
  extension: string | null;
  avayaConnected: boolean;
  avayaMessage?: string;
}> {
  const providedExt = extensionInput?.trim() || "";
  const effectiveExtension = providedExt || user.cceConfig?.extension?.trim() || "";

  if (!user.cceConfig?.agentId || !effectiveExtension) {
    return {
      extension: effectiveExtension || null,
      avayaConnected: false,
    };
  }

  const availability = await checkExtensionAvailability(
    effectiveExtension,
    user._id.toString()
  );

  if (!availability.available) {
    throw new ApiError({
      status: StatusCodes.CONFLICT,
      message: availability.reason,
    });
  }

  let avayaConnected = false;
  let avayaMessage: string | undefined;
  const webhookUrl =
    process.env.AVAYA_WEBHOOK_URL ||
    "https://portal-backend.lumirex.tech/api/v1/telephony/webhook";

  try {
    await AvayaService.agentLogin(
      user.cceConfig.agentId,
      effectiveExtension,
      user.cceConfig.password || "123456"
    );
    await AvayaService.monitorExtensions([effectiveExtension], webhookUrl);
    avayaConnected = true;
  } catch (e: any) {
    const errMsg =
      e?.response?.data?.message ||
      e?.response?.data?.error ||
      e?.message ||
      "Avaya login or monitor failed";

    if (isExtensionInUseError(errMsg)) {
      const sameAgent = await isExtensionOccupiedBySameAgent(
        user.cceConfig.agentId,
        effectiveExtension
      );

      if (sameAgent) {
        try {
          await AvayaService.monitorExtensions([effectiveExtension], webhookUrl);
        } catch {
          // Monitor may already be active for this extension
        }
        avayaConnected = true;
      } else {
        throw new ApiError({
          status: StatusCodes.CONFLICT,
          message: `Extension ${effectiveExtension} is already in use by another agent`,
        });
      }
    } else {
      console.error("Avaya login or monitor failed (allowing CRM login):", errMsg);
      avayaMessage = errMsg;
    }
  }

  // Reassign extension cleanly by clearing it from any offline user who previously held it
  if (providedExt) {
    await User.updateMany(
      { _id: { $ne: user._id }, "cceConfig.extension": effectiveExtension },
      { $unset: { "cceConfig.extension": "" } }
    );
    user.cceConfig.extension = effectiveExtension;
  }

  return {
    extension: effectiveExtension,
    avayaConnected,
    ...(avayaMessage ? { avayaMessage } : {}),
  };
}




/**
 * Generate a signed JWT for the given payload.
 * Uses config values if present, falls back to environment variables.
 */
export function generateJwtToken(payload: Record<string, any>): string {
  const secret =
    // common config shapes handled
    (config as any).jwtSecret ||
    (config as any).jwt?.secret ||
    process.env.JWT_SECRET;

  const expiresIn = JWT_EXPIRES_IN;

  if (!secret) {
    throw new ApiError({
      status: StatusCodes.INTERNAL_SERVER_ERROR,
      message: "JWT secret not configured",
    });
  }

  return jwt.sign(payload, secret as string, { expiresIn });
}
