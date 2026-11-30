import { Grievance } from "../modules/grievance/grievance.model.js";
import { SlaConfig } from "../modules/slaConfig/slaConfig.model.js";
import { WorkflowLevel } from "../modules/workflowLevel/workflowLevel.model.js";
import { User } from "../modules/users/user.model.js";
import { TimelineService } from "../modules/timeline/timeline.service.js";
import { timelineTemplates } from "../modules/timeline/timeline.template.js";
import { Role } from "../modules/roles/role.model.js";
import { GrievanceAnalyticLog } from "../modules/grievance/grievanceAnalyticLog.model.js";
import { OfficerTagging } from "../modules/officerTagging/officerTagging.model.js";
import { SystemConfig } from "../modules/systemConfig/systemConfig.model.js";
import { NotificationService } from "../modules/notifications/notification.service.js";
import { SmsService } from "../modules/sms/sms.service.js";
import moment from "moment";

export const checkAndEscalateGrievances = async () => {
  try {
    // 1. Fetch complaints that are NOT closed or resolved
    const activeGrievances = await Grievance.find({
      status: { $nin: ["CLOSED", "RESOLVED"] },
    })
      .populate("assignedOfficer")
      .populate({ path: "classification.service", populate: { path: "department" } });

    if (!activeGrievances.length) return;

    // Fetch SLA Warning Percentage
    const sysConfig = await SystemConfig.findOne();
    const slaWarningPercent = sysConfig?.slaWarningPercentage || 80;

    // Load workflows and map by department
    const workflows = await WorkflowLevel.find({ active: true });
    const workflowMap = new Map();
    for (const wf of workflows) {
      if (wf.department) {
        workflowMap.set(wf.department.toString(), wf.levels.sort((a, b) => a.order - b.order));
      }
    }

    if (!workflows.length) return;

    // Fetch all SLA configs 
    const allSlaConfigs = await SlaConfig.find({ active: true });
    // console.log(allSlaConfigs, "allSlaConfigs")
    const slaConfigMap = new Map();
    for (const config of allSlaConfigs) {
      if (config.service) {
        slaConfigMap.set(config.service.toString(), config);
      }
    }

    for (const grievance of activeGrievances) {
      // console.log("complain",grievance.grievanceId)
      const serviceId = grievance.classification?.service?._id?.toString();
      const departmentId = (grievance.classification?.service as any)?.department?.toString();
      
      // console.log(serviceId,"serviceId")
      if (!serviceId || !departmentId) continue;

      const slaConfig = slaConfigMap.get(serviceId);
      // console.log(slaConfig,"slaConfig")

      if (!slaConfig || !slaConfig.escalations || slaConfig.escalations.length === 0) continue;

      const workflowLevels = workflowMap.get(departmentId);
      if (!workflowLevels || !workflowLevels.length) continue;

      let currentLevelIndex = grievance.escalationLevel || 0;
      const assignedUser = grievance.assignedOfficer as any;
      if (assignedUser && assignedUser.roles && assignedUser.roles.length > 0) {
        const roleIdsStr = assignedUser.roles.map((r: any) => r._id?.toString() || r.toString());
        const foundIndex = workflowLevels.findIndex((wl: any) => roleIdsStr.includes(wl.role?.toString()));
        if (foundIndex !== -1) {
          currentLevelIndex = foundIndex;
        }
      }
      // console.log(currentLevelIndex,workflowLevels.length - 1,"currentLevelIndex")
      // If already at or beyond max level, we can't escalate further
      if (currentLevelIndex >= workflowLevels.length - 1) continue;

      const currentWorkflowLevel = workflowLevels[currentLevelIndex];
// console.log(currentWorkflowLevel,"currentWorkflowLevel")
      // Find the SLA hours for the CURRENT role
      const currentRoleSla = slaConfig.escalations.find(
        (esc: any) => esc.role?.toString() === currentWorkflowLevel.role?.toString()
      );
// console.log(currentRoleSla,"currentRoleSla")
      if (!currentRoleSla) continue;

      // Calculate cumulative SLA up to the current level because "time per officer" is additive
      // from the createdAt timestamp.
      let cumulativeSlaHours = 0;
      for (let i = 0; i <= currentLevelIndex; i++) {
        const stepRole = workflowLevels[i].role?.toString();
        const stepSla = slaConfig.escalations.find((e: any) => e.role?.toString() === stepRole);
        if (stepSla) cumulativeSlaHours += stepSla.slaHours;
      }
      // console.log(cumulativeSlaHours, "cumulativeSlaHours")
      
      const slaMs = cumulativeSlaHours * 60 * 60 * 1000;
      const warningMs = slaMs * (slaWarningPercent / 100);
      const timePassedMs = Date.now() - grievance.createdAt.getTime();

      // console.log(`timePassedMs: ${timePassedMs}ms (${Math.round(timePassedMs/1000/60)} mins), slaMs: ${slaMs}ms (${cumulativeSlaHours} hours)`);

      if (timePassedMs > slaMs) {
        // SLA Breached! Find the NEXT valid role in the workflow that is ALSO in the SlaConfig (OPTIMIZATION 3)
        let nextValidLevelIndex = -1;
        let nextWorkflowLevel = null;

        for (let i = currentLevelIndex + 1; i < workflowLevels.length; i++) {
          const checkRole = workflowLevels[i].role?.toString();
          
          // Check if this workflow role actually exists in the SLA config for this subservice
          const roleInSla = slaConfig.escalations.some((esc: any) => esc.role?.toString() === checkRole);
          
          if (roleInSla) {
            nextValidLevelIndex = i;
            nextWorkflowLevel = workflowLevels[i];
            break;
          }
        }

        // If no further valid escalation level was found in the config, we stop escalating
        if (nextValidLevelIndex === -1 || !nextWorkflowLevel) continue;

        const nextRoleId = nextWorkflowLevel.role;
        const nextLevelName = await Role.findById(nextRoleId);

        const eligibleUsers = await User.find({ roles: nextRoleId, status: 'ACTIVE' }).select('_id');
        const userIds = eligibleUsers.map(u => u._id);

        if (userIds.length === 0) continue;

        const tagQuery: any = {
          officer: { $in: userIds },
          services: serviceId,
          active: true
        };
        
        const ward = grievance.location?.panchayat;
        if (ward) {
          tagQuery.wards = ward;
        }
        
        const eligibleTags = await OfficerTagging.find(tagQuery).select('officer');
        
        let availableOfficers = [];
        if (eligibleTags.length > 0) {
          const taggedUserIds = eligibleTags.map((t: any) => t.officer);
          availableOfficers = await User.find({ _id: { $in: taggedUserIds }, status: 'ACTIVE' })
            .sort({ escalatedCount: 1 })
            .limit(10);
        } else {
          // Fallback if no tagging found for this level (e.g. state level officers might not be tagged by ward)
          availableOfficers = await User.find({ _id: { $in: userIds }, status: 'ACTIVE' })
            .sort({ escalatedCount: 1 })
            .limit(10);
        }

        if (availableOfficers.length > 0) {
          const nextOfficer = availableOfficers[0];
          const breachedOfficerId = grievance.assignedOfficer;

          // Reassign and jump to the correct next level
          const escalateTime = new Date();
          grievance.assignedOfficer = nextOfficer._id as any;
          grievance.assignedAt = escalateTime as any;
          grievance.slaStartDate = escalateTime as any;
          const nextStepRole = workflowLevels[nextValidLevelIndex]?.role?.toString();
          const nextStepSla = slaConfig.escalations.find((e: any) => e.role?.toString() === nextStepRole);
          const deadlineHours = nextStepSla?.slaHours || 24;
          const escalateDeadline = new Date(Date.now() + deadlineHours * 60 * 60 * 1000);
          grievance.slaDeadline = escalateDeadline as any;
          grievance.slaEndDate = escalateDeadline as any;
          grievance.escalationLevel = nextValidLevelIndex;
          grievance.status = "OPEN"; 
          grievance.slaWarningSent = false;
          
          await grievance.save();

          // Increment the officer's escalatedCount
          nextOfficer.escalatedCount = (nextOfficer.escalatedCount || 0) + 1;
          await nextOfficer.save();

          // Log to timeline
          await TimelineService.logEvent({
            grievanceId: grievance._id as any,
            type: "ESCALATED",
            actor: {
              // id: nextOfficer._id as any,
              name: "System Auto-Escalation",
              role: "System",
            },
            metadata: {
              description:timelineTemplates.ESCALATED(currentRoleSla.slaHours,nextLevelName?.level!,"system")
            }
          });

          // Log to analytic tracker (two separate logs: one for breach, one for assignment)
          await GrievanceAnalyticLog.insertMany([
            {
              grievance: grievance._id,
              action: "ESCALATED",
              metadata: {
                breachedOfficer: breachedOfficerId,
                timeTakenBeforeEscalationMs: timePassedMs,
                timeTakenBeforeEscalationHours: Math.round(timePassedMs / (1000 * 60 * 60)),
                slaHoursAllowed: cumulativeSlaHours
              }
            },
            {
              grievance: grievance._id,
              action: "ASSIGNED",
              assignedTo: nextOfficer._id,
              metadata: {
                previousOfficer: breachedOfficerId,
                assignedBy: "SYSTEM_CRON"
              }
            }
          ]);
          
          // Trigger notifications
          NotificationService.notifySLABreach(grievance._id, grievance.grievanceId).catch(e => console.error(e));
          NotificationService.notifyEscalation(nextOfficer._id, assignedUser?._id, grievance._id, grievance.grievanceId).catch(e => console.error(e));
          
          // Send Officer Task Assignment SMS for newly escalated officer
          if (nextOfficer.phone) {
            const nextStepRole = workflowLevels[nextValidLevelIndex]?.role?.toString();
            const nextStepSla = slaConfig.escalations.find((e: any) => e.role?.toString() === nextStepRole);
            const deadlineHours = nextStepSla?.slaHours || 24;
            const slaDeadline = moment().add(deadlineHours, "hours").format("DD-MM-YYYY hh:mm A");
            SmsService.sendOfficerTaskAssigned(nextOfficer.phone, grievance.grievanceId, slaDeadline).catch(e =>
              console.error("[Cron Escalation SMS Error]:", e?.message)
            );
          }

          console.log(`[Cron] Grievance ${grievance.grievanceId} escalated to ${nextOfficer.name} (Level ${grievance.escalationLevel})`);
        }
      } else if (timePassedMs >= warningMs && !grievance.slaWarningSent && grievance.assignedOfficer) {
        // Send SLA Warning in-app notification
        NotificationService.notifySLAWarning(grievance.assignedOfficer, grievance._id, grievance.grievanceId).catch(e => console.error(e));
        
        // Send SLA Warning SMS to assigned officer
        const officerDoc = assignedUser || (await User.findById(grievance.assignedOfficer).lean());
        if (officerDoc?.phone) {
          const deadlineDate = new Date(grievance.createdAt.getTime() + slaMs);
          const formattedDeadline = moment(deadlineDate).format("DD-MM-YYYY hh:mm A");
          SmsService.sendSlaWarning(officerDoc.phone, grievance.grievanceId, formattedDeadline).catch(e =>
            console.error("[Cron SLA Warning SMS Error]:", e?.message)
          );
        }

        grievance.slaWarningSent = true;
        await grievance.save();
      }
    }
  } catch (error) {
    console.error("[Cron Error] checkAndEscalateGrievances:", error);
  }
};

