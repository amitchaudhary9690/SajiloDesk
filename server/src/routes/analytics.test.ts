import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import express from 'express';
import test from 'node:test';
import { createFirebaseTokenMiddleware } from '../middleware/verify-firebase-token';
import type { AnalyticsOverviewFilters, AnalyticsOverviewResult, AnalyticsStore } from '../services/analytics-store';
import type { BusinessStore } from '../services/business-store';
import type { BusinessRecord, BusinessRole, BusinessWithRole, CreateBusinessInput } from '../types/business';
import type { OrderRecord, OrderStatus } from '../types/order';
import type { ProductRecord } from '../types/product';
import { createAnalyticsRouter } from './analytics';

interface AnalyticsFixture {
  products: ProductRecord[];
  orders: OrderRecord[];
}

interface TestIdentity {
  uid: string;
}

const identities: Record<string, TestIdentity> = {
  owner: { uid: 'owner-uid' },
  admin: { uid: 'admin-uid' },
  staff: { uid: 'staff-uid' },
  viewer: { uid: 'viewer-uid' },
  outsider: { uid: 'outsider-uid' },
};

class InMemoryBusinessStore implements BusinessStore {
  private readonly memberships = new Map<string, BusinessRole>();

  addMembership(businessId: string, uid: string, role: BusinessRole): void {
    this.memberships.set(`${businessId}:${uid}`, role);
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error('Not used by analytics route tests.');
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

class InMemoryAnalyticsStore implements AnalyticsStore {
  readonly calls: Array<{ businessId: string; filters: AnalyticsOverviewFilters }> = [];

  constructor(private readonly businesses: Map<string, AnalyticsFixture>) {}

  async getOverview(
    businessId: string,
    filters: AnalyticsOverviewFilters,
  ): Promise<AnalyticsOverviewResult> {
    this.calls.push({ businessId, filters: { ...filters } });
    const fixture = this.businesses.get(businessId) ?? { products: [], orders: [] };

    let totalStockQuantity = 0;
    let totalReservedQuantity = 0;
    for (const product of fixture.products) {
      totalStockQuantity += product.stockQuantity;
      totalReservedQuantity += product.reservedQuantity;
    }

    const orders = fixture.orders.filter((order) => isWithinRange(order.createdAt, filters));
    const byStatus: AnalyticsOverviewResult['orders']['byStatus'] = {
      pending_confirmation: 0,
      reserved: 0,
      cancelled: 0,
      fulfilled: 0,
    };
    for (const order of orders) {
      byStatus[order.status] += 1;
    }

    const totalRevenueMinor = fixture.orders
      .filter((order) =>
        order.status === 'fulfilled' &&
        order.fulfilledAt !== undefined &&
        isWithinRange(order.fulfilledAt, filters),
      )
      .reduce((total, order) => total + order.totalMinor, 0);

    return {
      products: { total: fixture.products.length },
      inventory: {
        totalStockQuantity,
        totalReservedQuantity,
        availableQuantity: totalStockQuantity - totalReservedQuantity,
      },
      orders: {
        total: orders.length,
        byStatus,
      },
      revenue: {
        totalMinor: totalRevenueMinor,
        currency: 'NPR',
      },
      filters: {
        startDate: filters.startDate ?? null,
        endDate: filters.endDate ?? null,
      },
    };
  }
}

function isWithinRange(value: string, filters: AnalyticsOverviewFilters): boolean {
  const timestamp = Date.parse(value);
  if (filters.startDate && timestamp < Date.parse(filters.startDate)) {
    return false;
  }
  if (filters.endDate && timestamp >= Date.parse(filters.endDate)) {
    return false;
  }
  return true;
}

function createProduct(
  productId: string,
  stockQuantity: number,
  reservedQuantity: number,
): ProductRecord {
  const timestamp = '2026-01-01T00:00:00.000Z';
  return {
    productId,
    name: `Product ${productId}`,
    price: 100,
    stockQuantity,
    reservedQuantity,
    unit: 'item',
    isActive: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function createOrder(
  orderId: string,
  status: OrderStatus,
  createdAt: string,
  totalMinor = 0,
  fulfilledAt?: string,
): OrderRecord {
  return {
    orderId,
    status,
    items: [],
    currency: 'NPR',
    totalMinor,
    createdByUid: 'customer-uid',
    createdAt,
    updatedAt: createdAt,
    ...(fulfilledAt === undefined ? {} : { fulfilledAt }),
    idempotencyKey: `key-${orderId}`,
    requestFingerprint: `fingerprint-${orderId}`,
  };
}

function createDefaultFixtures(): Map<string, AnalyticsFixture> {
  const timestamp = '2026-01-05T12:00:00.000Z';
  return new Map([
    ['business-one', {
      products: [
        createProduct('one', 10, 2),
        createProduct('two', 20, 4),
        createProduct('three', 5, 0),
      ],
      orders: [
        createOrder('pending', 'pending_confirmation', timestamp, 99999),
        createOrder('reserved', 'reserved', timestamp, 88888),
        createOrder('cancelled', 'cancelled', timestamp, 77777),
        createOrder('fulfilled-one', 'fulfilled', timestamp, 125, timestamp),
        createOrder('fulfilled-two', 'fulfilled', timestamp, 250, timestamp),
      ],
    }],
    ['business-two', {
      products: [createProduct('other', 2, 1)],
      orders: [
        createOrder('other-order', 'fulfilled', timestamp, 990, timestamp),
      ],
    }],
  ]);
}

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(
  analyticsStore: AnalyticsStore,
  businessStore: InMemoryBusinessStore,
): Promise<TestServer> {
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    const identityName = token.split('.').at(-1) ?? '';
    const identity = identities[identityName];
    if (!identity) {
      throw new Error('Invalid test token.');
    }
    return identity;
  });
  const app = express();
  app.use(express.json());
  app.use(authenticate);
  app.use(
    '/api/businesses/:businessId/analytics',
    createAnalyticsRouter(analyticsStore, businessStore),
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

async function requestOverview(
  baseUrl: string,
  businessId: string,
  identityName: string | null,
  filters?: Record<string, string>,
): Promise<Response> {
  const url = new URL(`${baseUrl}/${businessId}/analytics/overview`);
  for (const [key, value] of Object.entries(filters ?? {})) {
    url.searchParams.set(key, value);
  }
  const headers: Record<string, string> = {};
  if (identityName) {
    headers.Authorization = `Bearer header.payload.${identityName}`;
  }
  return fetch(url, { headers });
}

interface TestContext {
  server: TestServer;
  businessStore: InMemoryBusinessStore;
  analyticsStore: InMemoryAnalyticsStore;
}

async function setup(
  fixtures = createDefaultFixtures(),
): Promise<TestContext> {
  const businessStore = new InMemoryBusinessStore();
  for (const [identityName, role] of [
    ['owner', 'owner'],
    ['admin', 'admin'],
    ['staff', 'staff'],
    ['viewer', 'viewer'],
  ] as const) {
    businessStore.addMembership('business-one', identities[identityName].uid, role);
  }
  businessStore.addMembership('business-two', identities.owner.uid, 'admin');
  businessStore.addMembership('business-empty', identities.owner.uid, 'owner');

  const analyticsStore = new InMemoryAnalyticsStore(fixtures);
  return {
    server: await startTestServer(analyticsStore, businessStore),
    businessStore,
    analyticsStore,
  };
}

async function readOverview(response: Response): Promise<AnalyticsOverviewResult> {
  const payload = await response.json() as {
    success: boolean;
    overview: AnalyticsOverviewResult;
  };
  assert.equal(payload.success, true);
  return payload.overview;
}

test('returns overview with accurate product, inventory, order, and revenue totals', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const response = await requestOverview(context.server.baseUrl, 'business-one', 'owner');
  assert.equal(response.status, 200);
  assert.deepEqual(await readOverview(response), {
    products: { total: 3 },
    inventory: {
      totalStockQuantity: 35,
      totalReservedQuantity: 6,
      availableQuantity: 29,
    },
    orders: {
      total: 5,
      byStatus: {
        pending_confirmation: 1,
        reserved: 1,
        cancelled: 1,
        fulfilled: 2,
      },
    },
    revenue: { totalMinor: 375, currency: 'NPR' },
    filters: { startDate: null, endDate: null },
  });
});

test('all four business roles can read analytics', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  for (const identityName of ['owner', 'admin', 'staff', 'viewer']) {
    const response = await requestOverview(
      context.server.baseUrl,
      'business-one',
      identityName,
    );
    assert.equal(response.status, 200, `${identityName} should be allowed`);
  }
  assert.equal(context.analyticsStore.calls.length, 4);
});

test('unauthenticated analytics requests return 401', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const response = await requestOverview(context.server.baseUrl, 'business-one', null);
  assert.equal(response.status, 401);
  assert.equal(context.analyticsStore.calls.length, 0);
});

test('non-members cannot read analytics', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const response = await requestOverview(context.server.baseUrl, 'business-one', 'outsider');
  assert.equal(response.status, 403);
  assert.equal(context.analyticsStore.calls.length, 0);
});

