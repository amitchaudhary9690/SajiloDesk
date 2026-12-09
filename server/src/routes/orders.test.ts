import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import express from 'express';
import test from 'node:test';
import { createFirebaseTokenMiddleware } from '../middleware/verify-firebase-token';
import type { BusinessStore } from '../services/business-store';
import {
  OrderConflictError,
  OrderNotFoundError,
  OrderProductNotFoundError,
  type CreateOrderQuoteResult,
  type OrderStore,
} from '../services/order-store';
import type { ProductStore } from '../services/product-store';
import type { AnalyticsStore } from '../services/analytics-store';
import type { CustomerStore } from '../services/customer-store';
import type {
  BusinessRecord,
  BusinessRole,
  BusinessWithRole,
  CreateBusinessInput,
} from '../types/business';
import type { ProductRecord } from '../types/product';
import type {
  CreateCustomerInput,
  CustomerRecord,
  CustomerListFilters,
} from '../types/customer';
import type {
  CreateOrderQuoteInput,
  OrderRecord,
} from '../types/order';
import { priceToMinorUnits } from '../utils/money';
import { createBusinessesRouter } from './businesses';

class InMemoryBusinessStore implements BusinessStore {
  private readonly memberships = new Map<string, BusinessRole>();

  addMembership(businessId: string, uid: string, role: BusinessRole): void {
    this.memberships.set(`${businessId}:${uid}`, role);
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error('Not used by order route tests');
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
  readonly products = new Map<string, ProductRecord>();

  async createProduct(): Promise<ProductRecord> {
    throw new Error('Not used by order route tests');
  }

  async listProducts(): Promise<ProductRecord[]> {
    return [];
  }

  async getProduct(businessId: string, productId: string): Promise<ProductRecord | null> {
    return this.products.get(`${businessId}:${productId}`) ?? null;
  }

  async updateProduct(): Promise<ProductRecord | null> {
    return null;
  }

  async deleteProduct(): Promise<boolean> {
    return false;
  }
}

class InMemoryOrderStore implements OrderStore {
  readonly orders = new Map<string, OrderRecord>();
  private readonly idempotency = new Map<string, string>();
  private lockTail: Promise<void> = Promise.resolve();
  private clock = Date.UTC(2026, 0, 1);

  constructor(private readonly products: InMemoryProductStore) {}

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private orderKey(businessId: string, orderId: string): string {
    return `${businessId}:${orderId}`;
  }

  private async runTransaction<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async getProducts(
    businessId: string,
    input: CreateOrderQuoteInput,
  ): Promise<ProductRecord[]> {
    return input.items.map((item) => {
      const product = this.products.products.get(`${businessId}:${item.productId}`);
      if (!product) throw new OrderProductNotFoundError();
      if (!product.isActive) throw new OrderConflictError('A quoted product is inactive. Refresh the quote.');
      if (product.stockQuantity - product.reservedQuantity < item.quantity) {
        throw new OrderConflictError('There is not enough available stock. Refresh the quote.');
      }
      return product;
    });
  }

  async createQuote(
    businessId: string,
    uid: string,
    idempotencyKey: string,
    input: CreateOrderQuoteInput,
  ): Promise<CreateOrderQuoteResult> {
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify({
        items: [...input.items].sort((a, b) => a.productId.localeCompare(b.productId)),
        customer: input.customer ?? null,
      }))
      .digest('hex');
    const key = `${businessId}:${idempotencyKey}`;
    const existingId = this.idempotency.get(key);
    if (existingId) {
      const existing = this.orders.get(this.orderKey(businessId, existingId));
      assert(existing);
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new OrderConflictError('This idempotency key was already used with different quote details.');
      }
      return { order: existing, created: false };
    }

