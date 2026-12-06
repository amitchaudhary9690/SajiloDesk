import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import {
  FirestoreOrderStore,
  OrderConflictError,
} from './order-store';

type Data = Record<string, unknown>;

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

class FakeDocumentReference {
  readonly id: string;

  constructor(readonly db: FakeFirestore, readonly path: string) {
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
  private maxResults = Number.MAX_SAFE_INTEGER;

  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
    private readonly field: string,
    private readonly direction: 'asc' | 'desc',
  ) {}

  limit(count: number): FakeQuery {
    this.maxResults = count;
    return this;
  }

  async get(): Promise<{ docs: FakeSnapshot[] }> {
    const docs = this.db.children(this.path)
      .sort((left, right) => {
        const leftValue = left.get(this.field);
        const rightValue = right.get(this.field);
        const leftTime = leftValue instanceof Timestamp ? leftValue.toMillis() : 0;
        const rightTime = rightValue instanceof Timestamp ? rightValue.toMillis() : 0;
        return this.direction === 'desc' ? rightTime - leftTime : leftTime - rightTime;
      })
      .slice(0, this.maxResults);
    return { docs };
  }
}

class FakeCollectionReference {
  constructor(private readonly db: FakeFirestore, private readonly path: string) {}

  doc(id: string): FakeDocumentReference {
    return new FakeDocumentReference(this.db, `${this.path}/${id}`);
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): FakeQuery {
    return new FakeQuery(this.db, this.path, field, direction);
  }
}

type Write =
  | { kind: 'create'; ref: FakeDocumentReference; data: Data }
  | { kind: 'update'; ref: FakeDocumentReference; data: Data };

class FakeTransaction {
  readonly writes: Write[] = [];
  private hasWritten = false;

  constructor(private readonly db: FakeFirestore) {}

  async get(ref: FakeDocumentReference): Promise<FakeSnapshot> {
    if (this.hasWritten) {
      throw new Error('Firestore transactions must perform reads before writes.');
    }
    return this.db.read(ref);
  }

  create(ref: FakeDocumentReference, data: Data): void {
    this.hasWritten = true;
    this.writes.push({ kind: 'create', ref, data });
  }

  update(ref: FakeDocumentReference, data: Data): void {
    this.hasWritten = true;
    this.writes.push({ kind: 'update', ref, data });
  }
}

class FakeFirestore {
  readonly databaseId = 'default';
  readonly records = new Map<string, Data>();
  private lockTail: Promise<void> = Promise.resolve();

  collection(name: string): FakeCollectionReference {
    return new FakeCollectionReference(this, name);
  }

  seed(path: string, data: Data): void {
    this.records.set(path, { ...data });
  }

  async read(ref: FakeDocumentReference): Promise<FakeSnapshot> {
    const value = this.records.get(ref.path);
    return new FakeSnapshot(ref.path, value === undefined ? undefined : { ...value });
  }

  children(path: string): FakeSnapshot[] {
    const prefix = `${path}/`;
    return [...this.records.entries()]
      .filter(([recordPath]) =>
        recordPath.startsWith(prefix) &&
        !recordPath.slice(prefix.length).includes('/'),
      )
      .map(([recordPath, data]) => new FakeSnapshot(recordPath, { ...data }));
  }

  async runTransaction<T>(operation: (transaction: FakeTransaction) => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const transaction = new FakeTransaction(this);
      const result = await operation(transaction);
      this.commit(transaction.writes);
      return result;
    } finally {
      release();
    }
  }

  private commit(writes: Write[]): void {
    for (const write of writes) {
      if (write.kind === 'create' && this.records.has(write.ref.path)) {
        throw new Error('Document already exists.');
      }
    }
    for (const write of writes) {
      const previous = this.records.get(write.ref.path) ?? {};
      const next = write.kind === 'create' ? {} : { ...previous };
      for (const [field, value] of Object.entries(write.data)) {
        next[field] = field.endsWith('At') && !(value instanceof Timestamp)
          ? Timestamp.now()
          : value;
      }
      this.records.set(write.ref.path, next);
    }
  }
}