test('invalid analytics aggregates produce a generic server error', async (t) => {
  const businessStore = new InMemoryBusinessStore();
  businessStore.addMembership('business-one', identities.owner.uid, 'owner');
  const analyticsStore: AnalyticsStore = {
    getOverview: async () => {
      throw new Error('Unsafe analytics aggregate contains private data.');
    },
  };
  const server = await startTestServer(analyticsStore, businessStore);
  t.after(server.close);

  const originalConsoleError = console.error;
  console.error = () => undefined;
  try {
    const response = await requestOverview(server.baseUrl, 'business-one', 'owner');
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.deepEqual(payload, {
      success: false,
      message: 'Unable to load analytics',
    });
    assert.doesNotMatch(JSON.stringify(payload), /private data/);
  } finally {
    console.error = originalConsoleError;
  }
});

test('analytics are isolated by business and tenant', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const firstResponse = await requestOverview(
    context.server.baseUrl,
    'business-one',
    'owner',
  );
  const secondResponse = await requestOverview(
    context.server.baseUrl,
    'business-two',
    'owner',
  );

  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal((await readOverview(firstResponse)).products.total, 3);
  assert.equal((await readOverview(secondResponse)).products.total, 1);
  assert.deepEqual(
    context.analyticsStore.calls.map((call) => call.businessId),
    ['business-one', 'business-two'],
  );
});

