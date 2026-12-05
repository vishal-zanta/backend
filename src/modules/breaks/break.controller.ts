import { Request, Response } from 'express';
import { User } from '../users/user.model.js';
import { Break } from './break.model.js';
import { BREAK_REASON_CODES, resolveBreakReason } from './break.constants.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { ApiError } from '../../middlewares/errorHandler.js';
import ApiResponse from '../../utils/apiResponse.js';
import { AvayaService } from '../avaya/avaya.service.js';

export class BreakController {
  private static async stopActiveBreakForUser(user: any) {
    const activeBreak = await Break.findOne({ user: user._id, endTime: { $exists: false } }).sort({ startTime: -1 });
    if (activeBreak) {
      activeBreak.endTime = new Date();
      await activeBreak.save();
    }

    user.isBreak = false;
    await user.save();

    if (user.cceConfig && user.cceConfig.agentId) {
      try {
        await AvayaService.setAgentBreak(user.cceConfig.agentId, false);
      } catch (e) {
        console.error("Avaya setAgentBreak (stop) failed:", e);
      }
    }

    return activeBreak;
  }

  private static async startBreakForUser(user: any, rawCode?: unknown, rawReason?: unknown) {
    const { reasonCode, breakReason } = resolveBreakReason(rawCode, rawReason);

    // Close any lingering open break before opening a new one
    await Break.updateMany(
      { user: user._id, endTime: { $exists: false } },
      { $set: { endTime: new Date() } }
    );

    const newBreak = await Break.create({
      user: user._id,
      reasonCode,
      breakReason,
      startTime: new Date()
    });

    user.isBreak = true;
    await user.save();

    let avayaBreakResult: any = null;
    if (user.cceConfig && user.cceConfig.agentId) {
      try {
        avayaBreakResult = await AvayaService.setAgentBreak(
          user.cceConfig.agentId,
          true,
          reasonCode,
          breakReason
        );
      } catch (e) {
        console.error("Avaya setAgentBreak (start) failed:", e);
      }
    }

    return { newBreak, reasonCode, breakReason, avayaBreakResult };
  }

  static getReasonCodes = asyncHandler(async (_req: Request, res: Response) => {
    return new ApiResponse({
      res,
      status: 200,
      data: BREAK_REASON_CODES,
      message: 'Break reason codes fetched successfully'
    });
  });

  static startBreak = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.user as any;
    const user = await User.findById(id);

    if (!user) {
      throw new ApiError({ status: 404, message: 'User not found' });
    }

    const rawCode = req.body?.reasonCode ?? req.body?.code;
    const rawReason = req.body?.breakReason ?? req.body?.reason ?? req.body?.breakType;
    const { reasonCode, breakReason } = resolveBreakReason(rawCode, rawReason);

    if (reasonCode <= 0 && !breakReason) {
      throw new ApiError({
        status: 400,
        message: 'Valid reasonCode (1-6) or breakReason is required'
      });
    }

    const result = await BreakController.startBreakForUser(user, reasonCode, breakReason);

    return new ApiResponse({
      res,
      status: 200,
      data: {
        isBreak: true,
        reasonCode: result.reasonCode,
        breakReason: result.breakReason,
        activeBreak: result.newBreak,
        avaya: result.avayaBreakResult
      },
      message: result.breakReason
        ? `Break started (${result.breakReason})`
        : 'Break started successfully'
    });
  });

  static stopBreak = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.user as any;
    const user = await User.findById(id);

    if (!user) {
      throw new ApiError({ status: 404, message: 'User not found' });
    }

    await BreakController.stopActiveBreakForUser(user);

    return new ApiResponse({
      res,
      status: 200,
      data: { isBreak: false, reasonCode: 0, breakReason: '' },
      message: 'Break stopped successfully'
    });
  });

  static toggleBreak = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.user as any;
    const user = await User.findById(id);

    if (!user) {
      throw new ApiError({ status: 404, message: 'User not found' });
    }

    if (user.isBreak) {
      await BreakController.stopActiveBreakForUser(user);

      return new ApiResponse({
        res,
        status: 200,
        data: { isBreak: false, reasonCode: 0, breakReason: '' },
        message: 'Break stopped successfully'
      });
    } else {
      const rawCode = req.body?.reasonCode ?? req.body?.code;
      const rawReason = req.body?.breakReason ?? req.body?.reason ?? req.body?.breakType;
      const result = await BreakController.startBreakForUser(user, rawCode, rawReason);

      return new ApiResponse({
        res,
        status: 200,
        data: {
          isBreak: true,
          reasonCode: result.reasonCode,
          breakReason: result.breakReason,
          activeBreak: result.newBreak,
          avaya: result.avayaBreakResult
        },
        message: result.breakReason
          ? `Break started (${result.breakReason})`
          : 'Break started successfully'
      });
    }
  });

  // API to get current break status
  static getStatus = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.user as any;
    const user = await User.findById(id).select('isBreak');

    
    if (!user) {
      throw new ApiError({ status: 404, message: 'User not found' });
    }
    const activeBreak = await Break.findOne({ user: id, endTime: { $exists: false } }).sort({ startTime: -1 });
    const resolved = activeBreak
      ? resolveBreakReason(activeBreak.reasonCode, activeBreak.breakReason)
      : { reasonCode: 0, breakReason: '' };

    return new ApiResponse({
      res,
      status: 200,
      data: {
        isBreak: user.isBreak,
        reasonCode: user.isBreak ? resolved.reasonCode : 0,
        breakReason: user.isBreak ? resolved.breakReason : '',
        activeBreak
      },
      message: 'Break status fetched successfully'
    });
  });

  // API to get my breaks list with pagination
  static getMyBreaks = asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.user as any;
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    const breaks = await Break.find({ user: id })
      .sort({ startTime: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Break.countDocuments({ user: id });

    return new ApiResponse({
      res,
      status: 200,
      data: {
        breaks,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      },
      message: 'Breaks fetched successfully'
    });
  });

  // API for admin to get breaks of any user by ID with pagination
  static getUserBreaks = asyncHandler(async (req: Request, res: Response) => {
    const userId = req.params.id;
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const skip = (page - 1) * limit;

    const breaks = await Break.find({ user: userId })
      .sort({ startTime: -1 })
      .skip(skip)
      .limit(limit);

    const total = await Break.countDocuments({ user: userId });

    return new ApiResponse({
      res,
      status: 200,
      data: {
        breaks,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      },
      message: 'User breaks fetched successfully'
    });
  });

}
