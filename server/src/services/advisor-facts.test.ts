import test from "node:test";
import assert from "node:assert/strict";
import { Timestamp, FieldPath } from "firebase-admin/firestore";
import { AdvisorFactsService } from "./advisor-facts";
import type { ProductStore } from "./product-store";
import type { ProductRecord } from "../types/product";

class FakeProductStore implements Partial<ProductStore> {
  constructor(public products: ProductRecord[]) {}
  async listProducts(businessId: string): Promise<ProductRecord[]> {
    return this.products;
  }
}

const mockDbFactory = (docsByPath: Record<string, any[]>) => {
  const db: any = {
    databaseId: "test-db",
    docsByPath,
  };
  db.collection = (name: string) => new FakeQuery(db, name, docsByPath);
  return db;
};

class FakeSnapshot {
  constructor(
    readonly id: string,
    private readonly value: Record<string, unknown>,
  ) {}

  data(): Record<string, unknown> {
    return { ...this.value };
  }

  get(field: string): unknown {
    return this.value[field];
  }
}

class FakeDocumentReference {
  constructor(
    private readonly db: any,
    private readonly path: string,
  ) {}

  collection(name: string): FakeQuery {
    return new FakeQuery(this.db, `${this.path}/${name}`, this.db.docsByPath);
  }
}

class FakeQuery {
  private filters: { field: any; operator: string; value: unknown }[] = [];
  private orderFields: { field: any; direction: "asc" | "desc" }[] = [];
  private resultLimit = Number.MAX_SAFE_INTEGER;
  private startAfterDoc: FakeSnapshot | null = null;

  constructor(
    private readonly db: any,
    private readonly path: string,
    private readonly docsByPath: Record<string, any[]>,
  ) {}

  doc(id: string): FakeDocumentReference {
    return new FakeDocumentReference(this.db, `${this.path}/${id}`);
  }

  collection(name: string): FakeQuery {
    return new FakeQuery(this.db, `${this.path}/${name}`, this.docsByPath);
  }

  where(field: any, operator: string, value: unknown): FakeQuery {
    this.filters.push({ field, operator, value });
    return this;
  }

  orderBy(field: any, direction: "asc" | "desc" = "asc"): FakeQuery {
    this.orderFields.push({ field, direction });
    return this;
  }

  limit(value: number): FakeQuery {
    this.resultLimit = value;
    return this;
  }

  startAfter(doc: FakeSnapshot): FakeQuery {
    this.startAfterDoc = doc;
    return this;
  }

  async get(): Promise<{ empty: boolean; docs: FakeSnapshot[] }> {
    let docs = [...(this.docsByPath[this.path] ?? [])];

    for (const filter of this.filters) {
      const field = filter.field;
      docs = docs.filter((doc) => {
        const data = doc.data();
        let docValue: unknown;
        if (field instanceof FieldPath) {
          docValue = doc.id;
        } else {
          docValue = data[field];
        }

        const compareValue =
          filter.value instanceof Timestamp ? filter.value.toDate().getTime() : filter.value;
        const docComparable =
          typeof docValue === "string" && filter.value instanceof Timestamp
            ? Date.parse(docValue)
            : docValue;

        switch (filter.operator) {
          case "==":
            return docComparable === compareValue;
          case ">=":
            return (docComparable as number) >= (compareValue as number);
          case "<":
            return (docComparable as number) < (compareValue as number);
          default:
            return true;
        }
      });
    }

    const orderFieldNames = this.orderFields.map((entry) => {
      if (entry.field instanceof FieldPath) return "__docId__";
      return entry.field;
    });

    docs.sort((left, right) => {
      for (let i = 0; i < orderFieldNames.length; i++) {
        const fieldName = orderFieldNames[i];
        const direction = this.orderFields[i].direction;
        const leftValue =
          fieldName === "__docId__" ? left.id : left.data()[fieldName];
        const rightValue =
          fieldName === "__docId__" ? right.id : right.data()[fieldName];
        const leftComparable =
          typeof leftValue === "string" && fieldName.includes("At")
            ? Date.parse(leftValue)
            : leftValue;
        const rightComparable =
          typeof rightValue === "string" && fieldName.includes("At")
            ? Date.parse(rightValue)
            : rightValue;

        if (leftComparable < rightComparable) return direction === "asc" ? -1 : 1;
        if (leftComparable > rightComparable) return direction === "asc" ? 1 : -1;
      }
      return 0;
    });

    if (this.startAfterDoc) {
      const startIndex = docs.findIndex((doc) => doc.id === this.startAfterDoc!.id);
      if (startIndex >= 0) {
        docs = docs.slice(startIndex + 1);
      }
    }

    docs = docs.slice(0, this.resultLimit);
    return { empty: docs.length === 0, docs };
  }
}

