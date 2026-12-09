import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import express from "express";
import test from "node:test";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { createFirebaseTokenMiddleware } from "../middleware/verify-firebase-token";
import { createBusinessesRouter } from "./businesses";
import {
  FirestoreBusinessStore,
  type BusinessStore,
} from "../services/business-store";
import type { ProductStore } from "../services/product-store";
import type { OrderStore } from "../services/order-store";
import type { AnalyticsStore } from "../services/analytics-store";
import type { CustomerStore } from "../services/customer-store";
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
  listOrdersByCustomer: async () => ({ orders: [], nextCursor: undefined, summary: { totalOrders: 0, fulfilledOrders: 0, fulfilledSpendingMinor: 0 } }),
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

const unusedCustomerStore: CustomerStore = {
  createCustomer: async () => {
    throw new Error("Customer store is not used in business route tests.");
  },
  listCustomers: async () => [],
  getCustomer: async () => null,
  updateCustomer: async () => null,
  archiveCustomer: async () => {},
};

type TestToken = "user-one-token" | "user-two-token";

const testTokens: Record<TestToken, string> = {
  "user-one-token": "header.payload.signature-one",
  "user-two-token": "header.payload.signature-two",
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
    createBusinessesRouter(
      store,
      authenticate,
      unusedProductStore,
      unusedOrderStore,
      unusedAnalyticsStore,
      unusedCustomerStore,
    ),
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
  token: TestToken,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${testTokens[token]}`,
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
  const data = await response.json() as { success: boolean; business: BusinessWithRole };
  assert.equal(data.success, true);
  assert.ok(data.business.businessId);
  assert.equal(data.business.role, "owner");
  assert.equal(store.businesses.size, 1);
  assert.equal(store.memberships.size, 1);
  assert.equal(data.business.name, businessInput.name);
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
  const createData = await createResponse.json() as { business: BusinessWithRole };
  const businessId = createData.business.businessId;
  assert.equal(createData.business.role, "owner");
  assert.deepEqual(store.memberships.get(`${businessId}:user-one`), {
    uid: "user-one",
    role: "owner",
  });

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
  assert.equal(store.businesses.size, 0);
  assert.equal(store.memberships.size, 0);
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
  assert.equal(createResponse.status, 201);
  const createData = await createResponse.json() as { business: BusinessWithRole };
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
    {
      ...businessInput,
      userId: "user-two",
      ownerId: "user-two",
      role: "owner",
    },
  );
  assert.equal(response.status, 400);
  assert.equal(store.businesses.size, 0);
  assert.equal(store.memberships.size, 0);
});

interface FakeData {
  [key: string]: unknown;
}

class FakeDocumentReference {
  readonly id: string;

  constructor(private readonly db: FakeFirestore, readonly path: string) {
    this.id = path.split("/").pop() ?? "";
  }

  get parent(): FakeCollectionReference {
    return new FakeCollectionReference(this.db, this.path.split("/").slice(0, -1).join("/"));
  }

  collection(name: string): FakeCollectionReference {
    return new FakeCollectionReference(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<FakeDocumentSnapshot> {
    return new FakeDocumentSnapshot(this, this.db.records.get(this.path));
  }
}

class FakeCollectionReference {
  readonly id: string;

  constructor(private readonly db: FakeFirestore, readonly path: string) {
    this.id = path.split("/").pop() ?? "";
  }

  get parent(): FakeDocumentReference | null {
    const parts = this.path.split("/");
    return parts.length >= 2
      ? new FakeDocumentReference(this.db, parts.slice(0, -1).join("/"))
      : null;
  }

  doc(id?: string): FakeDocumentReference {
    const documentId = id ?? this.db.nextDocumentId();
    return new FakeDocumentReference(this.db, `${this.path}/${documentId}`);
  }
}

class FakeDocumentSnapshot {
  readonly exists: boolean;
  readonly id: string;

  constructor(
    readonly ref: FakeDocumentReference,
    private readonly value: FakeData | undefined,
  ) {
    this.exists = value !== undefined;
    this.id = ref.id;
  }

  data(): FakeData | undefined {
    return this.value;
  }

  get(field: string): unknown {
    return this.value?.[field];
  }
}

class FakeCollectionGroupQuery {
  private field = "";
  private expectedValue: unknown;

  constructor(private readonly db: FakeFirestore) {}

  where(field: string, _operator: "==", value: unknown): this {
    this.field = field;
    this.expectedValue = value;
    return this;
  }

  async get(): Promise<{ docs: FakeDocumentSnapshot[] }> {
    if (this.db.collectionGroupFailure !== undefined) {
      throw this.db.collectionGroupFailure;
    }

    const docs = [...this.db.records.entries()]
      .filter(([path, value]) => {
        const parts = path.split("/");
        return parts.length === 4 && parts[2] === "members" && value[this.field] === this.expectedValue;
      })
      .map(([path, value]) => new FakeDocumentSnapshot(new FakeDocumentReference(this.db, path), value));
    return { docs };
  }
}

class FakeFirestore {
  readonly records = new Map<string, FakeData>();
  readonly databaseId = "default";
  failNextTransaction = false;
  collectionGroupFailure: unknown;

  constructor(private readonly generatedIds: string[]) {}

  collection(name: string): FakeCollectionReference {
    return new FakeCollectionReference(this, name);
  }

  collectionGroup(_name: string): FakeCollectionGroupQuery {
    return new FakeCollectionGroupQuery(this);
  }

  nextDocumentId(): string {
    return this.generatedIds.shift() ?? "generated-business-id";
  }

  async runTransaction<T>(
    operation: (transaction: { create: (ref: FakeDocumentReference, data: FakeData) => void }) => Promise<T>,
  ): Promise<T> {
    const pending: Array<[string, FakeData]> = [];
    const result = await operation({
      create: (ref, data) => pending.push([ref.path, data]),
    });

    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new Error("transaction failed");
    }

    if (
      pending.some(([path]) => this.records.has(path)) ||
      new Set(pending.map(([path]) => path)).size !== pending.length
    ) {
      throw Object.assign(new Error("document already exists"), { code: 6 });
    }

    for (const [path, data] of pending) {
      this.records.set(path, data);
    }
    return result;
  }
}

test("failed or duplicate Firestore transactions leave no orphaned business/member records", async () => {
  const fakeDb = new FakeFirestore([
    "duplicate-business-id",
    "audit-record-one",
    "duplicate-business-id",
    "audit-record-two",
    "duplicate-business-id",
    "audit-record-three",
  ]);
  const store = new FirestoreBusinessStore(fakeDb as unknown as Firestore);

  fakeDb.failNextTransaction = true;
  await assert.rejects(store.createBusiness("user-one", businessInput));
  assert.equal(fakeDb.records.size, 0);

  await store.createBusiness("user-one", businessInput);
  assert.equal(fakeDb.records.size, 3);
  const ownerMembership = fakeDb.records.get("businesses/duplicate-business-id/members/user-one");
  assert.equal(ownerMembership?.uid, "user-one");
  assert.equal(ownerMembership?.role, "owner");
  assert.equal(ownerMembership?.createdByUid, "user-one");
  assert.equal(
    [...fakeDb.records.entries()].some(([path, record]) =>
      path.startsWith("businesses/duplicate-business-id/membershipAudit/") &&
      record.action === "member_added" &&
      record.targetUid === "user-one",
    ),
    true,
  );

  await assert.rejects(store.createBusiness("user-one", businessInput));
  assert.equal(fakeDb.records.size, 3);
  assert.equal(fakeDb.records.has("businesses/duplicate-business-id"), true);
  assert.equal(fakeDb.records.has("businesses/duplicate-business-id/members/user-one"), true);
});

test("Firestore membership lookup returns only the authenticated user business", async () => {
  const fakeDb = new FakeFirestore(["owned-business-id"]);
  const store = new FirestoreBusinessStore(fakeDb as unknown as Firestore);

  await store.createBusiness("user-one", businessInput);
  const businesses = await store.listBusinessesForUser("user-one");
  const otherUserBusinesses = await store.listBusinessesForUser("user-two");

  assert.equal(businesses.length, 1);
  assert.equal(businesses[0].name, businessInput.name);
  assert.equal(businesses[0].role, "owner");
  assert.equal(otherUserBusinesses.length, 0);
});

test("development error diagnostics redact credentials and customer identifiers", () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiJ1c2VyLTIifQ.signature";
  const error = Object.assign(
    new Error(`9 FAILED_PRECONDITION: Bearer ${token}; email=user@example.test; businesses/private-business`),
    { code: 9 },
  );
  const diagnostic = getSafeErrorDiagnostic(error);

  assert.equal(diagnostic.code, "9");
  assert.match(diagnostic.message, /FAILED_PRECONDITION/);
  assert.doesNotMatch(diagnostic.message, /eyJ|user@example\.test|private-business|Bearer [^\[]/);
});

test("Firestore query diagnostics include context and redact credentials and customer data", async () => {
  const token = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOiJ1c2VyLTIifQ.signature";
  const fakeDb = new FakeFirestore([]);
  fakeDb.collectionGroupFailure = Object.assign(
    new Error(`5 NOT_FOUND: Bearer ${token}; uid=user-one; email=customer@example.test; businesses/private-business`),
    { code: 5 },
  );
  const store = new FirestoreBusinessStore(fakeDb as unknown as Firestore, "sajilodeskai");
  const previousNodeEnv = process.env.NODE_ENV;
  const originalConsoleError = console.error;
  const loggedArguments: unknown[][] = [];
  process.env.NODE_ENV = "development";
  console.error = (...args: unknown[]) => loggedArguments.push(args);

  try {
    await assert.rejects(store.listBusinessesForUser("user-one"));
    const loggedOutput = JSON.stringify(loggedArguments);

    assert.match(loggedOutput, /sajilodeskai/);
    assert.match(loggedOutput, /"databaseId":"default"/);
    assert.match(loggedOutput, /collectionGroup\(members\)/);
    assert.match(loggedOutput, /NOT_FOUND/);
    assert.doesNotMatch(loggedOutput, /eyJ|user-one|customer@example\.test|private-business|Bearer [^\[]/);
  } finally {
    console.error = originalConsoleError;
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
  }
});

test("configured Firestore instance targets the named database resource", async (t) => {
  const projectId = "analytics-project";
  const app = initializeApp(
    { projectId },
    "business-test-" + Math.random(),
  );
  const firestore = getFirestore(app, "default");
  t.after(async () => {
    await deleteApp(app);
  });

  assert.equal(firestore.databaseId, "default");
  assert.equal(
    Reflect.get(firestore, "formattedName"),
    `projects/${projectId}/databases/default`,
  );
});
