import { Service } from '../services/service.model.js';
import { Grievance, IAttachment } from "./grievance.model.js";
import { Email } from "../email/email.model.js";
import { StorageService } from "../../libs/storage.lib.js";
import { getNextSequenceValue } from "../../utils/counter.model.js";
import { State } from "country-state-city";
import { ObjectId } from "mongoose";
import { TimelineService } from "../timeline/timeline.service.js";
import { User } from "../users/user.model.js";
import { timelineTemplates } from "../timeline/timeline.template.js";
import { FieldVisit } from "../fieldVisit/fieldVisit.model.js";
import { Citizen } from "../citizen/citizen.model.js";
import { WorkflowLevel } from "../workflowLevel/workflowLevel.model.js";
import { OfficerTagging } from "../officerTagging/officerTagging.model.js";
import { NotificationService } from "../notifications/notification.service.js";
import { SmsService } from "../sms/sms.service.js";
import { SlaConfig } from "../slaConfig/slaConfig.model.js";
import { GrievanceAnalyticLog } from "./grievanceAnalyticLog.model.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import { StatusCodes } from "http-status-codes";
import moment from "moment";

// Helper to determine the Attachment schema 'type' from mimetype
const getAttachmentType = (mimetype: string): "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT" => {
  if (mimetype.startsWith("image/")) return "IMAGE";
  if (mimetype.startsWith("video/")) return "VIDEO";
  if (mimetype.startsWith("audio/")) return "AUDIO";
  return "DOCUMENT";
};

// Helper to get official state code from state name
const getStateCode = (stateName?: string): string => {
  if (!stateName) return "BR"; 
  const upperInput = stateName.toUpperCase().trim();
  if (upperInput === "BIHAR") return "BR";
  const indianStates = State.getStatesOfCountry("IN");
  const match = indianStates.find(s => s.name.toUpperCase() === upperInput);
  return match ? match.isoCode : upperInput.substring(0, 2);
};

export class GrievanceService {
  /**
   * Fast calculation of SLA deadline at assignment time to persist in MongoDB.
   * Eliminates the need for real-time document looping in queries.
   */
  static async calculateSlaDeadline(
    serviceId: any,
    officerId: any,
    baseDate: Date = new Date()
  ): Promise<{ deadline: Date; slaHours: number }> {
    let slaHours = 48; // default fallback 48 hours

    try {
      if (serviceId && officerId) {
        const [user, slaConfig, serviceDoc] = await Promise.all([
          User.findById(officerId).select('roles').lean(),
          SlaConfig.findOne({ service: serviceId, active: true }).lean(),
          Service.findById(serviceId).select('sla').lean(),
        ]);

        const userRoles = (user?.roles || []).map((r: any) => (r._id || r).toString());

        if (slaConfig && slaConfig.escalations && slaConfig.escalations.length > 0) {
          const roleSla = slaConfig.escalations.find((e: any) =>
            userRoles.includes(e.role?.toString())
          );
          if (roleSla && roleSla.slaHours > 0) {
            slaHours = roleSla.slaHours;
          }
        } else if (serviceDoc && serviceDoc.sla > 0) {
          slaHours = serviceDoc.sla;
        }
      }
    } catch (e: any) {
      console.warn('[calculateSlaDeadline] error fetching SLA config, using fallback:', e?.message);
    }

    const deadline = new Date(baseDate.getTime() + slaHours * 60 * 60 * 1000);
    return { deadline, slaHours };
  }