function makeProduct(overrides: Partial<ProductRecord> = {}): ProductRecord {
  return {
    productId: "p1",
    name: "Test Product",
    price: 100,
    stockQuantity: 10,
    unit: "pcs",
    isActive: true,
    reservedQuantity: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeOrder(orderNum: number, overrides: Record<string, unknown> = {}): FakeSnapshot {
  // Generate a unique 64-char hex orderId for each order number
  const orderId = orderNum.toString(16).padStart(64, "0");
  // Generate a unique valid idempotencyKey
  const idempotencyKey = `idem-${orderNum.toString().padStart(8, "0")}-${"a".repeat(48)}`;
  // Generate a unique valid requestFingerprint (64 hex chars)
  const requestFingerprint = orderNum.toString(16).padStart(64, "0");

  const base = {
    orderId,
    status: "fulfilled",
    items: [
      {
        productId: "p1",
        productName: "Test Product",
        unit: "pcs",
        quantity: 1,
        unitPriceMinor: 100,
        lineTotalMinor: 100,
      },
    ],
    currency: "NPR",
    totalMinor: 100,
    createdByUid: "user-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    fulfilledAt: "2026-04-01T00:00:00.000Z",
    idempotencyKey,
    requestFingerprint,
  };
  return new FakeSnapshot(`order-${orderNum}`, { ...base, ...overrides });
}

const mockDb = { databaseId: "test-db" } as any;

// Increment 1 inventory tests

test("1. Active product with available stock", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: 10, reservedQuantity: 2 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.activeProductCount, 1);
  assert.equal(result.outOfStockProductCount, 0);
  assert.equal(result.inventoryFacts.length, 1);
  assert.equal(result.inventoryFacts[0].productId, "p1");
  assert.equal(result.inventoryFacts[0].availableQuantity, 8);
  assert.equal(result.inventoryFacts[0].isOutOfStock, false);
});

test("2. Active product with zero available stock", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: 5, reservedQuantity: 5 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.activeProductCount, 1);
  assert.equal(result.outOfStockProductCount, 1);
  assert.equal(result.inventoryFacts.length, 1);
  assert.equal(result.inventoryFacts[0].productId, "p1");
  assert.equal(result.inventoryFacts[0].availableQuantity, 0);
  assert.equal(result.inventoryFacts[0].isOutOfStock, true);
});

test("3. Inactive product excluded", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", isActive: true }),
    makeProduct({ productId: "p2", isActive: false, stockQuantity: 50 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.activeProductCount, 1);
  assert.equal(result.outOfStockProductCount, 0);
  assert.equal(result.inventoryFacts.length, 1);
  assert.equal(result.inventoryFacts[0].productId, "p1");
});

test("4. Deterministic productId sorting", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p3" }),
    makeProduct({ productId: "p1" }),
    makeProduct({ productId: "p2" }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.inventoryFacts.length, 3);
  assert.equal(result.inventoryFacts[0].productId, "p1");
  assert.equal(result.inventoryFacts[1].productId, "p2");
  assert.equal(result.inventoryFacts[2].productId, "p3");
});

test("5. Correct active and out-of-stock counts", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: 10, reservedQuantity: 2 }),
    makeProduct({ productId: "p2", stockQuantity: 5, reservedQuantity: 5 }),
    makeProduct({ productId: "p3", stockQuantity: 0, reservedQuantity: 0 }),
    makeProduct({ productId: "p4", stockQuantity: 100, reservedQuantity: 0, isActive: false }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.activeProductCount, 3);
  assert.equal(result.outOfStockProductCount, 2);
  assert.equal(result.inventoryFacts.length, 3);
  const outOfStockFacts = result.inventoryFacts.filter((f) => f.isOutOfStock);
  assert.equal(outOfStockFacts.length, 2);
});

