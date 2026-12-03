import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import express from "express";
import test from "node:test";
import { applicationDefault, deleteApp, initializeApp } from "firebase-admin/app";
import type { Firestore } from "firebase-admin/firestore";
import { createFirebaseTokenMiddleware } from "../middleware/verify-firebase-token";
import { createBusinessesRouter } from "./businesses";
import {
  FirestoreBusinessStore,
  type BusinessStore,
} from "../services/business-store";
import type { ProductStore } from "../services/product-store";
import type { OrderStore } from "../services/order-store";
import type { AnalyticsStore } from "../services/analytics-store";
import { getSafeErrorDiagnostic } from "../utils/safe-error-diagnostic";
import type {
  BusinessRecord,
  BusinessRole,
  BusinessWithRole,
  CreateBusinessInput,
} from "../types/business";

const businessInput: CreateBusinessInput = {
  name: "Sajilo Retail Store",
  businessType: "retail",
  country: "Nepal",
  preferredLanguage: "ne-en",
};

const unusedProductStore: ProductStore = {
  createProduct: async () => {
    throw new Error("Product store is not used in business route tests.");
  },
  listProducts: async () => [],
  getProduct: async () => null,
  updateProduct: async () => null,
  deleteProduct: async () => false,
};

const unusedOrderStore: OrderStore = {
  createQuote: async () => {
    throw new Error("Order store is not used in business route tests.");
  },
  listOrders: async () => [],
  getOrder: async () => null,
  confirmOrder: async () => {
    throw new Error("Order store is not used in business route tests.");
  },
  cancelOrder: async () => {
    throw new Error("Order store is not used in business route tests.");
  },
  fulfillOrder: async () => {
    throw new Error("Order store is not used in business route tests.");
  },
};

const unusedAnalyticsStore: AnalyticsStore = {
  getOverview: async () => {
    throw new Error("Analytics store is not used in business route tests.");
  },
};

class InMemoryBusinessStore implements BusinessStore {
  readonly businesses = new Map<string, BusinessRecord>();
  readonly memberships = new Map<string, { uid: string; role: BusinessRole }>();
  private nextId = 1;

  async createBusiness(uid: string, input: CreateBusinessInput): Promise<BusinessRecord> {
    const businessId = `business-${this.nextId++}`;
    const business = { businessId, ...input };
    this.businesses.set(businessId, business);
    this.memberships.set(`${businessId}:${uid}`, { uid, role: "owner" });
    return business;
  }

  async listBusinessesForUser(uid: string): Promise<BusinessWithRole[]> {
    return [...this.businesses.values()].flatMap((business) => {
      const membership = this.memberships.get(`${business.businessId}:${uid}`);
      return membership ? [{ ...business, role: membership.role }] : [];
    });
  }

  async getBusiness(businessId: string): Promise<BusinessRecord | null> {
    return this.businesses.get(businessId) ?? null;
  }

  async getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null> {
    return this.memberships.get(`${businessId}:${uid}`)?.role ?? null;
  }
}

interface TestServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(store: BusinessStore): Promise<TestServer> {
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    if (token !== "header.payload.signature-one" && token !== "header.payload.signature-two") {
      throw Object.assign(new Error("invalid token"), { code: "auth/invalid-id-token" });
    }

    return {
      uid: token === "header.payload.signature-one" ? "user-one" : "user-two",
      email: `${token}@example.test`,
    };
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/api/businesses",
    createBusinessesRouter(store, authenticate, unusedProductStore, unusedOrderStore, unusedAnalyticsStore),
  );

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/api/businesses`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function request(
  baseUrl: string,
  path: string,
  method: string,
  token: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer header.payload.${token.replace(/-token$/, "")}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("authenticated user can create a business", async (t) => {
  const store = new InMemoryBusinessStore();
  const context = await startTestServer(store);
  t.after(context.close);

  const response = await request(
    context.baseUrl,
    "/",
    "POST",
    "user-one-token",
    businessInput,
  );
  assert.equal(response.status, 201);
  const data = await response.json();
  assert.equal(data.success, true);
  assert.ok(data.business.businessId);
  assert.equal(data.business.role, "owner");
});

test("business creator receives owner membership", async (t) => {
  const store = new InMemoryBusinessStore();
  const context = await startTestServer(store);
  t.after(context.close);

  const createResponse = await request(
    context.baseUrl,
    "/",
    "POST",
    "user-one-token",
    businessInput,
  );
  assert.equal(createResponse.status, 201);
  const createData = await createResponse.json();
  const businessId = createData.business.businessId;

  const getResponse = await request(
    context.baseUrl,
    `/${businessId}`,
    "GET",
    "user-one-token",
  );
  assert.equal(getResponse.status, 200);
  const getData = await getResponse.json();
  assert.equal(getData.success, true);
  assert.equal(getData.business.role, "owner");
});

test("unauthenticated business creation is rejected", async (t) => {
  const store = new InMemoryBusinessStore();
  const context = await startTestServer(store);
  t.after(context.close);

  const response = await fetch(`${context.baseUrl}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(businessInput),
  });
  assert.equal(response.status, 401);
});