  /**
   * Determine the best officer to assign to a grievance based on workflow levels,
   * tagged sub-services, and wards (round-robin).
   */
  static async autoAssignOfficer(serviceId: string, location: any): Promise<string | null> {
    try {
      const serviceDoc = await Service.findById(serviceId);
      if (!serviceDoc || !serviceDoc.department) return null;
      const departmentId = serviceDoc.department;

      const workflowDoc = await WorkflowLevel.findOne({ department: departmentId, active: true });
      if (!workflowDoc || !workflowDoc.levels || workflowDoc.levels.length === 0) return null;
      
      const sortedLevels = workflowDoc.levels.sort((a, b) => a.order - b.order);

      for (const level of sortedLevels) {
        const roleId = level.role;
        
        const eligibleUsers = await User.find({ roles: roleId, status: 'ACTIVE' }).select('_id');
        const userIds = eligibleUsers.map(u => u._id);

        if (userIds.length === 0) continue;

        const tagQuery: any = {
          officer: { $in: userIds },
          services: serviceId,
          active: true
        };
        
        const locationConditions = [];
        if (location?.district) locationConditions.push({ districts: location.district });
        if (location?.block) locationConditions.push({ blocks: location.block });
        if (location?.panchayat) locationConditions.push({ panchayats: location.panchayat });
        if (location?.urbanPanchayat) locationConditions.push({ urbanPanchayats: location.urbanPanchayat });
        if (location?.ward) locationConditions.push({ wards: location.ward });

        if (locationConditions.length > 0) {
          tagQuery.$or = locationConditions;
        }
        
        const eligibleTags = await OfficerTagging.find(tagQuery).select('officer');
        
        if (eligibleTags.length === 0) continue;

        const officerIds = [...new Set(eligibleTags.map(t => t.officer.toString()))].sort();
        
        const lastGrievanceQuery: any = {
          "classification.service": serviceId,
          assignedOfficer: { $in: eligibleTags.map(t => t.officer) }
        };
        
        if (location?.district) lastGrievanceQuery["location.district"] = location.district;
        if (location?.block) lastGrievanceQuery["location.block"] = location.block;
        if (location?.panchayat) lastGrievanceQuery["location.panchayat"] = location.panchayat;
        if (location?.urbanPanchayat) lastGrievanceQuery["location.urbanPanchayat"] = location.urbanPanchayat;
        if (location?.ward) lastGrievanceQuery["location.ward"] = location.ward;
        
        const lastGrievance = await Grievance.findOne(lastGrievanceQuery)
          .sort({ createdAt: -1 })
          .select('assignedOfficer');
          
        let assignedOfficerId = officerIds[0];
        
        if (lastGrievance && lastGrievance.assignedOfficer) {
          const lastOfficerId = lastGrievance.assignedOfficer.toString();
          const lastIndex = officerIds.indexOf(lastOfficerId);
          if (lastIndex !== -1) {
            const nextIndex = (lastIndex + 1) % officerIds.length;
            assignedOfficerId = officerIds[nextIndex];
          }
        }
        
        return assignedOfficerId;
      }
      
      return null;
    } catch (assignError) {
      console.error("Auto-assign error:", assignError);
      return null;
    }
  }

  /**
   * Core logic for creating a Grievance with files.
   */
  static async createGrievance(payload: {
    citizen?: any;
    classification: any;
    evidence?: any;
    impact?: any;
    communication?: any;
    location?: any;
    address?: any;
    citizenInfo: any;
    files?: Express.Multer.File[];
    createdBy?: ObjectId;
    sourceApiKey?: ObjectId;
    channel?: any;
    emailId?: string;
  }) {
    const { citizen, classification, evidence, impact, communication, location, address, citizenInfo, files, createdBy, sourceApiKey, channel, emailId } = payload;

    // console.log("createdby ",createdBy)
    // Handle File Uploads
    const attachments: IAttachment[] = [];
    if (files && Array.isArray(files)) {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const ext = file.originalname.split('.').pop() || "bin";
        // Create a strictly unique key by appending the loop index
        const folderId = citizen?._id ? citizen._id.toString() : "agent-created";
        const key = `grievances/${folderId}/${Date.now()}-${i}-${Math.floor(Math.random() * 10000)}.${ext}`;
        
        const url = await StorageService.uploadFile(key, file.buffer, file.mimetype);
        
        attachments.push({
          type: getAttachmentType(file.mimetype),
          fileName: file.originalname,
          url,
          uploadedAt: new Date(),
        });
      }
    }

