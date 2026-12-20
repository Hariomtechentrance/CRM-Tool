// Downloads the free DB-IP "IP to City Lite" database (CC BY 4.0, no account
// needed) used to show the approximate location of logins. Runs as part of
// `npm run build`; it never fails the build — without the file, locations
// are simply left blank. Skipped when the file is less than 35 days old.
// Licence: https://db-ip.com/db/download/ip-to-city-lite (attribution: "IP Geolocation by DB-IP").
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../geoip");
const target = path.join(dir, "dbip-city-lite.mmdb");
const MAX_AGE_DAYS = 35;

if (process.env.GEOIP_SKIP_DOWNLOAD === "1") { console.log("[geoip] download skipped (GEOIP_SKIP_DOWNLOAD=1)"); process.exit(0); }
try {
  const age = (Date.now() - fs.statSync(target).mtimeMs) / 86_400_000;
  if (age < MAX_AGE_DAYS) { console.log(`[geoip] database is ${Math.floor(age)} days old — keeping it`); process.exit(0); }
} catch { /* not downloaded yet */ }

const months = [0, 1].map((back) => {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - back);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
});

fs.mkdirSync(dir, { recursive: true });
for (const month of months) {
  const url = `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok || !res.body) { console.warn(`[geoip] ${month}: HTTP ${res.status}`); continue; }
    const tmp = `${target}.download`;
    await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
    fs.renameSync(tmp, target);
    console.log(`[geoip] downloaded ${month} (${Math.round(fs.statSync(target).size / 1e6)} MB)`);
    process.exit(0);
  } catch (e) {
    console.warn(`[geoip] ${month}: ${e.message}`);
  }
}
console.warn("[geoip] could not download the location database — login locations will be blank");
process.exit(0);
