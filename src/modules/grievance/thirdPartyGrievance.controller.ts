import { Request, Response } from 'express';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import ApiResponse from '../../utils/apiResponse.js';
import { ApiError } from '../../middlewares/errorHandler.js';
import { Grievance } from './grievance.model.js';
import { GrievanceService } from './grievance.service.js';
import { createGrievanceByAgentSchema } from './grievance.validation.js';
import { ComplaintSource } from '../complaintSource/complaintSource.model.js';
import { GrievanceController } from './grievance.controller.js';
import { TimelineService } from '../timeline/timeline.service.js';
import { timelineTemplates } from '../timeline/timeline.template.js';
import { FieldVisit } from '../fieldVisit/fieldVisit.model.js';
import { Service } from '../services/service.model.js';

export class ThirdPartyGrievanceController {
  
  static registerGrievance = asyncHandler(async (req: Request, res: Response) => {
    let classification, evidence, impact, communication, location, citizenInfo;
    const apiKeyDoc = (req as any).apiKey;
    
    try {
      classification = typeof req.body.classification === "string" ? JSON.parse(req.body.classification) : req.body.classification;
      evidence = typeof req.body.evidence === "string" ? JSON.parse(req.body.evidence) : req.body.evidence;
      impact = typeof req.body.impact === "string" ? JSON.parse(req.body.impact) : req.body.impact;
      communication = typeof req.body.communication === "string" ? JSON.parse(req.body.communication) : req.body.communication;
      location = typeof req.body.location === "string" ? JSON.parse(req.body.location) : req.body.location;
      citizenInfo = typeof req.body.citizenInfo === "string" ? JSON.parse(req.body.citizenInfo) : req.body.citizenInfo;
    } catch (e) {
      throw new ApiError({ status: 400, message: "Invalid JSON format in form-data fields." });
    }

    const parsedBody = { classification, evidence, impact, communication, location, citizenInfo };
    const validation = createGrievanceByAgentSchema.safeParse(parsedBody);
    if (!validation.success) {
      const detailedErrors = validation.error.issues.map((e: any) => `${e.path.join('.')}: ${e.message}`).join(", ");
      throw new ApiError({ status: 400, message: `Validation failed: ${detailedErrors}` });
    }

    let channel = req.body.channel;
    if (!channel) {
      throw new ApiError({ status: 400, message: "channel is required." });
    }

    // Attempt to link to an existing Citizen profile if one exists for this mobile number
    let citizen;
    try {
      const { Citizen } = await import("../citizen/citizen.model.js");
      citizen = await Citizen.findOne({ mobile: citizenInfo.mobile });
    } catch (e) {
      console.warn("Could not find Citizen model to link grievance");
    }

    const newGrievance = await GrievanceService.createGrievance({
      citizen,
      channel,
      files: req.files as Express.Multer.File[] | undefined,
      emailId: req.body.emailId,
      createdBy: apiKeyDoc.createdBy,
      sourceApiKey: apiKeyDoc._id,
      ...validation.data
    });

    return new ApiResponse({
      res,
      status: 201,
      data: { grievanceId: newGrievance.grievanceId, _id: newGrievance._id },
      message: "Grievance submitted successfully via Third Party API",
    });
  });

  static trackGrievances = asyncHandler(async (req: Request, res: Response) => {
    const { grievanceId, department, service, startDate, endDate } = req.query;
    const apiKeyDoc = (req as any).apiKey;
    
    const query: any = { sourceApiKey: apiKeyDoc._id };
    if (grievanceId) {
      query.grievanceId = grievanceId;
    }

    
    let allowedServiceIds: string[] | null = null;
    if (service) {
      allowedServiceIds = (service as string).split(',');
    } else if (department) {
      const depIds = (department as string).split(',');
      const services = await Service.find({ department: { $in: depIds } });
      allowedServiceIds = services.map(s => s._id.toString());
    }

    if (allowedServiceIds !== null) {
      query['classification.service'] = { $in: allowedServiceIds };
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate as string);
      if (endDate) query.createdAt.$lte = new Date(endDate as string);
    } else if (!grievanceId) {
      // Default to last 1 month if no dates and no specific grievance ID are provided
      const oneMonthAgo = new Date();
      oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
      query.createdAt = { $gte: oneMonthAgo };
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    const total = await Grievance.countDocuments(query);

    const grievances = await Grievance.find(query)
      .select("grievanceId status assignedPriority createdAt updatedAt classification location citizenInfo impact")
      .populate("classification.department")
      .populate("classification.service").populate("classification.nature").populate("impact.affectedBeneficiary")
      .populate("classification.service", "title")
      .populate("location.district", "name_en name_local").populate("location.block", "name_en name_local").populate("location.panchayat", "name_en name_local").populate("location.thana", "name_en name_local")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    return new ApiResponse({
      res,
      status: 200,
      data: {
        docs: grievances,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      },
      message: "Grievances fetched successfully",
    });
  });

  static getGrievanceById = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const apiKeyDoc = (req as any).apiKey;

    const grievance = await Grievance.findOne({
      $or: [{ _id: id.length === 24 ? id : null }, { grievanceId: id }],
      sourceApiKey: apiKeyDoc._id
    }).populate({ path: "classification.service", populate: { path: "department" } })
    .populate("classification.department")
    .populate("classification.service").populate("classification.nature").populate("impact.affectedBeneficiary")
    .populate({
      path: "assignedOfficer",
      select: "name roles",
      populate: {
        path: "roles"
      }
    }).populate("location.district", "name_en name_local").populate("location.block", "name_en name_local").populate("location.panchayat", "name_en name_local").populate("location.thana", "name_en name_local").populate("citizenInfo.address.district", "name_en name_local").populate("citizenInfo.address.block", "name_en name_local").populate("citizenInfo.address.panchayat", "name_en name_local").populate("citizenInfo.address.thana", "name_en name_local").populate("address.district", "name_en name_local").populate("address.block", "name_en name_local").populate("address.panchayat", "name_en name_local").populate("address.urbanPanchayat", "name_en name_local").populate("address.ward", "name_en name_local ward_number").populate("address.village", "name_en name_local").populate("address.thana", "name_en name_local").populate("channel","title");