    if (attachments.length > 0) {
      evidence.attachments = attachments;
    }

    const stateName = citizenInfo?.address?.state;
    const stateCode = getStateCode(stateName);
    const year = new Date().getFullYear();
    const seq = await getNextSequenceValue(`grievance_${year}`);
    const seqString = String(seq).padStart(6, "0");
    const grievanceId = `${stateCode}-${year}-${seqString}`;

    // Merge citizenInfo (body + profile)
    const finalCitizenInfo = {
      ...(citizenInfo || {}),
      mobile: citizen?.mobile || citizenInfo?.mobile, // Mandatory from profile or body
    };
    
    if (!finalCitizenInfo.mobile) {
      throw new Error("Mobile number is required in citizenInfo when creating on behalf of a citizen.");
    }
    
    if (citizen?.fullName && !finalCitizenInfo.fullName) finalCitizenInfo.fullName = citizen.fullName;
    if (citizen?.email && !finalCitizenInfo.email) finalCitizenInfo.email = citizen.email;
    if (citizen?.preferredLanguage && !finalCitizenInfo.preferredLanguage) finalCitizenInfo.preferredLanguage = citizen.preferredLanguage;

    const isCreatedByCitizen = !createdBy && !sourceApiKey;

    const isRepeated = await GrievanceService.checkIsRepeatedGrievance(
      citizen?._id,
      finalCitizenInfo.mobile,
      classification
    );

    const payloadToCreate: any = {
      citizenInfo: finalCitizenInfo,
      classification,
      evidence,
      impact,
      communication,
      grievanceId,
      location,
      address,
      status: isCreatedByCitizen ? "PENDING" : "OPEN",
      isRepeated,
      createdBy,
      sourceApiKey,
      channel
    };
    

    if (citizen && citizen._id) {
      payloadToCreate.citizen = citizen._id;
      
      // Update Citizen profile with the latest citizenInfo mapped data
      const updatePayload: any = {};
      if (finalCitizenInfo.fullName) updatePayload.fullName = finalCitizenInfo.fullName;
      if (finalCitizenInfo.alternateMobile) updatePayload.alternateMobile = finalCitizenInfo.alternateMobile;
      if (finalCitizenInfo.email) updatePayload.email = finalCitizenInfo.email;
      if (finalCitizenInfo.preferredLanguage) updatePayload.preferredLanguage = finalCitizenInfo.preferredLanguage;
      if (finalCitizenInfo.address) updatePayload.address = finalCitizenInfo.address;
      
      if (Object.keys(updatePayload).length > 0) {
        await Citizen.findByIdAndUpdate(citizen._id, { $set: updatePayload });
      }
    }


    // Auto Assignment Logic
    const serviceId = classification?.service;
    let autoAssignFailed = false;
    if (serviceId && !isCreatedByCitizen) {
      const assignedOfficerId = await GrievanceService.autoAssignOfficer(serviceId, location);
      if (assignedOfficerId) {
        const assignedTime = new Date();
        payloadToCreate.assignedOfficer = assignedOfficerId;
        payloadToCreate.assignedAt = assignedTime;
        payloadToCreate.slaStartDate = assignedTime;
        payloadToCreate.status = "IN_PROGRESS";
        const { deadline } = await GrievanceService.calculateSlaDeadline(
          serviceId,
          assignedOfficerId,
          assignedTime
        );
        payloadToCreate.slaDeadline = deadline;
        payloadToCreate.slaEndDate = deadline;
      } else {
        autoAssignFailed = true;
      }
    }

    const newGrievance = await Grievance.create(payloadToCreate);

    if (citizen && citizen._id && citizenInfo?.address) {
      await Citizen.findByIdAndUpdate(citizen._id, { address: citizenInfo.address }).catch(e => console.error("Failed to update citizen address", e));
    }
    if (autoAssignFailed) {
      // Tagging Gap Alert if no officer found for this subservice and ward
      const locStr = location?.block || location?.ward || location?.district;
      NotificationService.notifyTaggingGap(serviceId, locStr, newGrievance._id, newGrievance.grievanceId).catch(e => console.error(e));
    }

