import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import ApiResponse from '../../utils/apiResponse.js';
import { ApiError } from '../../middlewares/errorHandler.js';
import { Email } from './email.model.js';
import { buildPagination } from '../../utils/helpers.js';

/**
 * Returns the authenticated user's ObjectId when email access must be scoped to CCE-assigned emails.
 */
function getCceScopedUserId(req: Request): mongoose.Types.ObjectId | null {
  const userRoles = (req as any).user?.roles || [];
  const isCCE = userRoles.some((r: any) => r.level === "CCE");
  const isAdminOrSupervisor = userRoles.some((r: any) => ["Admin", "Supervisor"].includes(r.level));

  if (!isCCE || isAdminOrSupervisor) {
    return null;
  }

  const rawUserId = (req as any).user?.id || (req as any).user?._id;
  if (!rawUserId || !mongoose.Types.ObjectId.isValid(String(rawUserId))) {
    return null;
  }

  return new mongoose.Types.ObjectId(String(rawUserId));
}

export class EmailController {
  
  /**
   * Update the status of an Email (only REJECTED or CLOSED)
   */
  static updateStatus = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params; // This could be the _id or the emailId (e.g. INM-001)
    const { status, rejectionReason, closeReason } = req.body;

    if (!status || !['REJECTED', 'CLOSED'].includes(status)) {
      throw new ApiError({ status: 400, message: "Valid status is required. Can only be REJECTED or CLOSED." });
    }

    const emailDoc = await Email.findOne({
      $or: [{ _id: (id as string).match(/^[0-9a-fA-F]{24}$/) ? id : null }, { emailId: id }]
    });

    if (!emailDoc) {
      throw new ApiError({ status: 404, message: "Email not found" });
    }

    if (emailDoc.status === 'CONVERTED') {
      throw new ApiError({ status: 400, message: "Cannot change status of an already CONVERTED email." });
    }

    emailDoc.status = status;
    
    if (status === 'REJECTED' && rejectionReason) {
      emailDoc.rejectionReason = rejectionReason;
    }
    if (status === 'CLOSED' && closeReason) {
      emailDoc.closeReason = closeReason;
    }

    await emailDoc.save();

    return new ApiResponse({ 
      res, 
      status: 200, 
      data: emailDoc, 
      message: `Email status updated to ${status} successfully` 
    });
  });

  /**
   * Get paginated list of emails with search and short content
   */
  static getEmails = asyncHandler(async (req: Request, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    const query: any = {};

    // CCE users can only see emails assigned to them; Admin/Supervisor see all
    const cceUserId = getCceScopedUserId(req);
    if (cceUserId) {
      query.assignTo = cceUserId;
    }

    if (req.query.status) {
      query.status = req.query.status;
    }

    if (req.query.fromDate || req.query.toDate) {
      query.receivedAt = {};
      if (req.query.fromDate) {
        query.receivedAt.$gte = new Date(req.query.fromDate as string);
      }
      if (req.query.toDate) {
        query.receivedAt.$lte = new Date(req.query.toDate as string);
      }
    }

    if (req.query.search) {
      const escapedSearch = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');
      query.$or = [
        { emailId: searchRegex },
        { fromName: searchRegex },
        { fromEmail: searchRegex },
        { subject: searchRegex }
      ];
    }

    const totalCount = await Email.countDocuments(query);
    const pagination = buildPagination({ page, limit, totalCount });
    
    // Select only required fields, omitting large attachments or other heavy data
    const emails = await Email.find(query)
      .select('emailId fromName fromEmail subject body status receivedAt grievance assignTo')
      .populate({ path: 'grievance', select: 'grievanceId' })
      .populate({ path: 'assignTo', select: 'name email phone' })
      .sort({ receivedAt: -1 })
      .skip(pagination.offset)
      .limit(pagination.limit)
      .lean();

    // Shorten subject and body for the list view
    const formattedDocs = emails.map(email => ({
      ...email,
      subject: email.subject && email.subject.length > 60 
        ? email.subject.substring(0, 60) + '...' 
        : email.subject,
      body: email.body && email.body.length > 100 
        ? email.body.substring(0, 100) + '...' 
        : email.body
    }));

    return new ApiResponse({ 
      res, 
      status: 200, 
      data: {
        docs: formattedDocs,
        pagination
      }, 
      message: "Emails fetched successfully" 
    });
  });

  /**
   * Get email statistics (count per status + total)
   */
  static getEmailStats = asyncHandler(async (req: Request, res: Response) => {
    const pipeline: mongoose.PipelineStage[] = [];
    const cceUserId = getCceScopedUserId(req);

    if (cceUserId) {
      pipeline.push({
        $match: {
          assignTo: cceUserId
        }
      });
    }

    pipeline.push({
      $group: {
        _id: "$status",
        count: { $sum: 1 }
      }
    });

    const stats = await Email.aggregate(pipeline);

    const counts: Record<string, number> = {
      total: 0,
      PENDING: 0,
      CONVERTED: 0,
      REJECTED: 0,
      CLOSED: 0
    };

    stats.forEach(stat => {
      if (stat._id) {
        counts[stat._id] = stat.count;
        counts.total += stat.count;
      }
    });

    return new ApiResponse({
      res,
      status: 200,
      data: counts,
      message: "Email statistics fetched successfully"
    });
  });

  /**
   * Get a single email by its _id, emailId, or complaintId
   */
  static getEmailById = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;

    const orConditions: any[] = [
      { _id: id },
      { grievance: id }
    ];

    if ((id as string).match(/^[0-9a-fA-F]{24}$/)) {
      orConditions.push({ _id: id });
    }

    const emailDoc = await Email.findOne({ $or: orConditions })
      .populate('grievance') // Populate full grievance details
       .populate({ path: 'assignTo', select: 'name email phone' })
      .lean();

    if (!emailDoc) {
      throw new ApiError({ status: 404, message: "Email not found" });
    }

    return new ApiResponse({
      res,
      status: 200,
      data: emailDoc,
      message: "Email details fetched successfully"
    });
  });
}