import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { requireOrgContext, OrgRequest } from "../middleware/orgContext";
import { isShreyaCarsNonAdmin } from "../utils/shreyaCarsOrg";
import { forbidden } from "../utils/response";
import { listQuotations, getQuotationStats, getQuotation, createQuotation, updateQuotationStatus, deleteQuotation } from "../controllers/quotation.controller";

const router = Router();
router.use(authenticate, requireOrgContext);

// Shreya Cars keeps Quotations to its admin login (Owner/Admin); its other
// logins don't get the module and are refused here even by direct URL.
// Other orgs are unaffected.
router.use(async (req, res, next) => {
  try {
    const r = req as OrgRequest;
    if (await isShreyaCarsNonAdmin(r.organizationId!, r.memberRole)) { forbidden(res, "Only the admin login can use Quotations."); return; }
    next();
  } catch (e) { next(e); }
});

router.get("/stats",       getQuotationStats);
router.get("/",            listQuotations);
router.post("/",           createQuotation);
router.get("/:id",         getQuotation);
router.patch("/:id/status", updateQuotationStatus);
router.delete("/:id",      deleteQuotation);

export default router;
