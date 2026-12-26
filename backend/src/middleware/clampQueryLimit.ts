import { Request, Response, NextFunction } from "express";

// Upper bound for any list endpoint's ?limit=. Most controllers pass the
// client's value straight into Prisma's `take`, so without this one request
// (?limit=1000000) could pull an entire table into memory and tie up a
// database connection for seconds — a cheap way to make the whole app lag
// for everyone. The frontend never asks for more than 1000 (its biggest
// pickers/exports), so this changes nothing for real users.
export const MAX_QUERY_LIMIT = 1000;

// Express 5 re-parses req.query from req.url on every access (it's a getter,
// not a stored object), so the clamp has to rewrite the URL itself.
export function clampQueryLimit(req: Request, _res: Response, next: NextFunction): void {
  const q = req.url.indexOf("?");
  if (q === -1 || !/(?:^|&)limit=/.test(req.url.slice(q + 1))) { next(); return; }
  const params = new URLSearchParams(req.url.slice(q + 1));
  const raw = params.get("limit");
  const n = raw === null ? NaN : Number(raw);
  if (Number.isFinite(n) && n > MAX_QUERY_LIMIT) {
    params.set("limit", String(MAX_QUERY_LIMIT));
    req.url = `${req.url.slice(0, q)}?${params.toString()}`;
  }
  next();
}
