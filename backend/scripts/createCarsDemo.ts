/**
 * Create or update a production demo tenant with every BusinessOS module.
 *
 * Run from backend/ with:
 *   npx ts-node --transpile-only scripts/createCarsDemo.ts
 *
 * Loads backend/.env.production, verifies it targets the configured Neon host,
 * then requires the operator to type CREATE before writing anything.
 */

import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";
import * as bcrypt from "bcryptjs";
import * as dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

const envPath = resolve(__dirname, "../.env.production");
const productionEnv = dotenv.parse(readFileSync(envPath));
const productionUrl = productionEnv.DATABASE_URL;
if (!productionUrl) throw new Error(`DATABASE_URL is missing from ${envPath}`);

const expectedHost = new URL(productionUrl).hostname;
if (!expectedHost.endsWith("neon.tech")) {
  throw new Error(`Refusing to run: production DATABASE_URL host is not Neon (${expectedHost})`);
}

// This script is specifically for production. Ignore any DATABASE_URL that
// the shell or another dotenv hook may have loaded (often the local .env).
process.env.DATABASE_URL = productionUrl;

const ORG_NAME = "Car Modules Demo";
const ORG_SLUG = "car-modules-demo";
const DEMO_EMAIL = "techentrance@gmail.com";
const DEMO_URL = "https://busiinessos.co.in";
const ALL_MODULE_KEYS = [
  "CRM",
  "INVENTORY",
  "PURCHASE",
  "STORE",
  "DISPATCH",
  "ACCOUNTS",
  "RECEPTIONIST",
  "POS",
  "WAREHOUSE",
  "HR",
  "PROJECTS",
  "MARKETING",
  "SUPPORT",
  "ECOMMERCE",
  "REPORTS",
  "IMPORT_EXPORT_SUITE",
  "RETAIL_FASHION",
  "TELECALLING",
  "SERVICES",
  "STOCK_MARKET",
  "HEALTH",
  "RESTAURANT",
  "HOTEL",
  "WBA",
  "CARS",
  "TAILORING",
  "CARS.BUYER",
  "CARS.SELLER",
  "CARS.PRE_ORDER",
  "CARS.VEHICLES_INSURANCE",
];

function ask(question: string): Promise<string> {
  return new Promise((resolveAnswer) => {
    process.stdout.write(question);
    process.stdin.resume();
    process.stdin.once("data", (data) => resolveAnswer(String(data).trim()));
  });
}

async function main() {
  if (!process.stdin.isTTY) throw new Error("Run this command in an interactive terminal.");

  const db = new URL(productionUrl);
  console.log(`\nTarget organization: ${ORG_NAME} (${ORG_SLUG})`);
  console.log(`Owner login: ${DEMO_EMAIL}`);
  console.log(`Production database: ${db.hostname}/${db.pathname.slice(1)}`);
  console.log(`Enabled module keys (${ALL_MODULE_KEYS.length}): ${ALL_MODULE_KEYS.join(", ")}`);
  console.log("CARS grants all Cars sections and features.");
  console.log("Shreya Cars customer records will not be copied.");
  const confirmation = await ask('\nType CREATE to add this organization and login: ');
  if (confirmation !== "CREATE") {
    console.log("No changes made.");
    return;
  }

  const prisma = new PrismaClient();
  let temporaryPassword: string | null = null;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const [existingOrg, existingUser] = await Promise.all([
        tx.organization.findUnique({ where: { slug: ORG_SLUG }, select: { id: true } }),
        tx.user.findUnique({ where: { email: DEMO_EMAIL }, select: { id: true } }),
      ]);
      const org = existingOrg
        ? await tx.organization.update({
            where: { id: existingOrg.id },
            data: { enabledModules: ALL_MODULE_KEYS, isActive: true, email: DEMO_EMAIL },
            select: { id: true, name: true, slug: true },
          })
        : await tx.organization.create({
            data: {
              name: ORG_NAME,
              slug: ORG_SLUG,
              businessType: "RETAIL",
              email: DEMO_EMAIL,
              country: "IN",
              currency: "INR",
              enabledModules: ALL_MODULE_KEYS,
            },
            select: { id: true, name: true, slug: true },
          });

      let user = existingUser;
      if (!user) {
        temporaryPassword = randomBytes(18).toString("base64url");
        user = await tx.user.create({
          data: {
            name: "Cars Demo",
            email: DEMO_EMAIL,
            password: await bcrypt.hash(temporaryPassword, 12),
            isActive: true,
            isEmailVerified: true,
          },
          select: { id: true },
        });
      } else {
        await tx.user.update({ where: { id: user.id }, data: { isActive: true } });
      }

      await tx.organizationMember.upsert({
        where: { userId_organizationId: { userId: user.id, organizationId: org.id } },
        update: { role: "OWNER", isActive: true },
        create: { userId: user.id, organizationId: org.id, role: "OWNER" },
      });

      await tx.userModuleAccess.createMany({
        data: ALL_MODULE_KEYS.map((moduleKey) => ({
          userId: user!.id,
          organizationId: org.id,
          moduleKey,
        })),
        skipDuplicates: true,
      });

      return { org, user, organizationExisted: !!existingOrg, userExisted: !!existingUser };
    });

    console.log("\nDemo access is ready.");
    console.log(`Organization: ${result.org.name} (${result.org.id})`);
    console.log(`Login:        ${DEMO_EMAIL}`);
    if (temporaryPassword) {
      console.log(`Password:     ${temporaryPassword}`);
      console.log("Save this password now; only its hash is stored in the database.");
    } else {
      console.log("Existing password was preserved; use the account's current password.");
    }
    console.log(`All modules enabled: ${ALL_MODULE_KEYS.length}`);
    console.log(`Login page:   ${DEMO_URL}`);
    console.log(`Organization ${result.organizationExisted ? "updated" : "created"}; user ${result.userExisted ? "existing" : "created"}.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(`\nStopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