test("6. Negative stock quantity rejected", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: -1 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  await assert.rejects(service.getInventoryFacts("b1"), { message: /Invalid stockQuantity/ });
});

test("7. Negative reserved quantity rejected", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", reservedQuantity: -5 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  await assert.rejects(service.getInventoryFacts("b1"), { message: /Invalid reservedQuantity/ });
});

test("8. Reserved quantity greater than stock rejected", async () => {
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: 5, reservedQuantity: 10 }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  await assert.rejects(service.getInventoryFacts("b1"), { message: /Reserved quantity exceeds stock/ });
});

test("9. Unsafe integer values rejected", async () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  const store = new FakeProductStore([
    makeProduct({ productId: "p1", stockQuantity: unsafe }),
  ]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  await assert.rejects(service.getInventoryFacts("b1"), { message: /Invalid stockQuantity/ });
});

test("10. Empty product list returns empty facts and zero counts", async () => {
  const store = new FakeProductStore([]);
  const service = new AdvisorFactsService(mockDb, store as any, "test-project");
  const result = await service.getInventoryFacts("b1");

  assert.equal(result.activeProductCount, 0);
  assert.equal(result.outOfStockProductCount, 0);
  assert.deepEqual(result.inventoryFacts, []);
});

// Increment 2 zero-sales tests

function makeZeroSalesSetup(
  products: ProductRecord[],
  orders: FakeSnapshot[] = [],
  now = new Date("2026-06-15T12:00:00.000Z"),
) {
  const docsByPath: Record<string, FakeSnapshot[]> = {
    "businesses/b1/orders": orders,
  };
  const db = mockDbFactory(docsByPath) as any;
  const store = new FakeProductStore(products);
  const service = new AdvisorFactsService(db, store as any, "test-project");
  return { service, now, window: service.calculateReportingWindow(now) };
}

test("11. Eligible active product with no fulfilled sales is included", async () => {
  const { service, now } = makeZeroSalesSetup([makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })]);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 1);
  assert.equal(result.zeroSalesProducts[0].productId, "p1");
  assert.equal(result.missingOrInvalidCreatedAtProducts, 0);
});

test("12. Active product with fulfilled sales is excluded", async () => {
  const { service, now } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })],
    [makeOrder(1, { items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: 1, unitPriceMinor: 100, lineTotalMinor: 100 }] })],
  );
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 0);
});

test("13. Inactive product is excluded", async () => {
  const { service, now } = makeZeroSalesSetup([makeProduct({ productId: "p1", isActive: false, createdAt: "2026-01-01T00:00:00.000Z" })]);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 0);
  assert.equal(result.missingOrInvalidCreatedAtProducts, 0);
});

test("14. Product created after window start is excluded", async () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const serviceHolder = makeZeroSalesSetup([], [], now);
  const start = serviceHolder.window.start;
  const afterStart = new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const { service, now: testNow } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: afterStart })],
    [],
    now,
  );
  const result = await service.getZeroSalesProducts("b1", testNow);

  assert.equal(result.zeroSalesProducts.length, 0);
});

test("15. Product created exactly at window start is included", async () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const { service, window } = makeZeroSalesSetup([], [], now);
  const atStart = window.start.toISOString();
  const finalSetup = makeZeroSalesSetup([makeProduct({ productId: "p1", createdAt: atStart })], [], now);
  const result = await finalSetup.service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 1);
  assert.equal(result.zeroSalesProducts[0].productId, "p1");
});

test("16. Product created before window start is included", async () => {
  const now = new Date("2026-06-15T12:00:00.000Z");
  const { window } = makeZeroSalesSetup([], [], now);
  const beforeStart = new Date(window.start.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const { service } = makeZeroSalesSetup([makeProduct({ productId: "p1", createdAt: beforeStart })], [], now);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 1);
  assert.equal(result.zeroSalesProducts[0].productId, "p1");
});

