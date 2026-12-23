import { Router } from "express";
import { TaskController } from "./task.controller.js";
import { authProtect } from "../../middlewares/authMiddleware.js";
import { authorizeRoles } from "../../middlewares/rbacMiddleware.js";
import { ROLES } from "../../config/roles.config.js";

const router = Router();

router.use(authProtect, authorizeRoles(ROLES.CCE));

router.post("/", TaskController.createTask);
router.get("/", TaskController.getMyTasks);
router.get("/:id", TaskController.getTaskById);
router.patch("/:id", TaskController.updateTask);
router.patch("/:id/toggle", TaskController.toggleTaskCompletion);
router.delete("/:id", TaskController.deleteTask);

export default router;
