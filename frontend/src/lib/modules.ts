// Central registry of all BusinessOS modules.
// The `key` is stored in enabledModules[] in the DB.

export interface ModuleDefinition {
  key: string;
  label: string;
  description: string;
  href: string;
  category: "core" | "operations" | "growth" | "industry" | "hospitality";
  iconName: string;        // lucide icon name (used as label for dynamic import)
  accentColor: string;     // CSS color for icon
  accentBg: string;        // rgba bg
  accentBorder: string;    // rgba border
  defaultFor: string[];    // businessType values that pre-select this module
  restricted?: boolean;    // super-admin-grant-only — hidden from self-service org creation/module requests
}

export const ALL_MODULES: ModuleDefinition[] = [
  // ── CORE ──────────────────────────────────────────────────────
  {
    key: "CRM",
    label: "CRM & Contacts",
    description: "Manage customers, suppliers, contacts and communication history.",
    href: "/crm",
    category: "core",
    iconName: "Users",
    accentColor: "#818CF8",
    accentBg: "rgba(99,102,241,0.12)",
    accentBorder: "rgba(99,102,241,0.25)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","RETAIL","ECOMMERCE","IT_SOFTWARE","IT_SERVICES","HEALTHCARE","EDUCATION","REAL_ESTATE","FOOD_BEVERAGE","LOGISTICS","FINANCE","CONSULTING","MEDIA","AGRICULTURE","HOSPITALITY","LEGAL","NGO","OTHER"],
  },
  {
    key: "INVENTORY",
    label: "Inventory & Stock",
    description: "Products, stock levels, categories, units and reorder alerts.",
    href: "/inventory",
    category: "core",
    iconName: "Package",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","RETAIL","ECOMMERCE","FOOD_BEVERAGE","LOGISTICS","AGRICULTURE"],
  },
  {
    key: "PURCHASE",
    label: "Purchase & Procurement",
    description: "Purchase orders, vendor management and goods receipt notes.",
    href: "/purchase",
    category: "core",
    iconName: "ShoppingCart",
    accentColor: "#C084FC",
    accentBg: "rgba(139,92,246,0.12)",
    accentBorder: "rgba(139,92,246,0.25)",
    defaultFor: ["TRADING","MANUFACTURING","RETAIL","FOOD_BEVERAGE","AGRICULTURE","LOGISTICS"],
  },
  {
    key: "STORE",
    label: "Store (Inward)",
    description: "Record incoming goods, GRN entries, material receipts and inward register.",
    href: "/store",
    category: "core",
    iconName: "PackageOpen",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","LOGISTICS","AGRICULTURE"],
  },
  {
    key: "DISPATCH",
    label: "Dispatch (Outward)",
    description: "Dispatch register, sales orders, shipments and delivery tracking.",
    href: "/dispatch",
    category: "core",
    iconName: "Truck",
    accentColor: "#FBBF24",
    accentBg: "rgba(245,158,11,0.1)",
    accentBorder: "rgba(245,158,11,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","LOGISTICS","AGRICULTURE"],
  },
  {
    key: "ACCOUNTS",
    label: "Accounts & Finance",
    description: "Invoices, payments, expense tracking, ledger and P&L reports.",
    href: "/accounts",
    category: "core",
    iconName: "Receipt",
    accentColor: "#F87171",
    accentBg: "rgba(239,68,68,0.08)",
    accentBorder: "rgba(239,68,68,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","RETAIL","ECOMMERCE","IT_SOFTWARE","IT_SERVICES","HEALTHCARE","EDUCATION","REAL_ESTATE","FOOD_BEVERAGE","LOGISTICS","FINANCE","CONSULTING","MEDIA","AGRICULTURE","HOSPITALITY","LEGAL","NGO","OTHER"],
  },
  {
    key: "RECEPTIONIST",
    label: "Receptionist",
    description: "Visitor check-in/check-out log and courier/package register — works for any business.",
    href: "/receptionist",
    category: "core",
    iconName: "ClipboardCheck",
    accentColor: "#22D3EE",
    accentBg: "rgba(34,211,238,0.1)",
    accentBorder: "rgba(34,211,238,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","RETAIL","ECOMMERCE","IT_SOFTWARE","IT_SERVICES","HEALTHCARE","EDUCATION","REAL_ESTATE","FOOD_BEVERAGE","LOGISTICS","FINANCE","CONSULTING","MEDIA","AGRICULTURE","HOSPITALITY","LEGAL","NGO","OTHER"],
  },
  // ── OPERATIONS ────────────────────────────────────────────────
  {
    key: "POS",
    label: "Point of Sale",
    description: "Retail shop billing, cash register, daily sales and receipts.",
    href: "/pos",
    category: "operations",
    iconName: "ShoppingBag",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["RETAIL","FOOD_BEVERAGE","HOSPITALITY"],
  },
  {
    key: "WAREHOUSE",
    label: "Warehouse Management",
    description: "Multi-location stock, bin management, transfers and audits.",
    href: "/warehouse",
    category: "operations",
    iconName: "Warehouse",
    accentColor: "#FBBF24",
    accentBg: "rgba(245,158,11,0.1)",
    accentBorder: "rgba(245,158,11,0.2)",
    defaultFor: ["MANUFACTURING","TRADING","LOGISTICS","IMPORT","EXPORT","IMPORT_EXPORT"],
  },
  {
    key: "HR",
    label: "HR & Payroll",
    description: "Employee records, attendance tracking and salary processing.",
    href: "/hr",
    category: "operations",
    iconName: "UserCheck",
    accentColor: "#818CF8",
    accentBg: "rgba(99,102,241,0.12)",
    accentBorder: "rgba(99,102,241,0.25)",
    defaultFor: ["MANUFACTURING","IT_SOFTWARE","IT_SERVICES","HEALTHCARE","EDUCATION","FOOD_BEVERAGE","HOSPITALITY","CONSULTING","MEDIA","NGO","LEGAL"],
  },
  {
    key: "PROJECTS",
    label: "Projects & Tasks",
    description: "Project management, task assignments, deadlines and progress.",
    href: "/projects",
    category: "operations",
    iconName: "Kanban",
    accentColor: "#C084FC",
    accentBg: "rgba(139,92,246,0.12)",
    accentBorder: "rgba(139,92,246,0.25)",
    defaultFor: ["IT_SOFTWARE","IT_SERVICES","REAL_ESTATE","CONSULTING","MEDIA","EDUCATION","NGO","LEGAL"],
  },
  // ── GROWTH ────────────────────────────────────────────────────
  {
    key: "MARKETING",
    label: "Leads & Marketing",
    description: "Lead pipeline, follow-up reminders and email campaign tracking.",
    href: "/marketing",
    category: "growth",
    iconName: "Megaphone",
    accentColor: "#F87171",
    accentBg: "rgba(239,68,68,0.08)",
    accentBorder: "rgba(239,68,68,0.2)",
    defaultFor: ["IT_SOFTWARE","IT_SERVICES","REAL_ESTATE","CONSULTING","MEDIA","ECOMMERCE","HOSPITALITY"],
  },
  {
    key: "SUPPORT",
    label: "Customer Support",
    description: "Helpdesk tickets, SLA tracking and customer issue resolution.",
    href: "/support",
    category: "growth",
    iconName: "HeadphonesIcon",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["IT_SOFTWARE","IT_SERVICES","ECOMMERCE","HEALTHCARE","HOSPITALITY","FINANCE"],
  },
  {
    key: "ECOMMERCE",
    label: "E-commerce",
    description: "Connect Shopify, WooCommerce and sync online orders automatically.",
    href: "/ecommerce",
    category: "growth",
    iconName: "Globe",
    accentColor: "#FBBF24",
    accentBg: "rgba(245,158,11,0.1)",
    accentBorder: "rgba(245,158,11,0.2)",
    defaultFor: ["ECOMMERCE","RETAIL"],
  },
  {
    key: "REPORTS",
    label: "Reports & Analytics",
    description: "Custom dashboards, financial reports and export to Excel/PDF.",
    href: "/reports",
    category: "growth",
    iconName: "BarChart3",
    accentColor: "#818CF8",
    accentBg: "rgba(99,102,241,0.12)",
    accentBorder: "rgba(99,102,241,0.25)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT","TRADING","MANUFACTURING","RETAIL","ECOMMERCE","IT_SOFTWARE","IT_SERVICES","HEALTHCARE","FINANCE","CONSULTING","AGRICULTURE","LOGISTICS"],
  },
  // ── INDUSTRY SPECIFIC ─────────────────────────────────────────
  {
    key: "IMPORT_EXPORT_SUITE",
    label: "Import/Export Suite",
    description: "Letter of Credit, custom docs, IEC management, Incoterms and HS codes.",
    href: "/import-export",
    category: "industry",
    iconName: "Container",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["IMPORT","EXPORT","IMPORT_EXPORT"],
  },
  {
    key: "RETAIL_FASHION",
    label: "Retail & Fashion",
    description: "Size/color variants, collections, boutique POS, returns and style tracking.",
    href: "/retail",
    category: "industry",
    iconName: "Shirt",
    accentColor: "#C084FC",
    accentBg: "rgba(139,92,246,0.12)",
    accentBorder: "rgba(139,92,246,0.25)",
    defaultFor: ["RETAIL","ECOMMERCE"],
  },
  {
    key: "TELECALLING",
    label: "Tele-calling",
    description: "Call center operations — call logs, scripts, DNC lists and dialer campaigns.",
    href: "/telecalling",
    category: "industry",
    iconName: "Phone",
    accentColor: "#34D399",
    accentBg: "rgba(16,185,129,0.1)",
    accentBorder: "rgba(16,185,129,0.2)",
    defaultFor: ["IT_SERVICES","CONSULTING","REAL_ESTATE","FINANCE"],
  },
  {
    key: "SERVICES",
    label: "Services Company",
    description: "Service catalog, AMC contracts, knowledge base and internal messaging.",
    href: "/services",
    category: "industry",
    iconName: "Briefcase",
    accentColor: "#FBBF24",
    accentBg: "rgba(245,158,11,0.1)",
    accentBorder: "rgba(245,158,11,0.2)",
    defaultFor: ["IT_SERVICES","CONSULTING","LEGAL","MEDIA"],
  },
  {
    key: "STOCK_MARKET",
    label: "Stock Market Advisory",
    description: "Trade calls, research reports, advisory subscriptions and KYC management.",
    href: "/stock-market",
    category: "industry",
    iconName: "TrendingUp",
    accentColor: "#F87171",
    accentBg: "rgba(239,68,68,0.08)",
    accentBorder: "rgba(239,68,68,0.2)",
    defaultFor: ["FINANCE"],
  },
  {
    key: "HEALTH",
    label: "Health & Clinic",
    description: "Patient registration, OPD visits, prescriptions and lab reports.",
    href: "/health",
    category: "industry",
    iconName: "Heart",
    accentColor: "#F87171",
    accentBg: "rgba(239,68,68,0.08)",
    accentBorder: "rgba(239,68,68,0.2)",
    defaultFor: ["HEALTHCARE"],
  },
  // ── FOOD & HOSPITALITY ────────────────────────────────────────
  {
    key: "RESTAURANT",
    label: "Restaurant POS",
    description: "Table management, KOT, billing, menu builder, raw material tracking and food supplier management.",
    href: "/restaurant",
    category: "hospitality",
    iconName: "UtensilsCrossed",
    accentColor: "#F97316",
    accentBg: "rgba(249,115,22,0.1)",
    accentBorder: "rgba(249,115,22,0.2)",
    defaultFor: ["FOOD_BEVERAGE", "HOSPITALITY"],
  },
  {
    key: "HOTEL",
    label: "Hotel / Resort",
    description: "Room management, guest profiles, bookings, check-in/out, housekeeping and revenue tracking.",
    href: "/hotel",
    category: "hospitality",
    iconName: "Hotel",
    accentColor: "#0EA5E9",
    accentBg: "rgba(14,165,233,0.1)",
    accentBorder: "rgba(14,165,233,0.2)",
    defaultFor: ["HOSPITALITY"],
  },
  {
    key: "WBA",
    label: "Service Delivery Pipeline",
    description: "Sales-to-delivery pipeline for consulting engagements — VAPT, GRC, SOC, Digital Forensics, Awareness Training and Coaching projects, from accepted quotation to sign-off.",
    href: "/wba",
    category: "industry",
    iconName: "ShieldCheck",
    accentColor: "#2FB8A6",
    accentBg: "rgba(47,184,166,0.1)",
    accentBorder: "rgba(47,184,166,0.2)",
    defaultFor: ["IT_SERVICES", "CONSULTING"],
  },
  {
    key: "CARS",
    label: "Car Resale",
    description: "Buyer and seller leads, pre-orders, vehicle records, warranty and insurance tracking, follow-ups, do-not-call controls and monthly reports.",
    href: "/cars",
    category: "industry",
    iconName: "Car",
    accentColor: "#38BDF8",
    accentBg: "rgba(56,189,248,0.1)",
    accentBorder: "rgba(56,189,248,0.2)",
    defaultFor: [], // not auto-selected for any business type — enabled explicitly per org
    restricted: true, // only the super admin can grant this, at org-creation time or via module-request approval
  },
  {
    key: "TAILORING",
    label: "Tailoring & Boutique",
    description: "Customer measurement profiles, made-to-order garment tracking from cutting through delivery, and trial/fitting scheduling for tailors and boutiques.",
    href: "/tailoring",
    category: "industry",
    iconName: "Scissors",
    accentColor: "#F472B6",
    accentBg: "rgba(244,114,182,0.1)",
    accentBorder: "rgba(244,114,182,0.2)",
    defaultFor: [], // not auto-selected for any business type — enabled explicitly per org
    restricted: true, // only the super admin can grant this, at org-creation time or via module-request approval
  },
  {
    // The /quotations page as a module of its own, for orgs that don't use
    // the CRM/Sales group it otherwise lives in (e.g. Car Resale dealers).
    // Orgs with CRM/Dispatch/Marketing already reach it from that group.
    key: "QUOTATIONS",
    label: "Quotations",
    description: "Create quotations for customers, print or save them as PDF, and send them on WhatsApp.",
    href: "/quotations",
    category: "operations",
    iconName: "FileText",
    accentColor: "#818CF8",
    accentBg: "rgba(129,140,248,0.1)",
    accentBorder: "rgba(129,140,248,0.2)",
    defaultFor: [], // not auto-selected for any business type — enabled explicitly per org
    restricted: true, // only the super admin can grant this, at org-creation time or via module-request approval
  },
];