    const products = await this.getProducts(businessId, input);
    const items = input.items.map((item, index) => {
      const product = products[index];
      const unitPriceMinor = priceToMinorUnits(product.price);
      return {
        productId: product.productId,
        productName: product.name,
        ...(product.sku === undefined ? {} : { sku: product.sku }),
        unit: product.unit,
        quantity: item.quantity,
        unitPriceMinor,
        lineTotalMinor: unitPriceMinor * item.quantity,
      };
    });
    const orderId = createHash('sha256').update(idempotencyKey).digest('hex');
    const timestamp = this.now();
    const order: OrderRecord = {
      orderId,
      status: 'pending_confirmation',
      items,
      currency: 'NPR',
      totalMinor: items.reduce((total, item) => total + item.lineTotalMinor, 0),
      ...(input.customer === undefined ? {} : { customer: input.customer }),
      createdByUid: uid,
      createdAt: timestamp,
      updatedAt: timestamp,
      idempotencyKey,
      requestFingerprint,
    };
    this.orders.set(this.orderKey(businessId, orderId), order);
    this.idempotency.set(key, orderId);
    return { order, created: true };
  }

  async listOrders(businessId: string): Promise<OrderRecord[]> {
    return [...this.orders.entries()]
      .filter(([key]) => key.startsWith(`${businessId}:`))
      .map(([, order]) => order);
  }
  async listOrdersByCustomer(businessId: string, customerId: string, filters: { limit?: number; cursor?: string }) {
    const pageSize = Math.min(Math.max((filters && filters.limit) || 20, 1), 50);
    const all = [...this.orders.entries()]
      .filter(([key]) => key.startsWith(businessId + ':'))
      .map(([, order]) => order)
      .filter((order) => order.customerId === customerId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    let start = 0;
    if (filters && filters.cursor) {
      const idx = all.findIndex((o) => o.orderId === filters.cursor);
      if (idx < 0) throw new Error('Invalid cursor');
      start = idx + 1;
    }
    const page = all.slice(start, start + pageSize);
    const nextCursor = start + pageSize < all.length ? page[page.length - 1].orderId : undefined;
    const fulfilled = all.filter((o) => o.status === 'fulfilled');
    return {
      orders: page,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      summary: {
        totalOrders: all.length,
        fulfilledOrders: fulfilled.length,
        fulfilledSpendingMinor: fulfilled.reduce((sum, o) => sum + o.totalMinor, 0),
      },
    };
  }


  async getOrder(businessId: string, orderId: string): Promise<OrderRecord | null> {
    return this.orders.get(this.orderKey(businessId, orderId)) ?? null;
  }

  async confirmOrder(
    businessId: string,
    orderId: string,
    uid: string,
    idempotencyKey: string,
  ): Promise<OrderRecord> {
    return this.runTransaction(async () => {
      const order = await this.getOrder(businessId, orderId);
      if (!order) throw new OrderNotFoundError();
      if (order.status === 'reserved') {
        if (order.confirmationIdempotencyKey !== idempotencyKey) {
          throw new OrderConflictError('This order has already been confirmed.');
        }
        return order;
      }
      if (order.status !== 'pending_confirmation') {
        throw new OrderConflictError('Only a pending quote can be confirmed.');
      }

      const products = await this.getProducts(businessId, {
        items: order.items.map(({ productId, quantity }) => ({ productId, quantity })),
      });
      order.items.forEach((item, index) => {
        if (priceToMinorUnits(products[index].price) !== item.unitPriceMinor) {
          throw new OrderConflictError('A product price changed. Refresh and reconfirm the quote.');
        }
      });
      order.items.forEach((item, index) => {
        products[index].reservedQuantity += item.quantity;
      });
      order.status = 'reserved';
      order.confirmedAt = this.now();
      order.confirmedByUid = uid;
      order.confirmationIdempotencyKey = idempotencyKey;
      order.updatedAt = order.confirmedAt;
      return order;
    });
  }

  async cancelOrder(
    businessId: string,
    orderId: string,
    uid: string,
    reason?: string,
  ): Promise<OrderRecord> {
    return this.runTransaction(async () => {
      const order = await this.getOrder(businessId, orderId);
      if (!order) throw new OrderNotFoundError();
      if (order.status === 'cancelled') return order;
      if (order.status === 'fulfilled') {
        throw new OrderConflictError('A fulfilled order cannot be cancelled.');
      }
      if (order.status === 'reserved') {
        order.items.forEach((item) => {
          const product = this.products.products.get(`${businessId}:${item.productId}`);
          assert(product);
          product.reservedQuantity -= item.quantity;
        });
      }
      order.status = 'cancelled';
      order.cancelledAt = this.now();
      order.cancelledByUid = uid;
      if (reason !== undefined) order.cancellationReason = reason;
      order.updatedAt = order.cancelledAt;
      return order;
    });
  }

  async fulfillOrder(
    businessId: string,
    orderId: string,
    uid: string,
  ): Promise<OrderRecord> {
    return this.runTransaction(async () => {
      const order = await this.getOrder(businessId, orderId);
      if (!order) throw new OrderNotFoundError();
      if (order.status === 'fulfilled') return order;
      if (order.status !== 'reserved') {
        throw new OrderConflictError('Only a reserved order can be fulfilled.');
      }
      order.items.forEach((item) => {
        const product = this.products.products.get(`${businessId}:${item.productId}`);
        assert(product);
        product.stockQuantity -= item.quantity;
        product.reservedQuantity -= item.quantity;
      });
      order.status = 'fulfilled';
      order.fulfilledAt = this.now();
      order.fulfilledByUid = uid;
      order.updatedAt = order.fulfilledAt;
      return order;
    });
  }
}

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const tokens = new Map([
  ['owner-token', 'owner-uid'],
  ['staff-token', 'staff-uid'],
  ['viewer-token', 'viewer-uid'],
  ['other-token', 'other-uid'],
]);

