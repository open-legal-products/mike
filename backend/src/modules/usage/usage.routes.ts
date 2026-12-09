// HTTP layer for the usage module — GET /usage (JSON).
//
// ?org_id=<id> reads an organization's usage (everyone's for its owners and
// admins, the caller's own for a member); without it, the caller's usage in
// Personal. ?from= and ?to= bound the range (YYYY-MM-DD or ISO 8601; the end
// is exclusive); without them it is the current calendar month (UTC).

import { Router } from "express";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { sendServiceFailure } from "../../lib/serviceResult";
import { getApiKeyUsage } from "./usage.service";

export const usageRouter = Router();
usageRouter.use(requireAuth);

usageRouter.get("/", asyncRoute(async (req, res) => {
  const result = await getApiKeyUsage(createServerSupabase(), {
    userId: res.locals.userId as string,
    query: req.query as Record<string, unknown>,
  });
  if (!result.ok) return void sendServiceFailure(res, result);
  res.json(result.data);
}));

usageRouter.use(routerErrorHandler("[usage]"));
