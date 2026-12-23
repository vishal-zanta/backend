import axios from "axios";
import crypto from "crypto";
import https from "https";
import { Grievance } from "../grievance/grievance.model.js";
import { Citizen } from "../citizen/citizen.model.js";
import { PomOutboundLog, PomWebhookLog } from "./pom.model.js";
import type { PomWebhookPayload } from "./pom.dto.js";

export interface SendResolvedGrievanceToPomInput {
  _id?: unknown;
  grievanceId: string;
  citizen?: unknown;
  citizenInfo?: {
    mobile?: string;
    preferredLanguage?: string;
  };
}

function resolveIvrLanguage(preferredLanguage?: string): "hi" | "en" {
  const normalized = (preferredLanguage || "").trim().toLowerCase();
  if (normalized === "en" || normalized.startsWith("en")) {
    return "en";
  }
  if (
    normalized === "hi" ||
    normalized.startsWith("hi") ||
    normalized === "हिन्दी" ||
    normalized === "हिंदी"
  ) {
    return "hi";
  }
  return "hi";
}

export class PomService {
  /**
   * Persist an incoming Avaya POM webhook callback.
   */
  static async recordWebhookEvent(payload: PomWebhookPayload) {
    const matchedGrievance = await Grievance.findOne({
      grievanceId: payload.grievanceId,
    })
      .select("_id")
      .lean();

    const record = await PomWebhookLog.create({
      grievanceId: payload.grievanceId,
      grievance: matchedGrievance?._id,
      mobileNumber: payload.mobileNumber,
      callStatus: payload.callStatus,
      dialerResponse: payload.dialerResponse,
    });

    return record;
  }

  /**
   * Fetch all incoming Avaya POM webhook logs associated with a grievance,
   * ordered newest-first.
   */
  static async getWebhookLogsForGrievance(
    grievanceObjectId?: unknown,
    grievanceId?: string
  ) {
    const orConditions: Record<string, unknown>[] = [];
    if (grievanceObjectId) {
      orConditions.push({ grievance: grievanceObjectId });
    }
    if (grievanceId) {
      orConditions.push({ grievanceId });
    }
    if (orConditions.length === 0) {
      return [];
    }

    return PomWebhookLog.find({ $or: orConditions })
      .select("callStatus dialerResponse createdAt")
      .sort({ createdAt: -1 })
      .lean();
  }

  /**
   * Push a resolved grievance's contact to Avaya POM Contact List.
   * Non-throwing: logs outcome to PomOutboundLog so grievance resolution is never blocked.
   */
  static async saveContactToList(
    grievance: SendResolvedGrievanceToPomInput,
    overrideContactListId?: string
  ) {
    const epServerIp = process.env.POM_EP_SERVER_IP?.trim();
    const contactListId = (
      overrideContactListId || process.env.POM_CONTACT_LIST_ID
    )?.trim();
    const username = process.env.POM_USERNAME?.trim();
    const password = process.env.POM_PASSWORD;

    const rawMobile = grievance.citizenInfo?.mobile || "";
    const digits = rawMobile.replace(/\D/g, "");
    const phoneNumber1 = digits.length >= 10 ? digits.slice(-10) : digits;

    let rawPreferredLanguage = grievance.citizenInfo?.preferredLanguage;
    if (!rawPreferredLanguage && grievance.citizen) {
      const citizenId =
        typeof grievance.citizen === "object" &&
        grievance.citizen !== null &&
        "_id" in grievance.citizen
          ? (grievance.citizen as any)._id
          : grievance.citizen;
      const citizenDoc = await Citizen.findById(citizenId)
        .select("preferredLanguage")
        .lean();
      rawPreferredLanguage = citizenDoc?.preferredLanguage;
    }

    const ivrLanguage = resolveIvrLanguage(rawPreferredLanguage);

    if (!epServerIp || !contactListId || !username || !password) {
      const missingMsg =
        "POM configuration incomplete (POM_EP_SERVER_IP, POM_CONTACT_LIST_ID, POM_USERNAME, POM_PASSWORD)";
      console.warn(`[POM] Skipping contact upload for ${grievance.grievanceId}: ${missingMsg}`);
      await PomOutboundLog.create({
        grievanceId: grievance.grievanceId,
        grievance: grievance._id as any,
        contactListId,
        phoneNumber1,
        ivrLanguage,
        status: "SKIPPED",
        errorMessage: missingMsg,
      }).catch((err) =>
        console.error("[POM] Failed to write SKIPPED outbound log:", err)
      );
      return null;
    }

    if (!phoneNumber1) {
      const noPhoneMsg = "Citizen mobile number is missing";
      console.warn(`[POM] Skipping contact upload for ${grievance.grievanceId}: ${noPhoneMsg}`);
      await PomOutboundLog.create({
        grievanceId: grievance.grievanceId,
        grievance: grievance._id as any,
        contactListId,
        ivrLanguage,
        status: "SKIPPED",
        errorMessage: noPhoneMsg,
      }).catch((err) =>
        console.error("[POM] Failed to write SKIPPED outbound log:", err)
      );
      return null;
    }

    // Avaya POM requires userContactID to be unique on every request.
    const userContactID = `${grievance.grievanceId}_${Date.now()}_${crypto
      .randomBytes(3)
      .toString("hex")}`;

    const url = `https://${epServerIp}/VP_POM_Service/v4/contactlists/${encodeURIComponent(
      contactListId
    )}/contacts?autoAssignToCampaign=true`;

    const requestBody = {
      userContactID,
      phoneNumber1,
      customAttributeList: [
        {
          attributeName: "ticketNumber",
          attributeValue: grievance.grievanceId,
        },
        {
          attributeName: "userContactID",
          attributeValue: userContactID,
        },
        {
          attributeName: "phoneNumber1",
          attributeValue: phoneNumber1,
        },
        {
          attributeName: "ivrLanguage",
          attributeValue: ivrLanguage,
        },
      ],
      updateExistingContact: true,
    };

    const rejectUnauthorized =
      process.env.POM_SSL_REJECT_UNAUTHORIZED === "true";

    try {
      const response = await axios.post(url, requestBody, {
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "rest",
        },
        auth: {
          username,
          password,
        },
        httpsAgent: new https.Agent({ rejectUnauthorized }),
        timeout: 15000,
      });

      await PomOutboundLog.create({
        grievanceId: grievance.grievanceId,
        grievance: grievance._id as any,
        contactListId,
        userContactID,
        phoneNumber1,
        ivrLanguage,
        status: "SUCCESS",
        response: response.data,
      }).catch((err) =>
        console.error("[POM] Failed to write SUCCESS outbound log:", err)
      );

      return response.data;
    } catch (error: any) {
      const errorMessage =
        error?.response?.data?.message ||
        (error?.response?.data
          ? JSON.stringify(error.response.data)
          : error?.message) ||
        "Unknown POM API error";

      console.error(
        `[POM] Failed to upload contact for ${grievance.grievanceId}:`,
        errorMessage
      );

      await PomOutboundLog.create({
        grievanceId: grievance.grievanceId,
        grievance: grievance._id as any,
        contactListId,
        userContactID,
        phoneNumber1,
        ivrLanguage,
        status: "FAILED",
        response: error?.response?.data,
        errorMessage,
      }).catch((err) =>
        console.error("[POM] Failed to write FAILED outbound log:", err)
      );

      return null;
    }
  }
}