const unusedAnalyticsStore: AnalyticsStore = {
  getOverview: async () => {
    throw new Error('Analytics store is not used in order route tests');
  },
};

const unusedCustomerStore: CustomerStore = {
  createCustomer: async () => {
    throw new Error("Customer store is not used in order route tests.");
  },
  listCustomers: async (_businessId: string, _filters: CustomerListFilters): Promise<CustomerRecord[]> => [],
  getCustomer: async (_businessId: string, _customerId: string): Promise<CustomerRecord | null> => null,
  updateCustomer: async (_businessId: string, _customerId: string, _uid: string, _input: Partial<CreateCustomerInput>): Promise<CustomerRecord | null> => null,
  archiveCustomer: async (_businessId: string, _customerId: string, _uid: string): Promise<void> => {},
};

async function startTestServer(
  businessStore: InMemoryBusinessStore,
  productStore: InMemoryProductStore,
  orderStore: InMemoryOrderStore,
): Promise<TestServer> {
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    const uid = tokens.get(token.split('.')[2] ?? '');
    if (!uid) throw new Error('Invalid token');
    return { uid };
  });
  const app = express();
  app.use(express.json());
  app.use(
    '/api/businesses',
    createBusinessesRouter(businessStore, authenticate, productStore, orderStore, unusedAnalyticsStore, unusedCustomerStore),
  );
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/businesses`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function seedProduct(
  productStore: InMemoryProductStore,
  businessId = 'business-one',
  values: Partial<ProductRecord> = {},
): ProductRecord {
  const product: ProductRecord = {
    productId: 'product-one',
    name: 'Himalayan Tea',
    price: 250.5,
    stockQuantity: 8,
    reservedQuantity: 0,
    unit: 'box',
    isActive: true,
    createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    ...values,
  };
  productStore.products.set(`${businessId}:${product.productId}`, product);
  return product;
}

async function request(
  baseUrl: string,
  businessId: string,
  path: string,
  method: string,
  token: string,
  body?: unknown,
  idempotencyKey?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer header.payload.${token}`,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  return fetch(`${baseUrl}/${businessId}/orders${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const quoteBody = {
  items: [{ productId: 'product-one', quantity: 2 }],
};

async function createQuote(
  baseUrl: string,
  token: string,
  key = 'quote-key-one',
  body: unknown = quoteBody,
): Promise<{ response: Response; order: OrderRecord }> {
  const response = await request(
    baseUrl,
    'business-one',
    '/quotes',
    'POST',
    token,
    body,
    key,
  );
  const payload = await response.json() as { order: OrderRecord };
  return { response, order: payload.order };
}

async function setup(
  memberships: Array<[string, string, BusinessRole]> = [
    ['business-one', 'owner-uid', 'owner'],
    ['business-one', 'staff-uid', 'staff'],
    ['business-one', 'viewer-uid', 'viewer'],
    ['business-two', 'other-uid', 'owner'],
  ],
  productValues: Partial<ProductRecord> = {},
): Promise<{
  server: TestServer;
  products: InMemoryProductStore;
  orders: InMemoryOrderStore;
}> {
  const businesses = new InMemoryBusinessStore();
  memberships.forEach(([businessId, uid, role]) =>
    businesses.addMembership(businessId, uid, role),
  );
  const products = new InMemoryProductStore();
  seedProduct(products, 'business-one', productValues);
  const orders = new InMemoryOrderStore(products);
  return {
    server: await startTestServer(businesses, products, orders),
    products,
    orders,
  };
}

test('creates a quote from verified product data and rejects client prices and business IDs', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const { response, order } = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-key-valid',
    {
      ...quoteBody,
      customer: { name: 'Customer One' },
    },
  );
  assert.equal(response.status, 201);
  assert.equal(order.status, 'pending_confirmation');
  assert.equal(order.items[0].productName, 'Himalayan Tea');
  assert.equal(order.items[0].unitPriceMinor, 25050);
  assert.equal(order.items[0].lineTotalMinor, 50100);
  assert.equal(order.totalMinor, 50100);
  assert.equal(order.currency, 'NPR');
  assert.equal(context.products.products.get('business-one:product-one')?.reservedQuantity, 0);

  for (const extra of [
    { price: 1 },
    { totalMinor: 1 },
    { stockQuantity: 100 },
    { businessId: 'business-two' },
  ]) {
    const rejected = await createQuote(
      context.server.baseUrl,
      'owner-token',
      `quote-key-${Object.keys(extra)[0]}`,
      { ...quoteBody, ...extra },
    );
    assert.equal(rejected.response.status, 400);
  }
});

test('rejects unknown, inactive, invalid-quantity, and insufficient-stock quotes', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const unknown = await createQuote(context.server.baseUrl, 'owner-token', 'unknown-product', {
    items: [{ productId: 'missing-product', quantity: 1 }],
  });
  assert.equal(unknown.response.status, 404);

  context.products.products.get('business-one:product-one')!.isActive = false;
  const inactive = await createQuote(context.server.baseUrl, 'owner-token', 'inactive-product');
  assert.equal(inactive.response.status, 409);

  context.products.products.get('business-one:product-one')!.isActive = true;
  const invalidQuantity = await createQuote(context.server.baseUrl, 'owner-token', 'bad-quantity', {
    items: [{ productId: 'product-one', quantity: 0 }],
  });
  assert.equal(invalidQuantity.response.status, 400);

  const insufficient = await createQuote(context.server.baseUrl, 'owner-token', 'not-enough-stock', {
    items: [{ productId: 'product-one', quantity: 9 }],
  });
  assert.equal(insufficient.response.status, 409);
});

test('idempotent quote retries return the same order and changed payload conflicts', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const first = await createQuote(context.server.baseUrl, 'owner-token', 'quote-key-repeat');
  const retry = await createQuote(context.server.baseUrl, 'owner-token', 'quote-key-repeat');
  assert.equal(first.response.status, 201);
  assert.equal(retry.response.status, 200);
  assert.equal(retry.order.orderId, first.order.orderId);

  const changed = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-key-repeat',
    { items: [{ productId: 'product-one', quantity: 3 }] },
  );
  assert.equal(changed.response.status, 409);
});

test('confirmation rechecks changed price and competing reservations cannot oversell', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const first = await createQuote(context.server.baseUrl, 'owner-token', 'quote-price-change');
  context.products.products.get('business-one:product-one')!.price = 251;
  const priceChanged = await request(
    context.server.baseUrl,
    'business-one',
    `/${first.order.orderId}/confirm`,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-price-change',
  );
  assert.equal(priceChanged.status, 409);
  assert.equal(context.products.products.get('business-one:product-one')?.reservedQuantity, 0);

  const product = context.products.products.get('business-one:product-one')!;
  product.price = 250.5;
  product.stockQuantity = 1;
  const quoteOne = await createQuote(context.server.baseUrl, 'owner-token', 'quote-race-one', {
    items: [{ productId: 'product-one', quantity: 1 }],
  });
  const quoteTwo = await createQuote(context.server.baseUrl, 'owner-token', 'quote-race-two', {
    items: [{ productId: 'product-one', quantity: 1 }],
  });
  const confirmations = await Promise.all([
    request(
      context.server.baseUrl,
      'business-one',
      `/${quoteOne.order.orderId}/confirm`,
      'POST',
      'owner-token',
      { confirmed: true },
      'confirm-race-one',
    ),
    request(
      context.server.baseUrl,
      'business-one',
      `/${quoteTwo.order.orderId}/confirm`,
      'POST',
      'owner-token',
      { confirmed: true },
      'confirm-race-two',
    ),
  ]);
  assert.deepEqual(confirmations.map((response) => response.status).sort(), [200, 409]);
  assert.equal(product.reservedQuantity, 1);
});

test('confirmation retries do not reserve twice; cancellation releases once and fulfillment consumes stock', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const { order } = await createQuote(context.server.baseUrl, 'owner-token', 'quote-cancel-once');
  const confirmPath = `/${order.orderId}/confirm`;
  const firstConfirm = await request(
    context.server.baseUrl,
    'business-one',
    confirmPath,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-cancel-once',
  );
  const confirmRetry = await request(
    context.server.baseUrl,
    'business-one',
    confirmPath,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-cancel-once',
  );
  assert.equal(firstConfirm.status, 200);
  assert.equal(confirmRetry.status, 200);
  assert.equal(context.products.products.get('business-one:product-one')?.reservedQuantity, 2);

  const cancelPath = `/${order.orderId}/cancel`;
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    cancelPath,
    'POST',
    'owner-token',
    {},
  )).status, 200);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    cancelPath,
    'POST',
    'owner-token',
    {},
  )).status, 200);
  assert.equal(context.products.products.get('business-one:product-one')?.reservedQuantity, 0);

  const { order: fulfillOrder } = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-fulfill-once',
  );
  await request(
    context.server.baseUrl,
    'business-one',
    `/${fulfillOrder.orderId}/confirm`,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-fulfill-once',
  );
  const fulfillPath = `/${fulfillOrder.orderId}/fulfill`;
  const fulfilled = await request(
    context.server.baseUrl,
    'business-one',
    fulfillPath,
    'POST',
    'owner-token',
    {},
  );
  assert.equal(fulfilled.status, 200);
  const product = context.products.products.get('business-one:product-one');
  assert.equal(product?.stockQuantity, 6);
  assert.equal(product?.reservedQuantity, 0);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    `/${fulfillOrder.orderId}/cancel`,
    'POST',
    'owner-token',
    {},
  )).status, 409);
});

test('viewers can read but cannot write, and membership blocks cross-business access', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const { order } = await createQuote(context.server.baseUrl, 'owner-token', 'quote-viewer-read');

  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    '',
    'GET',
    'viewer-token',
  )).status, 200);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}`,
    'GET',
    'viewer-token',
  )).status, 200);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    '/quotes',
    'POST',
    'viewer-token',
    quoteBody,
    'viewer-quote-key',
  )).status, 403);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/confirm`,
    'POST',
    'viewer-token',
    { confirmed: true },
    'viewer-confirm-key',
  )).status, 403);
  assert.equal((await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/cancel`,
    'POST',
    'staff-token',
    {},
  )).status, 403);
  assert.equal((await request(
    context.server.baseUrl,
    'business-two',
    `/${order.orderId}`,
    'GET',
    'other-token',
  )).status, 404);

  const foreignProduct = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-foreign-product',
    { items: [{ productId: 'product-two', quantity: 1 }] },
  );
  assert.equal(foreignProduct.response.status, 404);
});

