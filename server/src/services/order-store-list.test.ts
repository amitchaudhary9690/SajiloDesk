import assert from 'node:assert/strict';
import test from 'node:test';
import { AggregateField, FieldPath, Timestamp } from 'firebase-admin/firestore';
import { FirestoreOrderStore } from './order-store';

type Data = Record<string, unknown>;
type OrderStatus = 'pending_confirmation' | 'reserved' | 'cancelled' | 'fulfilled';
type QueryFilter = { field: string; op: string; value: unknown };
type QueryOrdering = { field: string | '__name__'; direction: 'asc' | 'desc' };

class FakeSnapshot {
  readonly id: string;
  readonly exists: boolean;

  constructor(readonly path: string, private readonly value?: Data) {
    this.id = path.split('/').pop() ?? '';
    this.exists = value !== undefined;
  }

  data(): Data | undefined {
    return this.value === undefined ? undefined : { ...this.value };
  }

  get(field: string): unknown {
    return this.value?.[field];
  }
}

class FakeFirestore {
  readonly databaseId = 'default';
  readonly records = new Map<string, Data>();

  collection(name: string): FakeCollectionReference {
    return new FakeCollectionReference(this, name);
  }

  seed(path: string, data: Data): void {
    this.records.set(path, { ...data });
  }

  read(ref: { path: string }): FakeSnapshot {
    const value = this.records.get(ref.path);
    return new FakeSnapshot(ref.path, value === undefined ? undefined : { ...value });
  }

  children(path: string): FakeSnapshot[] {
    const prefix = `${path}/`;
    return [...this.records.entries()]
      .filter(([recordPath]) => {
        const relativePath = recordPath.slice(prefix.length);
        return recordPath.startsWith(prefix) && !relativePath.includes('/');
      })
      .map(([recordPath, data]) => new FakeSnapshot(recordPath, { ...data }));
  }
}

class FakeDocumentReference {
  readonly id: string;

  constructor(private readonly db: FakeFirestore, readonly path: string) {
    this.id = path.split('/').pop() ?? '';
  }

  collection(name: string): FakeCollectionReference {
    return new FakeCollectionReference(this.db, `${this.path}/${name}`);
  }

  async get(): Promise<FakeSnapshot> {
    return this.db.read(this);
  }
}

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
    private readonly filters: readonly QueryFilter[] = [],
    private readonly orderings: readonly QueryOrdering[] = [],
    private readonly maxResults = Number.MAX_SAFE_INTEGER,
    private readonly cursor?: FakeSnapshot,
  ) {}

  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.path,
      [...this.filters, { field, op, value }],
      this.orderings,
      this.maxResults,
      this.cursor,
    );
  }

  orderBy(field: unknown, direction: 'asc' | 'desc' = 'asc'): FakeQuery {
    const queryField: QueryOrdering['field'] = typeof field === 'string'
      ? field
      : '__name__';
    return new FakeQuery(
      this.db,
      this.path,
      this.filters,
      [...this.orderings, { field: queryField, direction }],
      this.maxResults,
      this.cursor,
    );
  }

  limit(count: number): FakeQuery {
    return new FakeQuery(
      this.db,
      this.path,
      this.filters,
      this.orderings,
      count,
      this.cursor,
    );
  }

  startAfter(cursor: FakeSnapshot): FakeQuery {
    return new FakeQuery(
      this.db,
      this.path,
      this.filters,
      this.orderings,
      this.maxResults,
      cursor,
    );
  }

  aggregate(spec: Record<string, unknown>): {
    get: () => Promise<{ data: () => Record<string, number> }>;
  } {
    return {
      get: async () => {
        const matchingDocs = this.getMatchingDocs();
        const data: Record<string, number> = {};

        for (const [key, aggregateField] of Object.entries(spec)) {
          const fieldSpec = aggregateField as {
            aggregateType?: string;
            _field?: string;
          };
          if (fieldSpec.aggregateType === 'count') {
            data[key] = matchingDocs.length;
          } else if (fieldSpec.aggregateType === 'sum' && fieldSpec._field) {
            data[key] = matchingDocs.reduce((sum, doc) => {
              const value = doc.get(fieldSpec._field!);
              return sum + (typeof value === 'number' ? value : 0);
            }, 0);
          } else {
            throw new Error(`Unsupported aggregate field: ${key}`);
          }
        }

        return { data: () => data };
      },
    };
  }

  async get(): Promise<{ docs: FakeSnapshot[] }> {
    const docs = this.getMatchingDocs();
    docs.sort((left, right) => {
      for (const ordering of this.orderings) {
        const comparison = ordering.field === '__name__'
          ? left.id.localeCompare(right.id)
          : compareValues(left.get(ordering.field), right.get(ordering.field));
        if (comparison !== 0) {
          return ordering.direction === 'desc' ? -comparison : comparison;
        }
      }
      return 0;
    });

    const cursorIndex = this.cursor
      ? docs.findIndex((doc) => doc.id === this.cursor?.id)
      : -1;
    if (this.cursor && cursorIndex < 0) {
      throw new Error('Cursor document is not in this query.');
    }

    return { docs: docs.slice(cursorIndex + 1, cursorIndex + 1 + this.maxResults) };
  }

  private getMatchingDocs(): FakeSnapshot[] {
    return this.db.children(this.path).filter((doc) =>
      this.filters.every((filter) => {
        if (filter.op !== '==') {
          throw new Error(`Unsupported query operator: ${filter.op}`);
        }
        return doc.get(filter.field) === filter.value;
      }),
    );
  }
}