export const MODULE_CATEGORIES = [
  { key: "core",        label: "Core Business",       desc: "Essential modules for day-to-day operations" },
  { key: "operations",  label: "Operations",          desc: "Advanced operational management" },
  { key: "growth",      label: "Growth & Support",    desc: "Scale your business and serve customers better" },
  { key: "industry",    label: "Industry Specific",   desc: "Tailored for your business type" },
  { key: "hospitality", label: "Food & Hospitality",  desc: "Restaurant POS, hotel & resort management" },
] as const;

// Returns the default modules for a given businessType
export function getDefaultModules(businessType: string): string[] {
  return ALL_MODULES
    .filter((m) => m.defaultFor.includes(businessType))
    .map((m) => m.key);
}

// Sidebar nav items for enabled modules (always includes Dashboard).
// Must use hasModuleAccess, not a plain .includes() — a Cars section-scoped
// user's grant list holds "CARS.BUYER" etc., never the bare "CARS" key, so a
// plain .includes("CARS") always misses it and drops Cars out of the sidebar
// entirely for exactly the users who need it most. (hasModuleAccess is a
// function declaration further down this file — hoisted, safe to call here.)
export function getNavModules(enabledModules: string[]): ModuleDefinition[] {
  if (!enabledModules || enabledModules.length === 0) return ALL_MODULES;
  return ALL_MODULES.filter((m) => hasModuleAccess(enabledModules, m.key));
}

