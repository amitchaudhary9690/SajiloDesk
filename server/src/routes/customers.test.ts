import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import express from "express";
import test from "node:test";
import { CustomerNotFoundError, InvalidCustomerCursorError } from "../services/customer-store";
import { createCustomersRouter } from "./customers";
import type { OrderStore } from "../services/order-store";
import type { OrderRecord } from "../types/order";
import type { BusinessRole } from "../types/business";
import type { CustomerListFilters, CustomerRecord, CreateCustomerInput } from "../types/customer";

class InMemoryCustomerStore {
  private readonly customers = new Map<string, CustomerRecord>();
  private nextId = 1;
  readonly failures = new Set<string>();
  lastFilters: CustomerListFilters | undefined;

  private fail(operation: string) {
    if (this.failures.has(operation)) throw new Error("sensitive database details");
  }

  async createCustomer(businessId: string, uid: string, input: CreateCustomerInput) {
    this.fail("create");
    const customerId = `customer-${this.nextId++}`;
    const customer: CustomerRecord = {
      customerId,
      businessId,
      ...input,
      createdAt: "now",
      updatedAt: "now",
      createdBy: uid,
      updatedBy: uid,
      archivedAt: null,
      archivedBy: null,
    };
    this.customers.set(`${businessId}/${customerId}`, customer);
    return customer;
  }

  async listCustomers(businessId: string, filters: CustomerListFilters) {
    this.fail("list");
    this.lastFilters = filters;
    const active = [...this.customers.values()]
      .filter(customer => customer.businessId === businessId && customer.archivedAt === null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.customerId.localeCompare(a.customerId));
    if (filters.cursor) {
      const cursor = this.customers.get(`${businessId}/${filters.cursor}`);
      const cursorIndex = active.findIndex(customer => customer.customerId === filters.cursor);
      if (!cursor || cursor.businessId !== businessId || cursor.archivedAt !== null || cursorIndex < 0) {
        throw new InvalidCustomerCursorError();
      }
      active.splice(0, cursorIndex + 1);
    }
    return active.slice(0, filters.limit ?? 20);
  }

  async getCustomer(businessId: string, customerId: string) {
    this.fail("get");
    const customer = this.customers.get(`${businessId}/${customerId}`);
    return customer?.archivedAt === null ? customer : null;
  }

  async updateCustomer(
    businessId: string,
    customerId: string,
    uid: string,
    input: Partial<CreateCustomerInput>,
  ) {
    this.fail("update");
    const key = `${businessId}/${customerId}`;
    const customer = this.customers.get(key);
    if (!customer || customer.archivedAt !== null) return null;
    const updated = { ...customer, ...input, updatedAt: "later", updatedBy: uid };
    this.customers.set(key, updated);
    return updated;
  }

  async archiveCustomer(businessId: string, customerId: string, uid: string) {
    this.fail("archive");
    const key = `${businessId}/${customerId}`;
    const customer = this.customers.get(key);
    if (!customer || customer.archivedAt !== null) throw new CustomerNotFoundError();
    this.customers.set(key, { ...customer, archivedAt: "archived", archivedBy: uid });
  }
}

class MockOrderStore implements OrderStore {
  async createQuote(businessId: string, uid: string, idempotencyKey: string, input: any): Promise<any> { throw new Error("Not implemented"); }
  async listOrders(businessId: string): Promise<OrderRecord[]> { return []; }
  async listOrdersByCustomer(businessId: string, customerId: string, filters: any): Promise<any> {
    return { orders: [], summary: { totalOrders: 0, fulfilledOrders: 0, fulfilledSpendingMinor: 0 } };
  }
  async getOrder(businessId: string, orderId: string): Promise<OrderRecord | null> { return null; }
  async confirmOrder(businessId: string, orderId: string, uid: string, idempotencyKey: string): Promise<OrderRecord> { throw new Error("Not implemented"); }
  async cancelOrder(businessId: string, orderId: string, uid: string, reason?: string): Promise<OrderRecord> { throw new Error("Not implemented"); }
  async fulfillOrder(businessId: string, orderId: string, uid: string): Promise<OrderRecord> { throw new Error("Not implemented"); }
}

class MockBusinessStore {
  constructor(private readonly role: BusinessRole) {}
  async getMembershipRole() { return this.role; }
}

interface TestServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(
  role: BusinessRole,
  store: InMemoryCustomerStore,
  orderStore: OrderStore,
): Promise<TestServer> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { uid: "user-one" };
    next();
  });
  app.use(
    "/api/businesses/:businessId/customers",
    createCustomersRouter(store, new MockBusinessStore(role) as any, orderStore),
  );

  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/api/businesses/business-one/customers`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

const jsonRequest = (method: string, body?: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test("viewer can read customers but cannot create or update them", async t => {
  const store = new InMemoryCustomerStore();
  const customer = await store.createCustomer("business-one", "user-one", { name: "Alice" });
  const server = await startTestServer("viewer", store, new MockOrderStore());
  t.after(server.close);

  assert.equal((await fetch(server.baseUrl)).status, 200);
  assert.equal((await fetch(`${server.baseUrl}/${customer.customerId}`)).status, 200);
  assert.equal((await fetch(server.baseUrl, jsonRequest("POST", { name: "Bob" }))).status, 403);
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}`,
    jsonRequest("PATCH", { name: "Updated Alice" }),
  )).status, 403);
});