    if (!grievance) {
      throw new ApiError({ status: 404, message: "Grievance not found" });
    }

    const timeline = await TimelineService.getTimelineHistory(grievance._id as any);
    const slaHours = await GrievanceController.attachSlaToGrievance(grievance);

    const responseData = {
      ...grievance.toJSON(),
      timeline,
      slaHours
    };

    return new ApiResponse({
      res,
      status: 200,
      data: responseData,
      message: "Grievance details retrieved successfully",
    });
  });

  static updateGrievanceStatus = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params; // Can be grievanceId string or _id
    const { status, remarks } = req.body;
    const apiKeyDoc = (req as any).apiKey;

    if (!status) {
      throw new ApiError({ status: 400, message: "Status is required." });
    }

    const oldGrievance = await Grievance.findOne({
      $or: [{ _id: id.length === 24 ? id : null }, { grievanceId: id }],
      sourceApiKey: apiKeyDoc._id
    });

    if (!oldGrievance) {
      throw new ApiError({ status: 404, message: "Grievance not found" });
    }

    if (status === "REOPENED") {
      if (oldGrievance.status !== "RESOLVED" && oldGrievance.status !== "CLOSED") {
        throw new ApiError({ status: 400, message: "A grievance can only be reopened if it is currently RESOLVED or CLOSED." });
      }
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      
      const referenceDate = oldGrievance.resolvedAt ? new Date(oldGrievance.resolvedAt) : new Date(oldGrievance.updatedAt);
      if (referenceDate < sevenDaysAgo) {
        throw new ApiError({
          status: 400,
          message: "Grievance can only be reopened within 7 days of being closed or resolved. Reopen window is closed.",
        });
      }
      await FieldVisit.updateMany(
        { grievance: oldGrievance._id, status: 'COMPLETED' },
        { $set: { status: 'PENDING' } }
      );
    }

    if (status === "RESOLVED") {
      const hasPhotos = oldGrievance.geotaggedImages && oldGrievance.geotaggedImages.length > 0;
      if (!hasPhotos) {
        throw new ApiError({ status: 400, message: "Cannot resolve grievance: At least one photo of the resolution is required." });
      }

      const completedVisit = await FieldVisit.findOne({ grievance: oldGrievance._id, status: 'COMPLETED' });
      if (!completedVisit) {
        throw new ApiError({ status: 400, message: "Cannot resolve grievance: A completed field visit is required before resolution." });
      }
    }

    const previousStatus = oldGrievance.status;
    oldGrievance.status = status;
    await oldGrievance.save();

    if (previousStatus !== status) {
      GrievanceService.sendStageSms(
        oldGrievance.citizenInfo?.mobile,
        oldGrievance.grievanceId,
        status,
        "ThirdPartyGrievance",
      );
    }

    if (status === "RESOLVED") {
      await TimelineService.logEvent({
        grievanceId: oldGrievance._id as any,
        type: "RESOLVED",
        actor: { id: apiKeyDoc.createdBy, name: apiKeyDoc.name, role: "API_KEY" },
        metadata: timelineTemplates.RESOLVED(remarks || "Grievance resolved via API.")
      });
    } else if (status === "CLOSED") {
      const hours = Math.round((Date.now() - new Date(oldGrievance.createdAt).getTime()) / (1000 * 60 * 60));
      await TimelineService.logEvent({
        grievanceId: oldGrievance._id as any,
        type: "COMPLAINT_CLOSED",
        actor: { id: apiKeyDoc.createdBy, name: apiKeyDoc.name, role: "API_KEY" },
        metadata: timelineTemplates.COMPLAINT_CLOSED(hours)
      });
    } else {
      await TimelineService.logEvent({
        grievanceId: oldGrievance._id as any,
        type: "STATUS_CHANGE" as any,
        actor: { id: apiKeyDoc.createdBy, name: apiKeyDoc.name, role: "API_KEY" },
        metadata: timelineTemplates.STATUS_CHANGE(oldGrievance.status || "UNKNOWN", status)
      });
    }

    return new ApiResponse({
      res,
      status: 200,
      data: oldGrievance,
      message: `Grievance status changed to ${status}.`
    });
  });

  static updateGrievancePriority = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    const { assignedPriority } = req.body;
    const apiKeyDoc = (req as any).apiKey;

    if (!assignedPriority) {
      throw new ApiError({ status: 400, message: "assignedPriority is required." });
    }

    const grievance = await Grievance.findOne({
      $or: [{ _id: id.length === 24 ? id : null }, { grievanceId: id }],
      sourceApiKey: apiKeyDoc._id
    });

    if (!grievance) {
      throw new ApiError({ status: 404, message: "Grievance not found." });
    }

    grievance.assignedPriority = assignedPriority;
    await grievance.save();

    await TimelineService.logEvent({
      grievanceId: grievance._id as any,
      type: "PRIORITY_SET",
      actor: { id: apiKeyDoc.createdBy, name: apiKeyDoc.name, role: "API_KEY" },
      metadata: timelineTemplates.PRIORITY_SET(assignedPriority)
    });

    return new ApiResponse({
      res,
      status: 200,
      data: grievance,
      message: `Grievance priority changed to ${assignedPriority}.`
    });
  });
}