test('empty business data returns zero totals', async (t) => {
  const context = await setup();
  t.after(context.server.close);

  const response = await requestOverview(
    context.server.baseUrl,
    'business-empty',
    'owner',
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await readOverview(response), {
    products: { total: 0 },
    inventory: {
      totalStockQuantity: 0,
      totalReservedQuantity: 0,
      availableQuantity: 0,
    },
    orders: {
      total: 0,
      byStatus: {
        pending_confirmation: 0,
        reserved: 0,
        cancelled: 0,
        fulfilled: 0,
      },
    },
    revenue: { totalMinor: 0, currency: 'NPR' },
    filters: { startDate: null, endDate: null },
  });
});

test('counts more than 100 orders without list pagination', async (t) => {
  const timestamp = '2026-01-05T12:00:00.000Z';
  const orders = Array.from({ length: 125 }, (_, index) => {
    const statuses: OrderStatus[] = [
      'pending_confirmation',
      'reserved',
      'cancelled',
      'fulfilled',
    ];
    const status = statuses[index % statuses.length];
    return createOrder(
      `bulk-${index}`,
      status,
      timestamp,
      100,
      status === 'fulfilled' ? timestamp : undefined,
    );
  });
  const context = await setup(new Map([
    ['business-one', { products: [], orders }],
  ]));
  t.after(context.server.close);

  const response = await requestOverview(context.server.baseUrl, 'business-one', 'owner');
  assert.equal(response.status, 200);
  const overview = await readOverview(response);
  assert.equal(overview.orders.total, 125);
  assert.deepEqual(overview.orders.byStatus, {
    pending_confirmation: 32,
    reserved: 31,
    cancelled: 31,
    fulfilled: 31,
  });
  assert.equal(overview.revenue.totalMinor, 3100);
});