    const officer:any = await User.findById(createdBy).populate("roles").lean();

    let actorId = createdBy || citizen?._id;
    let actorName = officer?.name || citizen?.fullName || citizenInfo?.name || "Citizen";
    let actorRole = officer?.roles?.[0]?.level || "CITIZEN";
    let descriptionRole = officer?.roles?.[0]?.level || "CITIZEN";

    if (sourceApiKey) {
      const { ApiKey } = await import("../apiKey/apiKey.model.js");
      const apiKeyDoc = await ApiKey.findById(sourceApiKey).lean();
      if (apiKeyDoc) {
        actorId = apiKeyDoc._id as any;
        actorName = apiKeyDoc.name;
        actorRole = "API_KEY";
        descriptionRole = `API: ${apiKeyDoc.name}`;
      }
    }

    await TimelineService.logEvent({
      grievanceId: newGrievance._id,
      type:"COMPLAINT_REGISTERED",
      actor:{
        id: actorId,
        name: actorName,
        role: actorRole,
      },
      metadata: timelineTemplates.COMPLAINT_REGISTERED(newGrievance.grievanceId, descriptionRole)
    });

    // Notify CCE of new complaint creation
    NotificationService.notifyNewComplaint(newGrievance._id, newGrievance.grievanceId).catch(e => console.error(e));

    // Send Grievance Registration SMS to Citizen
    if (finalCitizenInfo?.mobile) {
      SmsService.sendGrievanceRegistered(finalCitizenInfo.mobile, newGrievance.grievanceId).catch(e =>
        console.error("[Grievance Service] SMS error for citizen registration:", e?.message)
      );
    }

    if (newGrievance.assignedOfficer) {
      const assignedUser: any = await User.findById(newGrievance.assignedOfficer).populate("roles").lean();
      if (assignedUser) {
        await TimelineService.logEvent({
          grievanceId: newGrievance._id,
          type: "ASSIGNED",
          actor: {
            id: actorId,
            name: actorRole === "API_KEY" ? actorName : (officer?.name || "SYSTEM"),
            role: actorRole === "API_KEY" ? actorRole : (officer?.roles?.[0]?.level || "SYSTEM"),
          },
          metadata: timelineTemplates.ASSIGNED(assignedUser?.roles?.[0]?.level || "Officer", assignedUser.name)
        });

        await TimelineService.logEvent({
          grievanceId: newGrievance._id,
          type: "STATUS_CHANGE",
          actor: {
            id: actorId,
            name: actorRole === "API_KEY" ? actorName : (officer?.name || "SYSTEM"),
            role: actorRole === "API_KEY" ? actorRole : (officer?.roles?.[0]?.level || "SYSTEM"),
          },
          metadata: timelineTemplates.STATUS_CHANGE("OPEN", "IN_PROGRESS")
        });
        
        // Notify officer of assignment
        NotificationService.notifyOfficerAssignment(
          newGrievance.assignedOfficer, 
          newGrievance._id, 
          newGrievance.grievanceId
        ).catch(e => console.error(e));

        // Send Grievance Assignment SMS to Citizen
        if (finalCitizenInfo?.mobile) {
          SmsService.sendGrievanceAssigned(finalCitizenInfo.mobile, newGrievance.grievanceId).catch(e =>
            console.error("[Grievance Service] SMS error for citizen assign:", e?.message)
          );
        }

        // Send Officer Task Assignment SMS to Officer
        if (assignedUser.phone) {
          const deadlineDate = newGrievance.slaDeadline ? new Date(newGrievance.slaDeadline) : moment().add(48, "hours").toDate();
          const slaDeadline = moment(deadlineDate).format("DD-MM-YYYY hh:mm A");
          SmsService.sendOfficerTaskAssigned(assignedUser.phone, newGrievance.grievanceId, slaDeadline).catch(e =>
            console.error("[Grievance Service] SMS error for officer assign:", e?.message)
          );
        }
      }
    }