function fixture(stockQuantity = 8, reservedQuantity?: number): {
  db: FakeFirestore;
  store: FirestoreOrderStore;
} {
  const db = new FakeFirestore();
  const timestamp = Timestamp.fromDate(new Date(Date.UTC(2026, 0, 1)));
  db.seed('businesses/business-one/products/product-one', {
    name: 'Himalayan Tea',
    price: 250.5,
    stockQuantity,
    ...(reservedQuantity === undefined ? {} : { reservedQuantity }),
    unit: 'box',
    isActive: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  return {
    db,
    store: new FirestoreOrderStore(db as unknown as FirebaseFirestore.Firestore),
  };
}

function createHashForTest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

test('Firestore order store prices quotes from product documents and defaults legacy reservations to zero', async () => {
  const { db, store } = fixture(8);
  const result = await store.createQuote('business-one', 'owner-uid', 'quote-key-one', {
    items: [{ productId: 'product-one', quantity: 2 }],
  });

  assert.equal(result.created, true);
  assert.equal(result.order.items[0].productName, 'Himalayan Tea');
  assert.equal(result.order.items[0].unitPriceMinor, 25050);
  assert.equal(result.order.totalMinor, 50100);
  assert.equal(
    result.order.requestFingerprint,
    createHashForTest(JSON.stringify({
      items: [{ productId: 'product-one', quantity: 2 }],
      customer: null,
    })),
  );
  assert.equal(db.records.get('businesses/business-one/products/product-one')?.reservedQuantity, undefined);
  assert.equal(result.order.status, 'pending_confirmation');
  assert.equal((await store.listOrders('business-one')).length, 1);
  assert.equal(
    (await store.getOrder('business-one', result.order.orderId))?.orderId,
    result.order.orderId,
  );
});

test('Firestore order store enforces quote idempotency and rejects changed payloads', async () => {
  const { store } = fixture();
  const input = { items: [{ productId: 'product-one', quantity: 1 }] };
  const created = await store.createQuote('business-one', 'owner-uid', 'quote-key-repeat', input);
  const retry = await store.createQuote('business-one', 'owner-uid', 'quote-key-repeat', input);

  assert.equal(created.created, true);
  assert.equal(retry.created, false);
  assert.equal(retry.order.orderId, created.order.orderId);
  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-repeat', {
      items: [{ productId: 'product-one', quantity: 2 }],
    }),
    OrderConflictError,
  );
});

test('quote creation rejects legacy prices with sub-paisa precision instead of losing precision', async () => {
  const { db, store } = fixture();
  db.records.get('businesses/business-one/products/product-one')!.price = 250.555;

  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-sub-paisa', {
      items: [{ productId: 'product-one', quantity: 1 }],
    }),
    OrderConflictError,
  );
  assert.equal(db.records.has(
    `businesses/business-one/orders/${createHashForTest('quote-key-sub-paisa')}`,
  ), false);
});

test('confirmation rechecks prices and reserves inventory only once', async () => {
  const { db, store } = fixture();
  const quote = await store.createQuote('business-one', 'owner-uid', 'quote-key-confirm', {
    items: [{ productId: 'product-one', quantity: 2 }],
  });


  const productPath = 'businesses/business-one/products/product-one';
  db.records.get(productPath)!.price = 251;
  await assert.rejects(
    store.confirmOrder('business-one', quote.order.orderId, 'owner-uid', 'confirm-key-one'),
    OrderConflictError,
  );
  assert.equal(db.records.get(productPath)?.reservedQuantity, undefined);

  db.records.get(productPath)!.price = 250.5;
  const confirmed = await store.confirmOrder(
    'business-one',
    quote.order.orderId,
    'owner-uid',
    'confirm-key-one',
  );
  const retry = await store.confirmOrder(
    'business-one',
    quote.order.orderId,
    'owner-uid',
    'confirm-key-one',
  );
  assert.equal(confirmed.status, 'reserved');
  assert.equal(retry.status, 'reserved');
  assert.equal(db.records.get(productPath)?.reservedQuantity, 2);
});