test("staff can create and update customers but cannot archive them", async t => {
  const store = new InMemoryCustomerStore();
  const server = await startTestServer("staff", store, new MockOrderStore());
  t.after(server.close);

  const createResponse = await fetch(server.baseUrl, jsonRequest("POST", { name: "Alice" }));
  assert.equal(createResponse.status, 201);
  const { customer } = await createResponse.json() as { customer: CustomerRecord };
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}`,
    jsonRequest("PATCH", { name: "Updated Alice" }),
  )).status, 200);
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}/archive`,
    { method: "POST" },
  )).status, 403);
});

test("owner and admin can archive customers", async t => {
  for (const role of ["owner", "admin"] as const) {
    await t.test(role, async subtest => {
      const store = new InMemoryCustomerStore();
      const customer = await store.createCustomer("business-one", "user-one", { name: "Alice" });
      const server = await startTestServer(role, store, new MockOrderStore());
      subtest.after(server.close);

      assert.equal((await fetch(
        `${server.baseUrl}/${customer.customerId}/archive`,
        { method: "POST" },
      )).status, 200);
    });
  }
});

test("customer listing applies default and maximum page sizes", async t => {
  const store = new InMemoryCustomerStore();
  for (let index = 0; index < 55; index++) {
    await store.createCustomer("business-one", "user-one", { name: `Customer ${index}` });
  }
  const server = await startTestServer("owner", store, new MockOrderStore());
  t.after(server.close);

  const defaultResponse = await fetch(server.baseUrl);
  assert.equal(defaultResponse.status, 200);
  assert.equal(((await defaultResponse.json()) as { customers: CustomerRecord[] }).customers.length, 20);
  assert.equal(store.lastFilters?.limit, 20);

  const maximumResponse = await fetch(`${server.baseUrl}?limit=50`);
  assert.equal(maximumResponse.status, 200);
  assert.equal(((await maximumResponse.json()) as { customers: CustomerRecord[] }).customers.length, 50);
  assert.equal(store.lastFilters?.limit, 50);
});

test("customer listing rejects invalid limits and cursors", async t => {
  const store = new InMemoryCustomerStore();
  const server = await startTestServer("owner", store, new MockOrderStore());
  t.after(server.close);

  for (const limit of ["0", "-1", "1.5", "abc", "51", "999999999999999999999"]) {
    assert.equal((await fetch(`${server.baseUrl}?limit=${encodeURIComponent(limit)}`)).status, 400, limit);
  }
  assert.equal((await fetch(`${server.baseUrl}?cursor=bad%20cursor`)).status, 400);
  assert.equal((await fetch(`${server.baseUrl}?cursor=missing-customer`)).status, 400);
});

test("missing customers return 404 for get, update, and archive", async t => {
  const store = new InMemoryCustomerStore();
  const server = await startTestServer("owner", store, new MockOrderStore());
  t.after(server.close);

  assert.equal((await fetch(`${server.baseUrl}/missing-customer`)).status, 404);
  assert.equal((await fetch(
    `${server.baseUrl}/missing-customer`,
    jsonRequest("PATCH", { name: "Updated" }),
  )).status, 404);
  assert.equal((await fetch(
    `${server.baseUrl}/missing-customer/archive`,
    { method: "POST" },
  )).status, 404);
});

test("archived customers return 404 for get, update, and re-archive while active retrieval works", async t => {
  const store = new InMemoryCustomerStore();
  const customer = await store.createCustomer("business-one", "user-one", { name: "Alice" });
  const server = await startTestServer("owner", store, new MockOrderStore());
  t.after(server.close);

  assert.equal((await fetch(`${server.baseUrl}/${customer.customerId}`)).status, 200);
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}/archive`,
    { method: "POST" },
  )).status, 200);
  assert.equal((await fetch(`${server.baseUrl}/${customer.customerId}`)).status, 404);
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}`,
    jsonRequest("PATCH", { name: "Changed" }),
  )).status, 404);
  assert.equal((await fetch(
    `${server.baseUrl}/${customer.customerId}/archive`,
    { method: "POST" },
  )).status, 404);
});

test("unexpected customer store failures return safe 500 responses", async t => {
  const store = new InMemoryCustomerStore();
  const customer = await store.createCustomer("business-one", "user-one", { name: "Alice" });
  const server = await startTestServer("owner", store, new MockOrderStore());
  t.after(server.close);

  const cases: Array<[string, string, RequestInit?]> = [
    ["list", server.baseUrl],
    ["create", server.baseUrl, jsonRequest("POST", { name: "Bob" })],
    ["get", `${server.baseUrl}/${customer.customerId}`],
    ["update", `${server.baseUrl}/${customer.customerId}`, jsonRequest("PATCH", { name: "Bob" })],
    ["archive", `${server.baseUrl}/${customer.customerId}/archive`, { method: "POST" }],
  ];
  for (const [operation, url, init] of cases) {
    store.failures.add(operation);
    const response = await fetch(url, init);
    const body = await response.text();
    assert.equal(response.status, 500, operation);
    assert.match(body, /Failed to (list|create|retrieve|update|archive) customer/);
    assert.doesNotMatch(body, /sensitive database details|stack|Alice/);
    store.failures.delete(operation);
  }
});
