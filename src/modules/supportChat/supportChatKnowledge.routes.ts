import { Router } from "express";
import multer from "multer";
import { authProtect } from "../../middlewares/authMiddleware.js";
import { authorizeRoles } from "../../middlewares/rbacMiddleware.js";
import { ROLES } from "../../config/roles.config.js";
import { ApiError } from "../../middlewares/errorHandler.js";
import { SupportChatKnowledgeController } from "./supportChatKnowledge.controller.js";

const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const knowledgeUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB
  },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_DOCUMENT_MIME_TYPES.has(file.mimetype.toLowerCase())) {
      cb(null, true);
      return;
    }
    cb(
      new ApiError({
        status: 400,
        message:
          "Invalid document type. Allowed formats: PDF, TXT, MD, CSV, JSON, DOC, DOCX.",
      })
    );
  },
});

const router = Router();

router.use(authProtect);

// Available to all authenticated users
router.post("/search", SupportChatKnowledgeController.searchKnowledge);

// Admin-only routes
router.use(authorizeRoles(ROLES.ADMIN));

router.get("/", SupportChatKnowledgeController.getKnowledgeStatus);
router.get("/questions", SupportChatKnowledgeController.getKnowledgeQuestions);
router.get("/contacts", SupportChatKnowledgeController.getKnowledgeContacts);
router.get("/documents", SupportChatKnowledgeController.listKnowledgeDocuments);
router.post(
  "/documents",
  knowledgeUpload.array("files", 20),
  SupportChatKnowledgeController.uploadKnowledgeDocument
);
router.delete(
  "/documents/:documentId",
  SupportChatKnowledgeController.deleteKnowledgeDocument
);

export default router;
