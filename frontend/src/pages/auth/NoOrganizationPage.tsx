import { Navigate, useNavigate } from "react-router-dom";
import { Building2, LogOut } from "lucide-react";
import { useAuthStore } from "@/stores/authStore";

// Shown to a login that belongs to no organisation. Organisations (and their
// admin login) are created only from the super-admin panel, and every other
// login by that organisation's admin — so there is nothing to create here.
export default function NoOrganizationPage() {
  const navigate = useNavigate();
  const { isAuthenticated, organizations, user, logout } = useAuthStore();

  if (!isAuthenticated) return <Navigate to="/login" replace />;
  if (user?.isSuperAdmin) return <Navigate to="/super-admin/dashboard" replace />;
  if (organizations.length > 0) return <Navigate to="/dashboard" replace />;

  const signOut = async () => { await logout(); navigate("/login", { replace: true }); };

  return (
    <div style={{ minHeight: "100vh", background: "var(--bg-main)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div style={{ background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 16, padding: "40px 44px", maxWidth: 480, width: "100%", boxShadow: "0 24px 80px rgba(0,0,0,0.5)", textAlign: "center" }}>
        <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 52, height: 52, borderRadius: 14, background: "#6366f118", color: "#818cf8", marginBottom: 16 }}>
          <Building2 size={26} />
        </div>
        <h2 style={{ fontSize: 20, fontWeight: 700, color: "var(--text-primary)", margin: "0 0 10px" }}>Your login isn't part of an organisation</h2>
        <p style={{ fontSize: 14, color: "var(--text-sec)", lineHeight: 1.6, margin: "0 0 8px" }}>
          You're signed in as <strong>{user?.email}</strong>, but no organisation has added this login yet.
        </p>
        <p style={{ fontSize: 13, color: "var(--text-ghost)", lineHeight: 1.6, margin: "0 0 24px" }}>
          Ask your organisation's admin to add you (Admin Panel → Team & Invites). New organisations are set up by the BusinessOS team.
        </p>
        <button onClick={signOut} style={{ display: "inline-flex", alignItems: "center", gap: 8, height: 42, padding: "0 22px", borderRadius: 10, border: "none", cursor: "pointer", background: "linear-gradient(135deg,#6366f1,#8b5cf6)", color: "white", fontSize: 14, fontWeight: 600 }}>
          <LogOut size={15} /> Log out
        </button>
      </div>
    </div>
  );
}