// Some modules (currently just Cars — see CARS_SECTIONS below) are
// independently grantable by sub-section: a user can hold "CARS.BUYER"
// without holding the whole-module "CARS" key. A plain `.includes(key)`
// check would then wrongly hide that module everywhere (sidebar, dashboard
// widgets) for a section-scoped user. Use this instead of `.includes()`
// anywhere a user's moduleAccess list is checked against a module key.
export function hasModuleAccess(moduleAccess: string[], key: string): boolean {
  return moduleAccess.includes(key) || moduleAccess.some((m) => m.startsWith(`${key}.`));
}

// Cars module sub-sections — mirrors backend CarsSection /
// CARS_SECTION_LABEL (backend/src/middleware/requireModuleAccess.ts).
// Granting "CARS.<key>" gives a user just that section; granting the plain
// "CARS" key (or OWNER/ADMIN) still gives every section, unchanged.
export const CARS_SECTIONS = [
  { key: "BUYER", label: "Buyer Leads" },
  { key: "SELLER", label: "Seller Leads" },
  { key: "PRE_ORDER", label: "Pre-order" },
  { key: "VEHICLES_INSURANCE", label: "Vehicles & Insurance" },
] as const;
export type CarsSectionKey = (typeof CARS_SECTIONS)[number]["key"];

