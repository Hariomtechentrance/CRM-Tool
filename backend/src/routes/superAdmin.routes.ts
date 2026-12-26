import { Router } from "express";
import { authenticate } from "../middleware/auth";
import { requireSuperAdmin } from "../middleware/superAdmin";
import {
  getSuperAdminStats, listAllOrganizations, getOrganizationDetail,
  updateOrganization, listAllUsers, createUser, toggleUserActive, makeSuperAdmin,
  adminDisable2FA, listModuleRequests, resolveModuleRequest,
} from "../controllers/superAdmin.controller";
import { listDemoRequests, updateDemoRequest } from "../controllers/contact.controller";
import {
  getOrgLogins, getUserLoginActivity, superAdminSignOutDevice, superAdminSignOutAll, superAdminResetPassword,
} from "../controllers/superAdminLogins.controller";
import {
  getSecurityOverview, listIncidents, reviewIncident, listBlocked, blockAddress, unblockAddress,
  listTrusted, addTrusted, removeTrusted, listLockedAccounts, unlockAccount,
  pushStatus, pushSubscribe, sendTestAlert,
} from "../controllers/securityMonitor.controller";

const router = Router();
router.use(authenticate, requireSuperAdmin);

router.get("/stats",         getSuperAdminStats);
router.get("/organizations", listAllOrganizations);
router.get("/organizations/:id", getOrganizationDetail);
router.patch("/organizations/:id", updateOrganization);
router.get("/users",         listAllUsers);
router.post("/users",        createUser);
router.patch("/users/:id/toggle-active", toggleUserActive);
router.patch("/users/:id/super-admin",   makeSuperAdmin);
router.post("/users/:id/disable-2fa",    adminDisable2FA);

// Logins & Devices — who is signed in where, login history, sign out, reset password
router.get("/organizations/:id/logins",           getOrgLogins);
router.get("/users/:id/login-activity",           getUserLoginActivity);
router.delete("/users/:id/sessions/:sessionId",   superAdminSignOutDevice);
router.delete("/users/:id/sessions",              superAdminSignOutAll);
router.post("/users/:id/reset-password",          superAdminResetPassword);

// Demo / access requests from landing page
// Attack monitor — Security page
router.get("/security/overview",                  getSecurityOverview);
router.get("/security/incidents",                 listIncidents);
router.patch("/security/incidents/:id/review",    reviewIncident);
router.get("/security/blocked",                   listBlocked);
router.post("/security/block",                    blockAddress);
router.post("/security/unblock",                  unblockAddress);
router.get("/security/trusted",                   listTrusted);
router.post("/security/trusted",                  addTrusted);
router.delete("/security/trusted/:id",            removeTrusted);
router.get("/security/locked-accounts",           listLockedAccounts);
router.post("/security/locked-accounts/:id/unlock", unlockAccount);
router.get("/security/push",                      pushStatus);
router.post("/security/push/subscribe",           pushSubscribe);
router.post("/security/test-alert",               sendTestAlert);

router.get("/demo-requests",         listDemoRequests);
router.patch("/demo-requests/:id",   updateDemoRequest);

// Org module requests — approve/deny an org gaining a new module
router.get("/module-requests",       listModuleRequests);
router.patch("/module-requests/:id", resolveModuleRequest);

export default router;
