import { Router, type RequestHandler } from "express";
import { businessIdSchema, createBusinessSchema } from "../schemas/business";
import type { BusinessStore } from "../services/business-store";
import { requireBusinessMembership } from "../middleware/require-business-membership";
import type { ProductStore } from "../services/product-store";
import { createProductsRouter } from "./products";
import type { OrderStore } from "../services/order-store";
import { createOrdersRouter } from "./orders";
import type { CustomerStore } from "../services/customer-store";
import { createCustomersRouter } from "./customers";
import type { AnalyticsStore } from "../services/analytics-store";
import { createAnalyticsRouter } from "./analytics";

export const createBusinessesRouter = (
  store: BusinessStore,
  authenticate: RequestHandler,
  productStore: ProductStore,
  orderStore: OrderStore,
  analyticsStore: AnalyticsStore,
  customerStore: CustomerStore,
) => {
  const router = Router();
  router.use(authenticate);

  router.use("/:businessId/products", createProductsRouter(productStore, store));
  router.use("/:businessId/orders", createOrdersRouter(orderStore, store));
  router.use(
    "/:businessId/customers",
    createCustomersRouter(customerStore, store, orderStore),
  );
  router.use("/:businessId/analytics", createAnalyticsRouter(analyticsStore, store));

  router.get("/", async (req, res) => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    try {
      const businesses = await store.listBusinessesForUser(uid);
      res.json({ success: true, businesses });
    } catch {
      console.error("[Business] Membership list retrieval failed");
      res.status(500).json({ success: false, message: "Unable to load businesses" });
    }
  });

  router.post("/", async (req, res) => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }

    const input = createBusinessSchema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({
        success: false,
        message: "Invalid business details",
        errors: input.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }

    try {
      const business = await store.createBusiness(uid, input.data);
      res.status(201).json({
        success: true,
        business: { ...business, role: "owner" },
      });
    } catch {
      console.error("[Business] Business creation failed");
      res.status(500).json({ success: false, message: "Unable to create business" });
    }
  });

  router.get(
    "/:businessId",
    requireBusinessMembership(store),
    async (req, res) => {
      const businessId = businessIdSchema.safeParse(req.params.businessId);
      if (!businessId.success || !req.businessMembership) {
        res.status(400).json({ success: false, message: "Invalid business ID" });
        return;
      }

      try {
        const business = await store.getBusiness(businessId.data);
        if (!business) {
          res.status(404).json({ success: false, message: "Business not found" });
          return;
        }

        res.json({
          success: true,
          business: { ...business, role: req.businessMembership.role },
        });
      } catch {
        console.error("[Business] Business retrieval failed");
        res.status(500).json({ success: false, message: "Unable to load business" });
      }
    },
  );

  return router;
};