// Any module-picker checkbox grid built from ALL_MODULES (employee creation,
// invite flow, the admin access matrix) should offer Cars as three separate
// tick-boxes instead of one all-or-nothing checkbox, so an admin can grant
// e.g. just Vehicles & Insurance to one hire and just Buyer Leads to
// another. Replaces the single "CARS" ModuleDefinition with three synthetic
// ones carrying moduleKey "CARS.<SECTION>" — same shape, so existing
// rendering code (checkbox label/key/colors) needs no structural change.
export function expandCarsModule(modules: ModuleDefinition[]): ModuleDefinition[] {
  return modules.flatMap((m) => {
    if (m.key !== "CARS") return [m];
    return CARS_SECTIONS.map((section) => ({
      ...m,
      key: `CARS.${section.key}`,
      label: `Car Resale — ${section.label}`,
    }));
  });
}

// Business types offered when the super admin creates an organisation (must
// match the BusinessType enum in backend/prisma/schema.prisma).
export const BUSINESS_TYPES = [
  { value: "IMPORT_EXPORT", label: "Import & Export" },
  { value: "TRADING", label: "Trading / Distribution" },
  { value: "MANUFACTURING", label: "Manufacturing" },
  { value: "RETAIL", label: "Retail Store" },
  { value: "ECOMMERCE", label: "E-commerce" },
  { value: "FOOD_BEVERAGE", label: "Food & Beverage / Restaurant" },
  { value: "HOSPITALITY", label: "Hospitality / Hotel" },
  { value: "IT_SOFTWARE", label: "IT / Software Product" },
  { value: "IT_SERVICES", label: "IT Services" },
  { value: "CONSULTING", label: "Consulting" },
  { value: "HEALTHCARE", label: "Healthcare / Clinic" },
  { value: "EDUCATION", label: "Education" },
  { value: "REAL_ESTATE", label: "Real Estate" },
  { value: "LOGISTICS", label: "Logistics" },
  { value: "FINANCE", label: "Finance" },
  { value: "OTHER", label: "Other" },
];
