import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { requireOrgContext } from "../middleware/orgContext";
import {
  listLeads, getLead, createLead, updateLead, deleteLead, addLeadActivity,
  listCampaigns, createCampaign, getLeadStats, exportLeads, getTeamPerformance, getActivityFeed, getLeadFilterOptions,
  bulkImportLeads, convertLeadToDeal,
} from "../controllers/leads.controller";

const router = Router();
router.use(authenticate, requireOrgContext);

router.get("/stats",           getLeadStats);
router.get("/export",          exportLeads);
router.get("/team",            getTeamPerformance);
router.get("/activity-feed",   getActivityFeed);
router.get("/filter-options",  getLeadFilterOptions);
router.get("/campaigns",       listCampaigns);
router.post("/campaigns",      createCampaign);
router.post("/bulk-import",    bulkImportLeads);

router.get("/",                listLeads);
router.post("/",               createLead);
router.get("/:id",             getLead);
router.patch("/:id",           updateLead);
router.delete("/:id",          deleteLead);
router.post("/:id/activities", addLeadActivity);
router.post("/:id/convert",    convertLeadToDeal);

export default router;