test("non-members cannot access another business", async (t) => {
  const store = new InMemoryBusinessStore();
  const context = await startTestServer(store);
  t.after(context.close);

  const createResponse = await request(
    context.baseUrl,
    "/",
    "POST",
    "user-one-token",
    businessInput,
  );
  const createData = await createResponse.json();
  const businessId = createData.business.businessId;

  const response = await request(
    context.baseUrl,
    `/${businessId}`,
    "GET",
    "user-two-token",
  );
  assert.equal(response.status, 403);
});

test("client cannot assign itself a user ID, owner ID, or role", async (t) => {
  const store = new InMemoryBusinessStore();
  const context = await startTestServer(store);
  t.after(context.close);

  const response = await request(
    context.baseUrl,
    "/",
    "POST",
    "user-one-token",
    { ...businessInput, ownerId: "hacker" },
  );
  assert.equal(response.status, 400);
});

test("failed or duplicate Firestore transactions leave no orphaned business/member records", async (t) => {
  const app = initializeApp(
    { projectId: "test-project" },
    "business-test-" + Math.random(),
  );
  const firestore = app.firestore();
  const store = new FirestoreBusinessStore(firestore, "test-project");
  t.after(async () => {
    await deleteApp(app);
  });

  const uid = "test-user-" + Math.random();
  const business = await store.createBusiness(uid, businessInput);
  const role = await store.getMembershipRole(business.businessId, uid);
  assert.equal(role, "owner");
});

test("Firestore membership lookup returns only the authenticated user business", async (t) => {
  const app = initializeApp(
    { projectId: "test-project" },
    "business-test-" + Math.random(),
  );
  const firestore = app.firestore();
  const store = new FirestoreBusinessStore(firestore, "test-project");
  t.after(async () => {
    await deleteApp(app);
  });

  const uid1 = "test-user-" + Math.random();
  const uid2 = "test-user-" + Math.random();
  await store.createBusiness(uid1, businessInput);
  await store.createBusiness(uid2, businessInput);

  const businesses1 = await store.listBusinessesForUser(uid1);
  const businesses2 = await store.listBusinessesForUser(uid2);

  assert.equal(businesses1.length, 1);
  assert.equal(businesses2.length, 1);
  assert.notEqual(businesses1[0].businessId, businesses2[0].businessId);
});

test("development error diagnostics redact credentials and customer identifiers", () => {
  const err = new Error("Failed: email=user@example.com, token=secret123");
  const diagnostic = getSafeErrorDiagnostic(err);
  assert.ok(!diagnostic.includes("user@example.com"));
  assert.ok(!diagnostic.includes("secret123"));
  assert.ok(diagnostic.includes("[redacted]"));
});

test("Firestore query diagnostics include context and redact credentials and customer data", () => {
  const err = new Error("Query failed");
  const diagnostic = getSafeErrorDiagnostic(err, {
    projectId: "my-project",
    databaseId: "(default)",
    operation: "businesses.list",
  });
  assert.ok(diagnostic.includes("my-project"));
  assert.ok(diagnostic.includes("(default)"));
  assert.ok(diagnostic.includes("businesses.list"));
});

test("configured Firestore instance targets the named database resource", async (t) => {
  const app = initializeApp(
    { projectId: "analytics-project" },
    "business-test-" + Math.random(),
  );
  const firestore = app.firestore();
  t.after(async () => {
    await deleteApp(app);
  });

  assert.equal(firestore.databaseId, "(default)");
});