test('startDate is inclusive and endDate is exclusive for createdAt counts and fulfilledAt revenue', async (t) => {
  const startDate = '2026-01-01T00:00:00.000Z';
  const endDate = '2026-01-10T00:00:00.000Z';
  const context = await setup(new Map([
    ['business-one', {
      products: [],
      orders: [
        createOrder('at-start', 'fulfilled', startDate, 100, startDate),
        createOrder('inside', 'reserved', '2026-01-05T00:00:00.000Z', 1000),
        createOrder('created-before', 'fulfilled', '2025-12-31T23:59:59.999Z', 400, '2026-01-05T00:00:00.000Z'),
        createOrder('fulfilled-at-end', 'fulfilled', '2026-01-05T00:00:00.000Z', 500, endDate),
        createOrder('created-at-end', 'fulfilled', endDate, 300, '2026-01-02T00:00:00.000Z'),
        createOrder('inside-both', 'fulfilled', '2026-01-09T00:00:00.000Z', 200, '2026-01-09T00:00:00.000Z'),
      ],
    }],
  ]));
  t.after(context.server.close);

  const response = await requestOverview(context.server.baseUrl, 'business-one', 'owner', {
    startDate,
    endDate,
  });
  assert.equal(response.status, 200);
  const overview = await readOverview(response);
  assert.equal(overview.orders.total, 4);
  assert.deepEqual(overview.orders.byStatus, {
    pending_confirmation: 0,
    reserved: 1,
    cancelled: 0,
    fulfilled: 3,
  });
  assert.equal(overview.revenue.totalMinor, 1000);
  assert.deepEqual(overview.filters, { startDate, endDate });
});

test('supports open-ended startDate and endDate filters', async (t) => {
  const context = await setup(new Map([
    ['business-one', {
      products: [],
      orders: [
        createOrder('jan-one', 'fulfilled', '2026-01-01T00:00:00.000Z', 100, '2026-01-02T00:00:00.000Z'),
        createOrder('jan-five', 'fulfilled', '2026-01-05T00:00:00.000Z', 200, '2026-01-04T00:00:00.000Z'),
        createOrder('jan-ten', 'fulfilled', '2026-01-10T00:00:00.000Z', 300, '2026-01-10T00:00:00.000Z'),
        createOrder('dec-thirty-one', 'fulfilled', '2025-12-31T00:00:00.000Z', 400, '2025-12-30T00:00:00.000Z'),
      ],
    }],
  ]));
  t.after(context.server.close);

  const startDate = '2026-01-05T00:00:00.000Z';
  const startResponse = await requestOverview(
    context.server.baseUrl,
    'business-one',
    'owner',
    { startDate },
  );
  assert.equal(startResponse.status, 200);
  const startOverview = await readOverview(startResponse);
  assert.equal(startOverview.orders.total, 2);
  assert.equal(startOverview.revenue.totalMinor, 300);
  assert.deepEqual(startOverview.filters, { startDate, endDate: null });

  const endDate = '2026-01-05T00:00:00.000Z';
  const endResponse = await requestOverview(
    context.server.baseUrl,
    'business-one',
    'owner',
    { endDate },
  );
  assert.equal(endResponse.status, 200);
  const endOverview = await readOverview(endResponse);
  assert.equal(endOverview.orders.total, 2);
  assert.equal(endOverview.revenue.totalMinor, 700);
  assert.deepEqual(endOverview.filters, { startDate: null, endDate });
});

test('rejects invalid dates and startDate values that are not earlier than endDate', async (t) => {
  const context = await setup();
  t.after(context.server.close);
  const invalidRanges: Array<Record<string, string>> = [
    { startDate: 'not-a-date' },
    { endDate: 'not-a-date' },
    { startDate: '2026-01-05T00:00:00.000Z', endDate: '2026-01-05T00:00:00.000Z' },
    { startDate: '2026-01-06T00:00:00.000Z', endDate: '2026-01-05T00:00:00.000Z' },
  ];

  for (const filters of invalidRanges) {
    const response = await requestOverview(
      context.server.baseUrl,
      'business-one',
      'owner',
      filters,
    );
    assert.equal(response.status, 400);
  }
  assert.equal(context.analyticsStore.calls.length, 0);
});
