import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import dotenv from "dotenv";
import {
  composeAuthenticatedMiddleware,
  createAuthenticatedUidLimiter,
  createGlobalIpLimiter,
  loadRateLimitConfig,
  RateLimitConfigError,
} from "./config/rate-limit-config";
import { adminAuth, adminDb, adminProjectId } from "./config/firebase-admin";
import { createFirebaseTokenMiddleware } from "./middleware/verify-firebase-token";
import { createAssistantRouter } from "./routes/assistant";
import { createBusinessesRouter } from "./routes/businesses";
import { createBusinessMembershipRouter } from "./routes/business-membership";
import { FirestoreAssistantConversationStore } from "./services/assistant-conversation-store";
import { AssistantService } from "./services/assistant-service";
import { FallbackAIProvider } from "./services/fallback-ai-provider";
import { FirestoreBusinessStore } from "./services/business-store";
import { FirestoreBusinessMembershipStore } from "./services/business-membership-store";
import { GeminiProvider } from "./services/gemini-provider";
import { OpenAIProvider } from "./services/openai-provider";
import { FirestoreOrderStore } from "./services/order-store";
import { FirestoreProductStore } from "./services/product-store";
import { FirestoreCustomerStore } from "./services/customer-store";
import { FirestoreAnalyticsStore } from "./services/analytics-store";
import { AdvisorFactsService } from "./services/advisor-facts";
import { ActionCenterService } from "./services/action-center";
import { createDashboardRouter } from "./routes/dashboard";
import { getSafeErrorDiagnostic } from "./utils/safe-error-diagnostic";

dotenv.config();

const app = express();
const port = process.env.PORT || 5000;

let rateLimitConfig: ReturnType<typeof loadRateLimitConfig>;
try {
  rateLimitConfig = loadRateLimitConfig();
} catch (error) {
  if (error instanceof RateLimitConfigError) {
    console.error(`[Config] ${error.message}`);
    process.exit(1);
  }
  throw error;
}
app.set("trust proxy", rateLimitConfig.trustProxy);
const verifyFirebaseToken = createFirebaseTokenMiddleware((token) => adminAuth.verifyIdToken(token));
const globalIpLimiter = createGlobalIpLimiter(rateLimitConfig.globalWindowMs, rateLimitConfig.globalMax);
const authUidLimiter = createAuthenticatedUidLimiter(rateLimitConfig.authWindowMs, rateLimitConfig.authMax);
const authenticateWithRateLimit = composeAuthenticatedMiddleware(verifyFirebaseToken, authUidLimiter);
const businessStore = new FirestoreBusinessStore(adminDb, adminProjectId);
const businessMembershipStore = new FirestoreBusinessMembershipStore(adminDb, adminProjectId);
const productStore = new FirestoreProductStore(adminDb, adminProjectId);
const orderStore = new FirestoreOrderStore(adminDb, adminProjectId);
const customerStore = new FirestoreCustomerStore(adminDb);
const analyticsStore = new FirestoreAnalyticsStore(adminDb, productStore, orderStore, adminProjectId);
const advisorFactsService = new AdvisorFactsService(adminDb, productStore, adminProjectId);
const actionCenterService = new ActionCenterService(advisorFactsService, analyticsStore);
const geminiProvider = new GeminiProvider();
if (!geminiProvider.isConfigured()) {
  console.warn("[AI] Gemini fallback is not configured; OpenAI remains the primary provider.");
}
const assistantService = new AssistantService(
  new FirestoreAssistantConversationStore(adminDb, adminProjectId),
  businessStore,
  productStore,
  new FallbackAIProvider(
    new OpenAIProvider(),
    geminiProvider,
  ),
);

app.use(cors({ origin: "http://localhost:5173" }));
app.use("/api", globalIpLimiter);
app.use(express.json({ limit: "32kb" }));

app.get("/api/health", (req: Request, res: Response) => {
  res.json({ success: true, message: "SajiloDesk AI backend is running" });
});

app.get("/api/auth/me", authenticateWithRateLimit, (req: Request, res: Response) => {
  const user = req.user;
  if (!user) {
    res.status(401).json({ success: false, message: "Unauthorized" });
    return;
  }

  res.json({
    success: true,
    uid: user.uid,
    email: user.email,
  });
});

app.use(
  "/api/businesses/:businessId/assistant",
  createAssistantRouter(assistantService, businessStore, authenticateWithRateLimit),
);

app.use(
  "/api/businesses/:businessId",
  createBusinessMembershipRouter(
    businessMembershipStore,
    businessStore,
    authenticateWithRateLimit,
  ),
);

app.use(
  "/api/businesses",
  createBusinessesRouter(
    businessStore,
    authenticateWithRateLimit,
    productStore,
    orderStore,
    analyticsStore,
    customerStore,
  ),
);

app.use(
  "/api/businesses/:businessId/dashboard",
  createDashboardRouter(actionCenterService, businessStore, authenticateWithRateLimit),
);

app.use((req: Request, res: Response) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    err.type === "entity.too.large"
  ) {
    res.status(413).json({ success: false, message: "Request body is too large" });
    return;
  }

  console.error("[HTTP] Unhandled request error");
  if (process.env.NODE_ENV !== "production") {
    console.error("[HTTP] Development diagnostic:", getSafeErrorDiagnostic(err));
  }
  res.status(500).json({ success: false, message: "Internal Server Error" });
});

app.listen(port, () => {
  console.log(`SajiloDesk AI backend is running on port ${port}`);
});
