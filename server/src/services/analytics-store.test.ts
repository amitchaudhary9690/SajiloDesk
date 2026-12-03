import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { FirestoreOrderStore } from './order-store';
import { FirestoreProductStore } from './product-store';
import {
  FirestoreAnalyticsStore,
} from './analytics-store';

interface QueryFilter {
  field: string;
  operator: string;
  value: unknown;
}

interface AggregateFieldDescription {
  type: string;
  field: string | null;
}

interface AggregateCall {
  path: string;
  filters: QueryFilter[];
  fields: Record<string, AggregateFieldDescription>;
}

type AggregateResolver = (call: AggregateCall) => Record<string, number>;

class FakeDocumentReference {
  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
  ) {}

  collection(name: string): FakeQuery {
    return new FakeQuery(this.db, `${this.path}/${name}`, []);
  }
}

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
    private readonly filters: QueryFilter[],
  ) {}

  doc(id: string): FakeDocumentReference {
    return new FakeDocumentReference(this.db, `${this.path}/${id}`);
  }

  where(field: string, operator: string, value: unknown): FakeQuery {
    return new FakeQuery(this.db, this.path, [...this.filters, { field, operator, value }]);
  }

  aggregate(spec: Record<string, unknown>) {
    const fields: Record<string, AggregateFieldDescription> = {};
    for (const [name, aggregate] of Object.entries(spec)) {
      const aggregateObject =
        typeof aggregate === 'object' && aggregate !== null ? aggregate : {};
      const aggregateType = Reflect.get(aggregateObject, 'aggregateType');
      const aggregateField = Reflect.get(aggregateObject, '_field');
      fields[name] = {
        type: String(aggregateType),
        field: typeof aggregateField === 'string' ? aggregateField : null,
      };
    }

    return {
      get: async () => {
        const data = await this.db.runAggregate({
          path: this.path,
          filters: this.filters,
          fields,
        });
        return { data: () => data };
      },
    };
  }
}

class FakeFirestore {
  readonly calls: AggregateCall[] = [];

  constructor(
    private readonly resolveAggregate: AggregateResolver = defaultAggregateResult,
    private readonly beforeAggregate?: () => Promise<void>,
  ) {}

  collection(name: string): FakeQuery {
    return new FakeQuery(this, name, []);
  }

  get databaseId(): string {
    return 'analytics-test';
  }

  async runAggregate(call: AggregateCall): Promise<Record<string, number>> {
    this.calls.push(call);
    await this.beforeAggregate?.();
    return this.resolveAggregate(call);
  }
}

function defaultAggregateResult(call: AggregateCall): Record<string, number> {
  if (call.path.endsWith('/products')) {
    return {
      productCount: 2,
      totalStockQuantity: 18,
      totalReservedQuantity: 6,
    };
  }

  const status = call.filters.find((filter) => filter.field === 'status')?.value;
  if (call.fields.total?.type === 'sum') {
    return { total: 1234 };
  }
  if (typeof status === 'string') {
    const statusCounts: Record<string, number> = {
      pending_confirmation: 1,
      reserved: 2,
      cancelled: 3,
      fulfilled: 4,
    };
    return { count: statusCounts[status] ?? 0 };
  }
  return { total: 10 };
}

function createAnalyticsStore(db: FakeFirestore): FirestoreAnalyticsStore {
  const firestore = db as unknown as Firestore;
  return new FirestoreAnalyticsStore(
    firestore,
    new FirestoreProductStore(firestore),
    new FirestoreOrderStore(firestore),
    'analytics-test-project',
  );
}

function dateFilters(call: AggregateCall, field: string): QueryFilter[] {
  return call.filters.filter((filter) => filter.field === field);
}

