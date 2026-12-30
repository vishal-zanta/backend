import { Router } from 'express';
import { CallController } from './call.controller.js';
import { authProtect } from '../../middlewares/authMiddleware.js';
import { checkPermission } from '../../middlewares/permissionMiddleware.js';

const router = Router();

// Protect all routes with auth
router.use(authProtect);

// Get paginated call history with RBAC
router.get('/', CallController.getCalls);

// Get call stats (total calls, evidence tags, missed calls, avg call time in seconds)
router.get('/stats', CallController.getCallStats);

// Get CCE scorecard counts (Today vs Yesterday, This Week vs Last Week)
router.get('/scorecard', CallController.getCceScorecardCounts);

// Mark call as evidence
router.patch('/:id/evidence', CallController.markAsEvidence);

export default router;