test('Viewer cannot cancel a reserved order through the route', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const { response: quoteResponse, order } = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-viewer-cancel',
  );
  assert.equal(quoteResponse.status, 201);

  const confirmation = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/confirm`,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-viewer-cancel',
  );
  assert.equal(confirmation.status, 200);

  const response = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/cancel`,
    'POST',
    'viewer-token',
    {},
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(context.orders.orders.get(`business-one:${order.orderId}`)?.status, 'reserved');
  assert.equal(
    context.products.products.get('business-one:product-one')?.reservedQuantity,
    2,
  );
  assert.equal(context.products.products.get('business-one:product-one')?.stockQuantity, 8);
});

test('Viewer cannot fulfill a reserved order through the route', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const { response: quoteResponse, order } = await createQuote(
    context.server.baseUrl,
    'owner-token',
    'quote-viewer-fulfill',
  );
  assert.equal(quoteResponse.status, 201);

  const confirmation = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/confirm`,
    'POST',
    'owner-token',
    { confirmed: true },
    'confirm-viewer-fulfill',
  );
  assert.equal(confirmation.status, 200);

  const response = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/fulfill`,
    'POST',
    'viewer-token',
    {},
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    success: false,
    message: 'Insufficient business role',
  });
  assert.equal(context.orders.orders.get(`business-one:${order.orderId}`)?.status, 'reserved');
  assert.equal(context.products.products.get('business-one:product-one')?.stockQuantity, 8);
  assert.equal(
    context.products.products.get('business-one:product-one')?.reservedQuantity,
    2,
  );
});