test("17. Missing or invalid createdAt is counted and excluded", async () => {
  const { service, now } = makeZeroSalesSetup([
    makeProduct({ productId: "p1", createdAt: "not-a-date" }),
  ]);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 0);
  assert.equal(result.missingOrInvalidCreatedAtProducts, 1);
});

test("18. Fulfilled quantities aggregate across multiple orders", async () => {
  const { service, now } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })],
    [
      makeOrder(1, { items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: 2, unitPriceMinor: 100, lineTotalMinor: 200 }], totalMinor: 200 }),
      makeOrder(2, { items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: 3, unitPriceMinor: 100, lineTotalMinor: 300 }], totalMinor: 300 }),
    ],
  );
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 0);
});

test("19. Non-fulfilled orders are excluded by the Firestore query filter", async () => {
  const orders = [
    makeOrder(1, { status: "cancelled", items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: 5, unitPriceMinor: 100, lineTotalMinor: 500 }], totalMinor: 500 }),
  ];
  const { service, now } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })],
    orders,
  );
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 1);
  assert.equal(result.zeroSalesProducts[0].productId, "p1");
});

test("20. Malformed in-window fulfilled order fails closed", async () => {
  const orders = [makeOrder(1, { items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: 0, unitPriceMinor: 100, lineTotalMinor: 0 }], totalMinor: 0 })];
  const { service, now } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })],
    orders,
  );

  await assert.rejects(service.getZeroSalesProducts("b1", now), { message: /In-window order schema validation failed/ });
});

test("21. Deterministic productId ordering", async () => {
  const { service, now } = makeZeroSalesSetup([
    makeProduct({ productId: "p3", createdAt: "2026-01-01T00:00:00.000Z" }),
    makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" }),
    makeProduct({ productId: "p2", createdAt: "2026-01-01T00:00:00.000Z" }),
  ]);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 3);
  assert.equal(result.zeroSalesProducts[0].productId, "p1");
  assert.equal(result.zeroSalesProducts[1].productId, "p2");
  assert.equal(result.zeroSalesProducts[2].productId, "p3");
});

test("22. Empty products and orders return an empty list", async () => {
  const { service, now } = makeZeroSalesSetup([], []);
  const result = await service.getZeroSalesProducts("b1", now);

  assert.equal(result.zeroSalesProducts.length, 0);
  assert.equal(result.missingOrInvalidCreatedAtProducts, 0);
});

test("23. Duplicate active product IDs fail closed", async () => {
  const { service, now } = makeZeroSalesSetup([
    makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" }),
    makeProduct({ productId: "p1", name: "Duplicate", createdAt: "2026-01-01T00:00:00.000Z" }),
  ]);

  await assert.rejects(service.getZeroSalesProducts("b1", now), { message: /Duplicate active product ID/ });
});

test("24. Unsafe fulfilled-quantity aggregation fails closed", async () => {
  // Use quantities that are individually safe integers but aggregate exceeds MAX_SAFE_INTEGER
  // MAX_SAFE_INTEGER = 9007199254740991
  // Each order uses quantity = 4503599627370496 (2^52), which is safe
  // Two such orders aggregate to 9007199254740992 > MAX_SAFE_INTEGER
  const qty = 4503599627370496; // 2^52, a safe integer
  const unitPriceMinor = 1;
  const lineTotalMinor = qty * unitPriceMinor; // = qty, still safe

  const unsafeOrders = [
    makeOrder(1, {
      items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: qty, unitPriceMinor, lineTotalMinor }],
      totalMinor: lineTotalMinor,
    }),
    makeOrder(2, {
      items: [{ productId: "p1", productName: "Test Product", unit: "pcs", quantity: qty, unitPriceMinor, lineTotalMinor }],
      totalMinor: lineTotalMinor,
    }),
  ];
  const { service, now } = makeZeroSalesSetup(
    [makeProduct({ productId: "p1", createdAt: "2026-01-01T00:00:00.000Z" })],
    unsafeOrders,
  );

  await assert.rejects(service.getZeroSalesProducts("b1", now), { message: /Fulfilled quantity aggregation overflow/ });
});