test('cancellation releases reservations once and fulfillment consumes reserved stock', async () => {
  const { db, store } = fixture();
  const quote = await store.createQuote('business-one', 'owner-uid', 'quote-key-cancel', {
    items: [{ productId: 'product-one', quantity: 2 }],
  });
  await store.confirmOrder('business-one', quote.order.orderId, 'owner-uid', 'confirm-key-cancel');

  await store.cancelOrder('business-one', quote.order.orderId, 'owner-uid');
  await store.cancelOrder('business-one', quote.order.orderId, 'owner-uid');
  const productPath = 'businesses/business-one/products/product-one';
  assert.equal(db.records.get(productPath)?.reservedQuantity, 0);

  const pendingQuote = await store.createQuote(
    'business-one',
    'owner-uid',
    'quote-key-pending-cancel',
    { items: [{ productId: 'product-one', quantity: 1 }] },
  );
  await store.cancelOrder('business-one', pendingQuote.order.orderId, 'owner-uid');
  assert.equal(db.records.get(productPath)?.reservedQuantity, 0);

  const nextQuote = await store.createQuote('business-one', 'owner-uid', 'quote-key-fulfill', {
    items: [{ productId: 'product-one', quantity: 2 }],
  });
  await store.confirmOrder('business-one', nextQuote.order.orderId, 'owner-uid', 'confirm-key-fulfill');
  const fulfilled = await store.fulfillOrder('business-one', nextQuote.order.orderId, 'owner-uid');
  assert.equal(fulfilled.status, 'fulfilled');
  assert.equal(db.records.get(productPath)?.stockQuantity, 6);
  assert.equal(db.records.get(productPath)?.reservedQuantity, 0);
});

test('concurrent confirmations cannot reserve the same last unit in the transaction store', async () => {
  const { db, store } = fixture(1);
  const one = await store.createQuote('business-one', 'owner-uid', 'quote-key-one-unit-a', {
    items: [{ productId: 'product-one', quantity: 1 }],
  });
  const two = await store.createQuote('business-one', 'owner-uid', 'quote-key-one-unit-b', {
    items: [{ productId: 'product-one', quantity: 1 }],
  });
  const results = await Promise.allSettled([
    store.confirmOrder('business-one', one.order.orderId, 'owner-uid', 'confirm-key-one-unit-a'),
    store.confirmOrder('business-one', two.order.orderId, 'owner-uid', 'confirm-key-one-unit-b'),
  ]);
  const product = db.records.get('businesses/business-one/products/product-one');

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(product?.reservedQuantity, 1);
});

test('quote creation with customerId works and snapshots customer details', async () => {
  const { db, store } = fixture();
  db.seed('businesses/business-one/customers/cust-one', {
    customerId: 'cust-one',
    businessId: 'business-one',
    name: 'Ram Sharma',
    phone: '9841000000',
    email: 'ram@example.com',
    archivedAt: null,
  });

  const result = await store.createQuote('business-one', 'owner-uid', 'quote-key-cust', {
    items: [{ productId: 'product-one', quantity: 1 }],
    customerId: 'cust-one',
    customer: { name: 'Client supplied name', contact: 'client@example.com' },
  });

  assert.equal(result.order.customerId, 'cust-one');
  assert.equal(result.order.customer?.name, 'Ram Sharma');
  assert.equal(result.order.customer?.contact, '9841000000');
});

