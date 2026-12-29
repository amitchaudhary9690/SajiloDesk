import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireBusinessMembership } from "../middleware/require-business-membership";
import type { BusinessStore } from "../services/business-store";
import { businessIdSchema } from "../schemas/business";
import type { ActionCenterService } from "../services/action-center";

export const createDashboardRouter = (
  actionCenterService: ActionCenterService,
  businessStore: BusinessStore,
  authenticate: RequestHandler,
) => {
  const router = Router({ mergeParams: true });
  router.use(authenticate);
  router.use(requireBusinessMembership(businessStore));

  router.get("/recommendations", async (req: Request, res: Response) => {
    const businessId = businessIdSchema.safeParse(req.params.businessId);
    if (!businessId.success) {
      res.status(400).json({ success: false, message: "Invalid business ID" });
      return;
    }

    try {
      const recommendations =
        await actionCenterService.getRecommendations(businessId.data);
      res.json({ success: true, recommendations });
    } catch (error) {
      console.error("[Dashboard] Failed to load recommendations", error);
      res.status(500).json({
        success: false,
        message: "Unable to load business recommendations",
      });
    }
  });

  return router;
};
