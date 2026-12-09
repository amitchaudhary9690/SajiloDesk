import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import express from "express";
import test from "node:test";
import { createFirebaseTokenMiddleware } from "../middleware/verify-firebase-token";
import { createBusinessesRouter } from "./businesses";
import type { BusinessStore } from "../services/business-store";
import {
  ReservedInventoryConflictError,
  type ProductStore,
} from "../services/product-store";
import type { OrderStore } from "../services/order-store";
import type { AnalyticsStore } from "../services/analytics-store";
import type { CustomerStore } from "../services/customer-store";
import type { BusinessRecord, BusinessRole, BusinessWithRole, CreateBusinessInput } from "../types/business";
import type { CreateProductInput, ProductRecord, UpdateProductInput } from "../types/product";

class InMemoryBusinessStore implements BusinessStore {
  private readonly memberships = new Map<string, BusinessRole>();

  addMembership(businessId: string, uid: string, role: BusinessRole): void {
    this.memberships.set(`${businessId}:${uid}`, role);
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error("Not used by product route tests");
  }

  async listBusinessesForUser(_uid: string): Promise<BusinessWithRole[]> {
    return [];
  }

  async getBusiness(_businessId: string): Promise<BusinessRecord | null> {
    return null;
  }

  async getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null> {
    return this.memberships.get(`${businessId}:${uid}`) ?? null;
  }
}

class InMemoryProductStore implements ProductStore {
  private readonly products = new Map<string, Map<string, ProductRecord>>();
  private nextProductId = 1;
  private clock = Date.UTC(2026, 0, 1);

  private nextTimestamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private businessProducts(businessId: string): Map<string, ProductRecord> {
    let products = this.products.get(businessId);
    if (!products) {
      products = new Map<string, ProductRecord>();
      this.products.set(businessId, products);
    }
    return products;
  }

  async createProduct(businessId: string, input: CreateProductInput): Promise<ProductRecord> {
    const timestamp = this.nextTimestamp();
    const product: ProductRecord = {
      productId: `product-${this.nextProductId++}`,
      ...input,
      reservedQuantity: 0,
      createdAt: timestamp,
      updatedAt: this.nextTimestamp(),
    };
    this.businessProducts(businessId).set(product.productId, product);
    return product;
  }

  async listProducts(businessId: string): Promise<ProductRecord[]> {
    return [...this.businessProducts(businessId).values()];
  }

  async getProduct(businessId: string, productId: string): Promise<ProductRecord | null> {
    return this.businessProducts(businessId).get(productId) ?? null;
  }

  async updateProduct(
    businessId: string,
    productId: string,
    input: UpdateProductInput,
  ): Promise<ProductRecord | null> {
    const products = this.businessProducts(businessId);
    const current = products.get(productId);
    if (!current) {
      return null;
    }
    if (
      input.stockQuantity !== undefined &&
      input.stockQuantity < current.reservedQuantity
    ) {
      throw new ReservedInventoryConflictError(
        "Stock quantity cannot be lower than reserved inventory.",
      );
    }
    const updated = { ...current, ...input, updatedAt: this.nextTimestamp() };
    products.set(productId, updated);
    return updated;
  }

  async deleteProduct(businessId: string, productId: string): Promise<boolean> {
    const products = this.businessProducts(businessId);
    const product = products.get(productId);
    if (product?.reservedQuantity) {
      throw new ReservedInventoryConflictError(
        "A product with reserved inventory cannot be deleted.",
      );
    }
    return products.delete(productId);
  }
}

const unusedOrderStore: OrderStore = {
  createQuote: async () => {
    throw new Error("Order store is not used in product route tests.");
  },
  listOrders: async () => [],
  listOrdersByCustomer: async () => ({ orders: [], nextCursor: undefined, summary: { totalOrders: 0, fulfilledOrders: 0, fulfilledSpendingMinor: 0 } }),
  getOrder: async () => null,
  confirmOrder: async () => {
    throw new Error("Order store is not used in product route tests.");
  },
  cancelOrder: async () => {
    throw new Error("Order store is not used in product route tests.");
  },
  fulfillOrder: async () => {
    throw new Error("Order store is not used in product route tests.");
  },
};

const unusedAnalyticsStore: AnalyticsStore = {
  getOverview: async () => {
    throw new Error("Analytics store is not used in product route tests.");
  },
};

