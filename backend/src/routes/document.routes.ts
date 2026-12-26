import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { requireOrgContext } from "../middleware/orgContext";
import { requirePermission } from "../middleware/requirePermission";
import { prisma } from "../lib/prisma";
import type { Response, NextFunction } from "express";
import type { OrgRequest } from "../middleware/orgContext";
import {
  upload,
  uploadDocuments,
  listDocuments,
  getDocumentStats,
  downloadDocument,
  deleteDocument,
} from "../controllers/document.controller";

const router = Router();

function allowOwnUploadOr(fallback: (req: OrgRequest, res: Response, next: NextFunction) => void) {
  return async (req: OrgRequest, res: Response, next: NextFunction) => {
    try {
      const own = await prisma.document.findFirst({
        where: { id: req.params.id as string, organizationId: req.organizationId!, uploadedById: req.userId! },
        select: { id: true },
      });
      if (own) { next(); return; }
    } catch { /* fall through to the normal permission check */ }
    fallback(req, res, next);
  };
}
router.use(authenticate, requireOrgContext);

router.get("/stats",                getDocumentStats);
router.get("/",                     listDocuments);
router.post("/", requirePermission("documents:create"), upload.array("files", 10), uploadDocuments);
router.get("/:id/download",         downloadDocument);
// Managers and above may delete any document; anyone may delete a file they
// uploaded themselves (e.g. a salesperson who attached the wrong PDF).
router.delete("/:id", allowOwnUploadOr(requirePermission("documents:delete")), deleteDocument);

export default router;