import { sendDailyFieldVisitReminders } from "./fieldVisitReminder.cron.js";
import { fetchUnreadEmailsAndAssign } from "../modules/imapEmail/imapEmail.service.js";
import { syncPendingExternalGrievances } from "./externalSync.cron.js";

export const initCronJobs = () => {
  console.log("[Cron] Initializing background jobs...");

  // Escalation check — every 1 minute
  setInterval(async () => {
    await checkAndEscalateGrievances();
  }, 60 * 1000);

  // Field visit daily reminder — runs at 8:00 AM IST
  let lastReminderDate = "";
  setInterval(async () => {
    const now = new Date();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    const today = now.toDateString();

    if (hours === 8 && minutes === 0 && lastReminderDate !== today) {
      lastReminderDate = today;
      console.log("[Cron] Running daily field visit reminders...");
      await sendDailyFieldVisitReminders();
    }
  }, 60 * 1000);

  // IMAP Unread Emails Check — every 5 seconds
  setInterval(async () => {
    await fetchUnreadEmailsAndAssign();
  }, 5 * 1000);

  // External Grievance Sync Check — every 2 minutes (and on initial startup)
  setTimeout(async () => {
    await syncPendingExternalGrievances().catch(err => console.error("[Cron Error] initial syncPendingExternalGrievances:", err));
  }, 10 * 1000);

  setInterval(async () => {
    await syncPendingExternalGrievances().catch(err => console.error("[Cron Error] syncPendingExternalGrievances:", err));
  }, 2 * 60 * 1000);
};