const unusedCustomerStore: CustomerStore = {
  createCustomer: async () => {
    throw new Error("Customer store is not used in product route tests.");
  },
  listCustomers: async () => [],
  getCustomer: async () => null,
  updateCustomer: async () => null,
  archiveCustomer: async () => {},
};

interface TestServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

const tokens = new Map<string, string>([
  ["owner", "owner-uid"],
  ["admin", "admin-uid"],
  ["staff", "staff-uid"],
  ["viewer", "viewer-uid"],
  ["other", "other-uid"],
]);

async function startTestServer(
  businessStore: BusinessStore,
  productStore: ProductStore,
): Promise<TestServer> {
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    const uid = tokens.get(token.split(".")[2] ?? "");
    if (!uid) {
      throw Object.assign(new Error("invalid token"), { code: "auth/invalid-id-token" });
    }
    return { uid };
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/api/businesses",
    createBusinessesRouter(businessStore, authenticate, productStore, unusedOrderStore, unusedAnalyticsStore, unusedCustomerStore),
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
  businessId: string,
  method: string,
  token?: string,
  productId?: string,
  body?: unknown,
): Promise<Response> {
  const productPath = `${baseUrl}/${businessId}/products${productId ? `/${productId}` : ""}`;
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer header.payload.${token.replace(/-token$/, "")}`;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return fetch(productPath, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const validProduct = {
  name: "Himalayan Tea",
  price: 250.5,
  stockQuantity: 12,
};
const validProductStoreInput: CreateProductInput = {
  ...validProduct,
  unit: "piece",
  isActive: true,
};

test("owner can create, list, get, update, and delete products", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("business-one", "owner-uid", "owner");
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  const createdResponse = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    validProduct,
  );
  assert.equal(createdResponse.status, 201);
  const createdBody = await createdResponse.json() as { product: ProductRecord };
  const product = createdBody.product;
  assert.match(product.productId, /^product-/);
  assert.equal(product.unit, "piece");
  assert.equal(product.isActive, true);
  assert.ok(product.createdAt);
  assert.ok(product.updatedAt);

  const listResponse = await request(server.baseUrl, "business-one", "GET", "owner-token");
  assert.equal(listResponse.status, 200);
  assert.deepEqual((await listResponse.json() as { products: ProductRecord[] }).products, [product]);

  const getResponse = await request(
    server.baseUrl,
    "business-one",
    "GET",
    "owner-token",
    product.productId,
  );
  assert.equal(getResponse.status, 200);

  const updateResponse = await request(
    server.baseUrl,
    "business-one",
    "PATCH",
    "owner-token",
    product.productId,
    { price: 275, stockQuantity: 8 },
  );
  assert.equal(updateResponse.status, 200);
  const updatedProduct = (await updateResponse.json() as { product: ProductRecord }).product;
  assert.equal(updatedProduct.price, 275);
  assert.equal(updatedProduct.stockQuantity, 8);
  assert.equal(updatedProduct.createdAt, product.createdAt);
  assert.notEqual(updatedProduct.updatedAt, product.updatedAt);

  const deleteResponse = await request(
    server.baseUrl,
    "business-one",
    "DELETE",
    "owner-token",
    product.productId,
  );
  assert.equal(deleteResponse.status, 200);
  const missingResponse = await request(
    server.baseUrl,
    "business-one",
    "GET",
    "owner-token",
    product.productId,
  );
  assert.equal(missingResponse.status, 404);
});

test("admin has full CRUD and staff can only read and create", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("admin-business", "admin-uid", "admin");
  businessStore.addMembership("staff-business", "staff-uid", "staff");
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  const adminCreate = await request(
    server.baseUrl,
    "admin-business",
    "POST",
    "admin-token",
    undefined,
    validProduct,
  );
  assert.equal(adminCreate.status, 201);
  const adminProduct = (await adminCreate.json() as { product: ProductRecord }).product;
  assert.equal((await request(
    server.baseUrl,
    "admin-business",
    "PATCH",
    "admin-token",
    adminProduct.productId,
    { name: "Updated tea" },
  )).status, 200);
  assert.equal((await request(
    server.baseUrl,
    "admin-business",
    "DELETE",
    "admin-token",
    adminProduct.productId,
  )).status, 200);

  const staffCreate = await request(
    server.baseUrl,
    "staff-business",
    "POST",
    "staff-token",
    undefined,
    validProduct,
  );
  assert.equal(staffCreate.status, 201);
  const staffProduct = (await staffCreate.json() as { product: ProductRecord }).product;
  assert.equal((await request(
    server.baseUrl,
    "staff-business",
    "GET",
    "staff-token",
    staffProduct.productId,
  )).status, 200);
  assert.equal((await request(
    server.baseUrl,
    "staff-business",
    "PATCH",
    "staff-token",
    staffProduct.productId,
    { name: "Not permitted" },
  )).status, 403);
  assert.equal((await request(
    server.baseUrl,
    "staff-business",
    "DELETE",
    "staff-token",
    staffProduct.productId,
  )).status, 403);
});

test("viewer is read-only and unauthorized requests are rejected", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("viewer-business", "viewer-uid", "viewer");
  const product = await productStore.createProduct("viewer-business", validProductStoreInput);
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "GET",
    "viewer-token",
  )).status, 200);
  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "GET",
    "viewer-token",
    product.productId,
  )).status, 200);
  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "POST",
    "viewer-token",
    undefined,
    validProduct,
  )).status, 403);
  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "PATCH",
    "viewer-token",
    product.productId,
    { price: 1 },
  )).status, 403);
  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "DELETE",
    "viewer-token",
    product.productId,
  )).status, 403);

  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "GET",
  )).status, 401);
  assert.equal((await request(
    server.baseUrl,
    "viewer-business",
    "GET",
    "invalid-token",
  )).status, 401);
});

test("membership prevents cross-business product access", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("business-one", "owner-uid", "owner");
  businessStore.addMembership("business-two", "other-uid", "owner");
  const product = await productStore.createProduct("business-one", validProductStoreInput);
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  assert.equal((await request(
    server.baseUrl,
    "business-one",
    "GET",
    "other-token",
    product.productId,
  )).status, 403);
  assert.equal((await request(
    server.baseUrl,
    "business-two",
    "GET",
    "owner-token",
    product.productId,
  )).status, 403);
});

test("stock cannot be reduced below reservations and reserved products cannot be deleted", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("business-one", "owner-uid", "owner");
  const product = await productStore.createProduct("business-one", validProductStoreInput);
  product.reservedQuantity = 4;
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  const update = await request(
    server.baseUrl,
    "business-one",
    "PATCH",
    "owner-token",
    product.productId,
    { stockQuantity: 3 },
  );
  assert.equal(update.status, 409);

  const deletion = await request(
    server.baseUrl,
    "business-one",
    "DELETE",
    "owner-token",
    product.productId,
  );
  assert.equal(deletion.status, 409);
  assert.equal(await productStore.getProduct("business-one", product.productId), product);
});

test("validates product values and rejects client IDs, business IDs, and timestamps", async (t) => {
  const businessStore = new InMemoryBusinessStore();
  const productStore = new InMemoryProductStore();
  businessStore.addMembership("business-one", "owner-uid", "owner");
  const server = await startTestServer(businessStore, productStore);
  t.after(server.close);

  const invalidPrice = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    { ...validProduct, price: -1 },
  );
  assert.equal(invalidPrice.status, 400);

  const excessivePricePrecision = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    { ...validProduct, price: 250.555 },
  );
  assert.equal(excessivePricePrecision.status, 400);

  const invalidStock = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    { ...validProduct, stockQuantity: 1.5 },
  );
  assert.equal(invalidStock.status, 400);

  const timestampOverride = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    { ...validProduct, createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" },
  );
  assert.equal(timestampOverride.status, 400);

  const clientIdentityOverride = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    { ...validProduct, businessId: "business-two", productId: "chosen-id" },
  );
  assert.equal(clientIdentityOverride.status, 400);

  const validResponse = await request(
    server.baseUrl,
    "business-one",
    "POST",
    "owner-token",
    undefined,
    validProduct,
  );
  const product = (await validResponse.json() as { product: ProductRecord }).product;
  const originalUpdatedAt = product.updatedAt;
  const updateOverride = await request(
    server.baseUrl,
    "business-one",
    "PATCH",
    "owner-token",
    product.productId,
    { updatedAt: "2020-01-01T00:00:00.000Z" },
  );
  assert.equal(updateOverride.status, 400);
  assert.equal(
    (await productStore.getProduct("business-one", product.productId))?.updatedAt,
    originalUpdatedAt,
  );
});