class FakeCollectionReference {
  constructor(private readonly db: FakeFirestore, private readonly path: string) {}

  doc(id: string): FakeDocumentReference {
    return new FakeDocumentReference(this.db, `${this.path}/${id}`);
  }

  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(this.db, this.path).where(field, op, value);
  }

  orderBy(field: unknown, direction: 'asc' | 'desc' = 'asc'): FakeQuery {
    return new FakeQuery(this.db, this.path).orderBy(field, direction);
  }
}

function compareValues(left: unknown, right: unknown): number {
  if (left instanceof Timestamp && right instanceof Timestamp) {
    return left.toMillis() - right.toMillis();
  }
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left.localeCompare(right);
  }
  return 0;
}

function orderId(character: string): string {
  return character.repeat(64);
}

function orderFixture(
  status: OrderStatus,
  totalMinor: number,
  createdAt: Timestamp,
  customerId: string,
  documentId: string,
): Data {
  return {
    status,
    items: [{
      productId: 'product-1',
      productName: 'Test product',
      unit: 'piece',
      quantity: 1,
      unitPriceMinor: totalMinor,
      lineTotalMinor: totalMinor,
    }],
    currency: 'NPR',
    totalMinor,
    customerId,
    createdByUid: 'user-1',
    createdAt,
    updatedAt: createdAt,
    idempotencyKey: `test-key-${documentId}`,
    requestFingerprint: documentId,
  };
}

function seedOrder(
  db: FakeFirestore,
  businessId: string,
  documentId: string,
  customerId: string,
  status: OrderStatus,
  totalMinor: number,
  createdAt: Timestamp,
): void {
  db.seed(
    `businesses/${businessId}/orders/${documentId}`,
    orderFixture(status, totalMinor, createdAt, customerId, documentId),
  );
}

test('listOrdersByCustomer returns orders linked to the requested customer', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'pending_confirmation', 100, createdAt);
  seedOrder(db, 'biz-1', orderId('b'), 'cust-B', 'pending_confirmation', 200, createdAt);

  const result = await store.listOrdersByCustomer('biz-1', 'cust-A', {});

  assert.deepEqual(result.orders.map((order) => order.orderId), [orderId('a')]);
  assert.equal(result.orders[0].customerId, 'cust-A');
});

test('listOrdersByCustomer never returns orders from another business', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'pending_confirmation', 100, createdAt);
  seedOrder(db, 'biz-2', orderId('b'), 'cust-A', 'pending_confirmation', 200, createdAt);

  const result = await store.listOrdersByCustomer('biz-1', 'cust-A', {});

  assert.deepEqual(result.orders.map((order) => order.orderId), [orderId('a')]);
});

