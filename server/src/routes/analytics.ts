import { Router, type RequestHandler, type Response } from "express";
import { analyticsOverviewQuerySchema } from "../schemas/analytics";
import { requireBusinessMembership } from "../middleware/require-business-membership";
import type { BusinessStore } from "../services/business-store";
import type { AnalyticsStore } from "../services/analytics-store";
import type { BusinessRole } from "../types/business";

const requireAnalyticsRoles = (...allowedRoles: BusinessRole[]): RequestHandler =>
  (req, res, next) => {
    const membership = req.businessMembership;
    if (!membership || membership.businessId !== req.params.businessId) {
      res.status(403).json({ success: false, message: "Business membership required" });
      return;
    }
    if (!allowedRoles.includes(membership.role)) {
      res.status(403).json({ success: false, message: "Insufficient business role" });
      return;
    }
    next();
  };

function invalidInputResponse(
  res: Response,
  message: string,
  issues: Array<{ path: PropertyKey[]; message: string }>,
): void {
  res.status(400).json({
    success: false,
    message,
    errors: issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  });
}

export const createAnalyticsRouter = (
  analyticsStore: AnalyticsStore,
  businessStore: BusinessStore,
) => {
  const router = Router({ mergeParams: true });
  router.use(requireBusinessMembership(businessStore));

  // All four roles can read analytics
  router.get(
    "/overview",
    requireAnalyticsRoles("owner", "admin", "staff", "viewer"),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      if (!businessId) {
        res.status(403).json({ success: false, message: "Business membership required" });
        return;
      }

      const query = analyticsOverviewQuerySchema.safeParse(req.query);
      if (!query.success) {
        invalidInputResponse(res, "Invalid query parameters", query.error.issues);
        return;
      }

      try {
        const overview = await analyticsStore.getOverview(businessId, query.data);
        res.json({ success: true, overview });
      } catch {
        console.error("[Analytics] Overview retrieval failed");
        res.status(500).json({ success: false, message: "Unable to load analytics" });
      }
    },
  );

  return router;
};