test('uses scoped aggregates and preserves createdAt and fulfilledAt date filters', async () => {
  const db = new FakeFirestore();
  const store = createAnalyticsStore(db);
  const startDate = '2026-01-01T00:00:00.000Z';
  const endDate = '2026-02-01T00:00:00.000Z';

  const result = await store.getOverview('business-one', { startDate, endDate });

  assert.deepEqual(result, {
    products: { total: 2 },
    inventory: {
      totalStockQuantity: 18,
      totalReservedQuantity: 6,
      availableQuantity: 12,
    },
    orders: {
      total: 10,
      byStatus: {
        pending_confirmation: 1,
        reserved: 2,
        cancelled: 3,
        fulfilled: 4,
      },
    },
    revenue: { totalMinor: 1234, currency: 'NPR' },
    filters: { startDate, endDate },
  });

  assert.equal(db.calls.length, 7);
  assert.equal(
    db.calls.find((call) => call.path.endsWith('/products'))?.path,
    'businesses/business-one/products',
  );
  assert.equal(
    db.calls.filter((call) => call.path.endsWith('/orders')).length,
    6,
  );
  assert.ok(db.calls.every((call) =>
    call.path === 'businesses/business-one/products' ||
    call.path === 'businesses/business-one/orders',
  ));

  const productQuery = db.calls.find((call) => call.path.endsWith('/products'));
  assert.deepEqual(productQuery?.fields, {
    productCount: { type: 'count', field: null },
    totalStockQuantity: { type: 'sum', field: 'stockQuantity' },
    totalReservedQuantity: { type: 'sum', field: 'reservedQuantity' },
  });

  const statusQueries = db.calls.filter((call) =>
    call.path.endsWith('/orders') &&
    call.fields.count?.type === 'count',
  );
  assert.equal(statusQueries.length, 4);
  for (const query of statusQueries) {
    assert.deepEqual(
      dateFilters(query, 'createdAt').map((filter) => filter.operator),
      ['>=', '<'],
    );
    assert.ok(query.filters.some((filter) => filter.field === 'status'));
  }

  const revenueQuery = db.calls.find((call) =>
    call.path.endsWith('/orders') &&
    call.fields.total?.type === 'sum',
  );
  assert.ok(revenueQuery);
  assert.deepEqual(
    dateFilters(revenueQuery, 'fulfilledAt').map((filter) => filter.operator),
    ['>=', '<'],
  );
  assert.equal(dateFilters(revenueQuery, 'createdAt').length, 0);
  assert.ok(revenueQuery.filters.some((filter) =>
    filter.field === 'status' && filter.value === 'fulfilled',
  ));

  for (const query of db.calls) {
    for (const filter of [
      ...dateFilters(query, 'createdAt'),
      ...dateFilters(query, 'fulfilledAt'),
    ]) {
      assert.ok(filter.value instanceof Timestamp);
    }
  }
});

test('rejects unsafe counts, sums, and invalid inventory totals', async () => {
  const invalidCases: Array<{
    name: string;
    matches: (call: AggregateCall) => boolean;
    values: Record<string, number>;
  }> = [
    {
      name: 'product count',
      matches: (call) => call.path.endsWith('/products'),
      values: { productCount: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      name: 'stock sum',
      matches: (call) => call.path.endsWith('/products'),
      values: { totalStockQuantity: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      name: 'reserved sum',
      matches: (call) => call.path.endsWith('/products'),
      values: { totalReservedQuantity: -1 },
    },
    {
      name: 'available inventory',
      matches: (call) => call.path.endsWith('/products'),
      values: { totalStockQuantity: 2, totalReservedQuantity: 3 },
    },
    {
      name: 'total order count',
      matches: (call) => call.path.endsWith('/orders') && call.fields.total?.type === 'count',
      values: { total: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      name: 'status count',
      matches: (call) => call.path.endsWith('/orders') && call.fields.count?.type === 'count',
      values: { count: 1.5 },
    },
    {
      name: 'revenue sum',
      matches: (call) => call.path.endsWith('/orders') && call.fields.total?.type === 'sum',
      values: { total: Number.MAX_SAFE_INTEGER + 1 },
    },
  ];

  const originalConsoleError = console.error;
  console.error = () => undefined;
  try {
    for (const invalidCase of invalidCases) {
      const db = new FakeFirestore((call) => ({
        ...defaultAggregateResult(call),
        ...(invalidCase.matches(call) ? invalidCase.values : {}),
      }));
      await assert.rejects(
        createAnalyticsStore(db).getOverview('business-one', {}),
        /Invalid analytics aggregate/,
        invalidCase.name,
      );
    }
  } finally {
    console.error = originalConsoleError;
  }
});

test('starts all independent product and order aggregations concurrently', async () => {
  let releaseAggregations: (() => void) | undefined;
  const aggregateGate = new Promise<void>((resolve) => {
    releaseAggregations = resolve;
  });
  const db = new FakeFirestore(defaultAggregateResult, () => aggregateGate);
  const pendingOverview = createAnalyticsStore(db).getOverview('business-one', {});

  assert.equal(db.calls.length, 7);
  assert.equal(db.calls.filter((call) => call.path.endsWith('/products')).length, 1);
  assert.equal(db.calls.filter((call) => call.path.endsWith('/orders')).length, 6);

  releaseAggregations?.();
  const result = await pendingOverview;
  assert.equal(result.orders.total, 10);
});