test('listOrdersByCustomer returns newest orders first', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const older = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));
  const newer = Timestamp.fromDate(new Date('2026-01-02T00:00:00.000Z'));

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'pending_confirmation', 100, older);
  seedOrder(db, 'biz-1', orderId('b'), 'cust-A', 'pending_confirmation', 200, newer);

  const result = await store.listOrdersByCustomer('biz-1', 'cust-A', {});

  assert.deepEqual(result.orders.map((order) => order.orderId), [orderId('b'), orderId('a')]);
  assert.equal(result.orders[0].createdAt, newer.toDate().toISOString());
});

test('listOrdersByCustomer paginates without duplicate or skipped orders', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));
  const expectedIds = [orderId('e'), orderId('d'), orderId('c'), orderId('b'), orderId('a')];

  for (const id of expectedIds) {
    seedOrder(db, 'biz-1', id, 'cust-A', 'pending_confirmation', 100, createdAt);
  }

  const firstPage = await store.listOrdersByCustomer('biz-1', 'cust-A', { limit: 2 });
  assert.ok(firstPage.nextCursor);
  const secondPage = await store.listOrdersByCustomer('biz-1', 'cust-A', {
    limit: 2,
    cursor: firstPage.nextCursor,
  });
  assert.ok(secondPage.nextCursor);
  const thirdPage = await store.listOrdersByCustomer('biz-1', 'cust-A', {
    limit: 2,
    cursor: secondPage.nextCursor,
  });

  const actualIds = [...firstPage.orders, ...secondPage.orders, ...thirdPage.orders]
    .map((order) => order.orderId);
  assert.deepEqual(actualIds, expectedIds);
  assert.equal(new Set(actualIds).size, expectedIds.length);
  assert.equal(thirdPage.nextCursor, undefined);
});

test('listOrdersByCustomer returns accurate aggregate summaries', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'fulfilled', 1000, createdAt);
  seedOrder(db, 'biz-1', orderId('b'), 'cust-A', 'fulfilled', 500, createdAt);
  seedOrder(db, 'biz-1', orderId('c'), 'cust-A', 'reserved', 200, createdAt);
  seedOrder(db, 'biz-1', orderId('d'), 'cust-A', 'cancelled', 300, createdAt);
  seedOrder(db, 'biz-1', orderId('e'), 'cust-B', 'fulfilled', 9000, createdAt);

  const result = await store.listOrdersByCustomer('biz-1', 'cust-A', {});

  assert.deepEqual(result.summary, {
    totalOrders: 4,
    fulfilledOrders: 2,
    fulfilledSpendingMinor: 1500,
  });
});

test('listOrdersByCustomer counts only fulfilled orders in spending', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'fulfilled', 1234, createdAt);
  seedOrder(db, 'biz-1', orderId('b'), 'cust-A', 'pending_confirmation', 888, createdAt);
  seedOrder(db, 'biz-1', orderId('c'), 'cust-A', 'reserved', 777, createdAt);
  seedOrder(db, 'biz-1', orderId('d'), 'cust-A', 'cancelled', 999, createdAt);

  const result = await store.listOrdersByCustomer('biz-1', 'cust-A', {});

  assert.equal(result.summary.totalOrders, 4);
  assert.equal(result.summary.fulfilledOrders, 1);
  assert.equal(result.summary.fulfilledSpendingMinor, 1234);
});

test('listOrdersByCustomer rejects invalid cursors', async () => {
  const db = new FakeFirestore();
  const store = new FirestoreOrderStore(db as any);
  const createdAt = Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z'));
  const otherCustomerOrder = orderId('b');

  seedOrder(db, 'biz-1', orderId('a'), 'cust-A', 'pending_confirmation', 100, createdAt);
  seedOrder(db, 'biz-1', otherCustomerOrder, 'cust-B', 'pending_confirmation', 200, createdAt);

  await assert.rejects(
    store.listOrdersByCustomer('biz-1', 'cust-A', { cursor: orderId('c') }),
    /Invalid cursor/,
  );
  await assert.rejects(
    store.listOrdersByCustomer('biz-1', 'cust-A', { cursor: otherCustomerOrder }),
    /Invalid cursor/,
  );
});