test('email-only customer snapshots email as contact', async () => {
  const { db, store } = fixture();
  const email = `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.test`;
  db.seed('businesses/business-one/customers/cust-email', {
    customerId: 'cust-email',
    businessId: 'business-one',
    email,
    archivedAt: null,
  });

  const result = await store.createQuote('business-one', 'owner-uid', 'quote-key-email', {
    items: [{ productId: 'product-one', quantity: 1 }],
    customerId: 'cust-email',
  });

  assert.equal(result.order.customer?.contact, email);
});

test('quote creation with missing customerId fails', async () => {
  const { store } = fixture();
  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-missing-cust', {
      items: [{ productId: 'product-one', quantity: 1 }],
      customerId: 'non-existent',
    }),
    OrderConflictError,
  );
});

test('quote creation with archived customerId fails', async () => {
  const { db, store } = fixture();
  db.seed('businesses/business-one/customers/cust-archived', {
    customerId: 'cust-archived',
    businessId: 'business-one',
    name: 'Archived Customer',
    archivedAt: '2026-01-01T00:00:00Z',
  });
  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-archived-cust', {
      items: [{ productId: 'product-one', quantity: 1 }],
      customerId: 'cust-archived',
    }),
    OrderConflictError,
  );
});

test('quote creation with customerId from another business fails', async () => {
  const { db, store } = fixture();
  db.seed('businesses/business-two/customers/cust-other-biz', {
    customerId: 'cust-other-biz',
    businessId: 'business-two',
    name: 'Other Biz Customer',
    archivedAt: null,
  });
  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-other-biz-cust', {
      items: [{ productId: 'product-one', quantity: 1 }],
      customerId: 'cust-other-biz',
    }),
    OrderConflictError,
  );
});

test('customer snapshot remains unchanged after source customer changes', async () => {
  const { db, store } = fixture();
  const customerPath = 'businesses/business-one/customers/cust-snapshot';
  db.seed(customerPath, {
    customerId: 'cust-snapshot',
    businessId: 'business-one',
    name: 'Original Name',
    phone: '9800000000',
    archivedAt: null,
  });

  const created = await store.createQuote('business-one', 'owner-uid', 'quote-key-snap', {
    items: [{ productId: 'product-one', quantity: 1 }],
    customerId: 'cust-snapshot',
  });

  const record = db.records.get(customerPath);
  if (record) {
    record.name = 'Changed Name';
  }

  const fetched = await store.getOrder('business-one', created.order.orderId);

  assert.equal(fetched?.customer?.name, 'Original Name');
});

test('same idempotency key with different customerId fails', async () => {
  const { db, store } = fixture();
  db.seed('businesses/business-one/customers/cust-a', {
    customerId: 'cust-a',
    businessId: 'business-one',
    name: 'Customer A',
    archivedAt: null,
  });
  db.seed('businesses/business-one/customers/cust-b', {
    customerId: 'cust-b',
    businessId: 'business-one',
    name: 'Customer B',
    archivedAt: null,
  });

  const inputA = {
    items: [{ productId: 'product-one', quantity: 1 }],
    customerId: 'cust-a',
  };
  const inputB = {
    items: [{ productId: 'product-one', quantity: 1 }],
    customerId: 'cust-b',
  };

  await store.createQuote('business-one', 'owner-uid', 'quote-key-same-idemp', inputA);
  await assert.rejects(
    store.createQuote('business-one', 'owner-uid', 'quote-key-same-idemp', inputB),
    OrderConflictError,
  );
});

test('legacy quote with customer object and no customerId works', async () => {
  const { store } = fixture();
  const result = await store.createQuote('business-one', 'owner-uid', 'quote-key-legacy-cust', {
    items: [{ productId: 'product-one', quantity: 1 }],
    customer: { name: 'Legacy Name', contact: 'legacy@example.com' },
  });

  assert.equal(result.order.customerId, undefined);
  assert.equal(result.order.customer?.name, 'Legacy Name');
  assert.equal(result.order.customer?.contact, 'legacy@example.com');
});
