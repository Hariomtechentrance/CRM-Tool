// Reference data — the exact categories & statuses given for the White Band
// Associate service-delivery pipeline. Kept in its own tiny module (not in
// WBAPage.tsx) so the header and dashboard can use it without pulling the
// whole WBA page into the app's first download.
export const WBA_CATEGORIES: Record<string, string> = {
  VAPT: "VAPT",
  GRC: "GRC",
  SOC: "SOC",
  DIGITAL_FORENSICS: "Digital Forensics",
  AWARENESS_TRAINING: "Awareness Training",
  COACHING: "Coaching",
};

export const WBA_STATUSES: Record<string, { label: string; color: string; bg: string }> = {
  NOT_STARTED: { label: "Not Started", color: "#94a3b8", bg: "#1e293b" },
  STARTED: { label: "Started", color: "#60a5fa", bg: "#1e3a5f" },
  ABOUT_TO_COMPLETE: { label: "About to complete", color: "#fbbf24", bg: "#451a03" },
  AWAITING_CLIENT_CONFIRMATION: { label: "Completed — awaiting client confirmation", color: "#f97316", bg: "#431407" },
  COMPLETED: { label: "Completed", color: "#4ade80", bg: "#14532d" },
};