test('minor-unit conversion rounds half-up and quote bodies cannot override prices', async (t) => {
  assert.equal(priceToMinorUnits(12.34), 1234);
  assert.equal(priceToMinorUnits(12.345), 1235);
  assert.equal(priceToMinorUnits(12.344), 1234);

  const context = await setup();
  t.after(context.server.close);
  const price = await request(
    context.server.baseUrl,
    'business-one',
    '/quotes',
    'POST',
    'owner-token',
    { items: [{ productId: 'product-one', quantity: 1 }], price: 12.345 },
    'quote-precision-test',
  );
  assert.equal(price.status, 400);
});

test('Staff creates a quote for an order', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const { response, order } = await createQuote(
    context.server.baseUrl,
    'staff-token',
    'staff-quote-key',
  );
  assert.equal(response.status, 201);
  assert.equal(order.createdByUid, 'staff-uid');
});

test('Staff confirms and reserves an order', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const { order } = await createQuote(
    context.server.baseUrl,
    'staff-token',
    'staff-quote-confirm',
  );

  const response = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/confirm`,
    'POST',
    'staff-token',
    { confirmed: true },
    'staff-confirm-key',
  );
  assert.equal(response.status, 200);
  assert.equal(context.products.products.get('business-one:product-one')?.reservedQuantity, 2);
});

test('Staff fulfills a reserved order', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const { order } = await createQuote(
    context.server.baseUrl,
    'staff-token',
    'staff-quote-fulfill',
  );
  await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/confirm`,
    'POST',
    'staff-token',
    { confirmed: true },
    'staff-confirm-key',
  );

  const response = await request(
    context.server.baseUrl,
    'business-one',
    `/${order.orderId}/fulfill`,
    'POST',
    'staff-token',
    {},
  );
  assert.equal(response.status, 200);
  const product = context.products.products.get('business-one:product-one');
  assert.equal(product?.stockQuantity, 6);
  assert.equal(product?.reservedQuantity, 0);

  const updatedOrder = context.orders.orders.get(`business-one:${order.orderId}`);
  assert.equal(updatedOrder?.status, 'fulfilled');
  assert.equal(updatedOrder?.fulfilledByUid, 'staff-uid');
});