    // Handle Field Visit Auto-Generation
    if (classification?.service) {
      const serviceDocSLA = await Service.findById(classification.service);
      if (serviceDocSLA && serviceDocSLA.fieldVisit) {
        const visitSeq = await getNextSequenceValue(`visit_${year}`);
        const visitSeqString = String(visitSeq).padStart(4, "0");
        const visitId = `FV-${year}-${visitSeqString}`;
        
        await FieldVisit.create({
          visitId,
          grievance: newGrievance._id,
          status: 'PENDING'
        });
      }
    }

    
    // If created from an Email, link it and mark as CONVERTED
    if (emailId) {
      await Email.findByIdAndUpdate(
         emailId ,
        { 
          status: 'CONVERTED', 
          grievance: newGrievance._id,
          complaintId: newGrievance.grievanceId
        }
      );
    }

    return newGrievance;

  }

  /**
   * Approve a PENDING citizen grievance (by CCE/Supervisor/Admin) and auto-assign
   * it to an eligible officer using workflow levels & officer tagging.
   */
  static async approveAndAutoAssignGrievance(
    grievanceObjectId: string,
    actorUserId?: string,
    remarks?: string
  ) {
    const grievance = await Grievance.findById(grievanceObjectId);
    if (!grievance) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Grievance not found.",
      });
    }

    if (grievance.status !== "PENDING") {
      throw new ApiError({
        status: StatusCodes.BAD_REQUEST,
        message: `Only PENDING grievances can be approved. Current status is ${grievance.status}.`,
      });
    }

    const serviceId = grievance.classification?.service?.toString();
    const location = grievance.location;
    const assignedOfficerId = serviceId
      ? await GrievanceService.autoAssignOfficer(serviceId, location)
      : null;

    const actorUser: any = actorUserId
      ? await User.findById(actorUserId).populate("roles").lean()
      : null;
    const actorId = (actorUser?._id || actorUserId) as any;
    const actorName = actorUser?.name || "SYSTEM";
    const actorRole = actorUser?.roles?.[0]?.level || "SYSTEM";

    const updatePayload: any = {};

    if (assignedOfficerId) {
      const assignedTime = new Date();
      const { deadline } = await GrievanceService.calculateSlaDeadline(
        serviceId,
        assignedOfficerId,
        assignedTime
      );
      updatePayload.assignedOfficer = assignedOfficerId;
      updatePayload.assignedAt = assignedTime;
      updatePayload.slaStartDate = assignedTime;
      updatePayload.slaDeadline = deadline;
      updatePayload.slaEndDate = deadline;
      updatePayload.status = "IN_PROGRESS";
    } else {
      updatePayload.status = "OPEN";
    }

    const updatedGrievance = await Grievance.findByIdAndUpdate(
      grievanceObjectId,
      { $set: updatePayload },
      { new: true, runValidators: true }
    );

    if (!updatedGrievance) {
      throw new ApiError({
        status: StatusCodes.NOT_FOUND,
        message: "Grievance not found.",
      });
    }

    await TimelineService.logEvent({
      grievanceId: updatedGrievance._id as any,
      type: "STATUS_CHANGE" as any,
      actor: {
        id: actorId,
        name: actorName,
        role: actorRole,
      },
      metadata: timelineTemplates.STATUS_CHANGE("PENDING", updatedGrievance.status || "OPEN"),
    });

    if (remarks) {
      await TimelineService.logEvent({
        grievanceId: updatedGrievance._id as any,
        type: "REMARK_ADDED" as any,
        actor: {
          id: actorId,
          name: actorName,
          role: actorRole,
        },
        metadata: timelineTemplates.REMARK_ADDED(remarks),
      });
    }

    if (assignedOfficerId) {
      if (actorId) {
        await GrievanceAnalyticLog.create({
          grievance: updatedGrievance._id,
          action: "ASSIGNED",
          actionBy: actorId,
          assignedTo: assignedOfficerId,
          metadata: {
            autoAssigned: true,
          },
        });
      }

      const assignedUser: any = await User.findById(assignedOfficerId)
        .populate("roles")
        .lean();

      if (assignedUser) {
        await TimelineService.logEvent({
          grievanceId: updatedGrievance._id as any,
          type: "ASSIGNED",
          actor: {
            id: actorId,
            name: actorName,
            role: actorRole,
          },
          metadata: timelineTemplates.ASSIGNED(
            assignedUser?.roles?.[0]?.level || "Officer",
            assignedUser.name
          ),
        });

        NotificationService.notifyOfficerAssignment(
          assignedOfficerId,
          updatedGrievance._id,
          updatedGrievance.grievanceId
        ).catch((e) => console.error(e));

        const citizenMobile = updatedGrievance.citizenInfo?.mobile;
        if (citizenMobile) {
          SmsService.sendGrievanceAssigned(
            citizenMobile,
            updatedGrievance.grievanceId
          ).catch((e) =>
            console.error("[Grievance Service] SMS error for citizen assign:", e?.message)
          );
        }

        if (assignedUser.phone) {
          const deadlineDate = updatedGrievance.slaDeadline
            ? new Date(updatedGrievance.slaDeadline)
            : moment().add(48, "hours").toDate();
          const slaDeadline = moment(deadlineDate).format("DD-MM-YYYY hh:mm A");
          SmsService.sendOfficerTaskAssigned(
            assignedUser.phone,
            updatedGrievance.grievanceId,
            slaDeadline
          ).catch((e) =>
            console.error("[Grievance Service] SMS error for officer assign:", e?.message)
          );
        }
      }
    } else if (serviceId) {
      const locStr =
        (location as any)?.block?.toString() ||
        (location as any)?.ward?.toString() ||
        (location as any)?.district?.toString();
      NotificationService.notifyTaggingGap(
        serviceId,
        locStr,
        updatedGrievance._id,
        updatedGrievance.grievanceId
      ).catch((e) => console.error(e));
    }

    return {
      grievance: updatedGrievance,
      autoAssigned: Boolean(assignedOfficerId),
    };
  }

  /**
   * Checks whether the citizen has already submitted a grievance for the same service or department.
   */
  private static async checkIsRepeatedGrievance(
    citizenId: any,
    mobile: string | undefined,
    classification: any
  ): Promise<boolean> {
    const citizenConditions: any[] = [];
    if (citizenId) {
      citizenConditions.push({ citizen: citizenId });
    }
    if (mobile) {
      const mobileClean = String(mobile).slice(-10);
      citizenConditions.push({
        "citizenInfo.mobile": mobileClean ? new RegExp(`${mobileClean}$`) : mobile,
      });
    }

    const classificationConditions: any[] = [];
    if (classification?.service) {
      classificationConditions.push({ "classification.service": classification.service });
    }
    if (classification?.department) {
      classificationConditions.push({ "classification.department": classification.department });
    }

    if (citizenConditions.length === 0 || classificationConditions.length === 0) {
      return false;
    }

    const existing = await Grievance.exists({
      $and: [{ $or: citizenConditions }, { $or: classificationConditions }],
    });
    return Boolean(existing);
  }

  /**
   * Enqueues citizen SMS for grievance stage transitions (REOPENED / CLOSED).
   */
  static sendStageSms(
    mobile: string | undefined,
    grievanceId: string | undefined,
    status: string | undefined,
    context = "Grievance"
  ) {
    if (!mobile || !grievanceId) return;

    if (status === "CLOSED") {
      SmsService.sendGrievanceClosure(mobile, grievanceId).catch((e) =>
        console.error(`[${context}] SMS error for citizen closure:`, e?.message)
      );
    } else if (status === "REOPENED") {
      SmsService.sendGrievanceReopened(mobile, grievanceId).catch((e) =>
        console.error(`[${context}] SMS error for citizen reopen:`, e?.message)
      );
    }
  }
}
