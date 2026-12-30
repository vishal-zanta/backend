import { Router } from "express";
import { authProtect } from "../../middlewares/authMiddleware.js";
import { checkPermission } from "../../middlewares/permissionMiddleware.js";
import { OperationalDashboardController } from "./operationalDashboard.controller.js";

const router = Router();

// Get call volume & traffic analytics (total calls, missed calls, received vs answered trend, IVR outcome pie)
router.get(
  "/call-volume-traffic",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getCallVolumeAndTraffic,
);

// Get CCE performance analytics (active agents, avg talk time, calls within 15 mins, per-CCE & trend data)
router.get(
  "/cce-performance",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getCcePerformance,
);

// Get Grievance Management analytics (total, pending, resolved, escalated + 3-line trend)
router.get(
  "/grievance-management",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getGrievanceManagement,
);

// Get Citizen Interaction analytics (total, unique, repeat, satisfaction + service & source graphs)
router.get(
  "/citizen-interaction",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getCitizenInteraction,
);

// Get SLA Performance analytics (within SLA, beyond SLA, compliance rate + SLA compliance by service bar graph)
router.get(
  "/sla-performance",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getSlaPerformance,
);

// Get Performance Dashboard analytics (SLA compliance, breach rate, resolution time, service/district charts, escalations, aging, officer ranking)
router.get(
  "/performance-dashboard",
  authProtect,
  checkPermission("PERFORMANCE_DASHBOARD"),
  OperationalDashboardController.getPerformanceDashboard,
);

// Get service-wise grievance count with date filter and single-select district filter
router.get(
  "/service-wise-count",
  authProtect,
  checkPermission(["OPERATIONAL_DASHBOARD", "ADMIN_DASHBOARD", "CCE_DASHBOARD"]),
  OperationalDashboardController.getServiceWiseCount,
);

export default router;
