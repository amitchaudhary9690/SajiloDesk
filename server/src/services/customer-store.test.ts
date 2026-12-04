import assert from "node:assert/strict";
import test from "node:test";
import {
  CustomerNotFoundError,
  InvalidCustomerCursorError,
  FirestoreCustomerStore,
} from "./customer-store";
import type { CustomerRecord } from "../types/customer";

class FakeFirestore {
  records = new Map<string, CustomerRecord>();
  private nextId = 1;
  collection(path: string) { return new FakeCollection(this, path); }
  async runTransaction(operation: any) { return operation(new FakeTransaction()); }
  createId() { return `new-id-${this.nextId++}`; }
}

class FakeCollection {
  constructor(
    readonly db: FakeFirestore,
    readonly path: string,
    private readonly filters: Array<{ field: string; value: unknown }> = [],
    private readonly orderings: Array<{ field: string; direction: string }> = [],
    private readonly pageSize = Number.MAX_SAFE_INTEGER,
    private readonly startAfterId?: string,
  ) {}

  doc(id?: string) {
    return new FakeDocument(this.db, `${this.path}/${id ?? this.db.createId()}`);
  }

  where(field: string, _operator: string, value: unknown) {
    return new FakeCollection(this.db, this.path, [...this.filters, { field, value }], this.orderings, this.pageSize, this.startAfterId);
  }

  orderBy(field: unknown, direction = "asc") {
    return new FakeCollection(
      this.db,
      this.path,
      this.filters,
      [...this.orderings, { field: typeof field === "string" ? field : "__name__", direction }],
      this.pageSize,
      this.startAfterId,
    );
  }

  limit(pageSize: number) {
    return new FakeCollection(this.db, this.path, this.filters, this.orderings, pageSize, this.startAfterId);
  }

  startAfter(document: { id: string }) {
    return new FakeCollection(this.db, this.path, this.filters, this.orderings, this.pageSize, document.id);
  }

  async get() {
    const prefix = `${this.path}/`;
    let records = [...this.db.records.entries()]
      .filter(([path, data]) => path.startsWith(prefix) && this.filters.every(
        filter => data[filter.field as keyof CustomerRecord] === filter.value,
      ))
      .map(([path, data]) => ({ id: path.slice(prefix.length), data }));

    records.sort((a, b) => {
      for (const ordering of this.orderings) {
        const left = ordering.field === "__name__" ? a.id : a.data[ordering.field as keyof CustomerRecord];
        const right = ordering.field === "__name__" ? b.id : b.data[ordering.field as keyof CustomerRecord];
        const comparison = left === right ? 0 : String(left) < String(right) ? -1 : 1;
        if (comparison !== 0) return ordering.direction === "desc" ? -comparison : comparison;
      }
      return 0;
    });

    if (this.startAfterId) {
      const startIndex = records.findIndex(record => record.id === this.startAfterId);
      records = records.slice(startIndex + 1);
    }

    return {
      docs: records.slice(0, this.pageSize).map(record => ({
        id: record.id,
        data: () => record.data,
      })),
    };
  }
}

class FakeDocument {
  readonly id: string;
  constructor(readonly db: FakeFirestore, readonly path: string) {
    this.id = path.slice(path.lastIndexOf("/") + 1);
  }
  collection(name: string) { return new FakeCollection(this.db, `${this.path}/${name}`); }
  async set(data: CustomerRecord) { this.db.records.set(this.path, data); }
  async get() {
    const data = this.db.records.get(this.path);
    return { exists: data !== undefined, id: this.id, data: () => data };
  }
  update(data: Partial<CustomerRecord>) {
    const current = this.db.records.get(this.path);
    if (!current) throw new Error("Missing document");
    this.db.records.set(this.path, { ...current, ...data });
  }
}

class FakeTransaction {
  async get(ref: FakeDocument) { return ref.get(); }
  update(ref: FakeDocument, data: Partial<CustomerRecord>) { ref.update(data); }
}

const record = (businessId: string, customerId: string, createdAt: string): CustomerRecord => ({
  businessId,
  customerId,
  name: customerId,
  createdAt,
  updatedAt: createdAt,
  createdBy: "uid1",
  updatedBy: "uid1",
  archivedAt: null,
  archivedBy: null,
});

test("Firestore customer store initializes archive fields and lists new customers as active", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  const customer = await store.createCustomer("biz1", "uid1", { name: "Alice" });

  assert.equal(customer.name, "Alice");
  assert.equal(customer.createdBy, "uid1");
  assert.equal(customer.archivedAt, null);
  assert.equal(customer.archivedBy, null);
  assert.deepEqual(await store.listCustomers("biz1", {}), [customer]);

  const updated = await store.updateCustomer("biz1", customer.customerId, "uid1", { name: "Alice Smith" });
  assert.equal(updated?.name, "Alice Smith");
  assert.equal(updated?.updatedBy, "uid1");
});

test("Firestore customer store retrieves only active customers", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  const active = record("biz1", "active-customer", "now");
  const archived = { ...record("biz1", "archived-customer", "now"), archivedAt: "archived" };
  db.records.set("businesses/biz1/customers/active-customer", active);
  db.records.set("businesses/biz1/customers/archived-customer", archived);

  assert.deepEqual(await store.getCustomer("biz1", active.customerId), active);
  assert.equal(await store.getCustomer("biz1", archived.customerId), null);
});

test("Firestore customer store does not update or re-archive archived customers", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  const archived = { ...record("biz1", "archived-customer", "now"), archivedAt: "archived" };
  const path = "businesses/biz1/customers/archived-customer";
  db.records.set(path, archived);

  assert.equal(
    await store.updateCustomer("biz1", archived.customerId, "uid2", { name: "Changed" }),
    null,
  );
  await assert.rejects(
    store.archiveCustomer("biz1", archived.customerId, "uid2"),
    CustomerNotFoundError,
  );
  assert.deepEqual(db.records.get(path), archived);
});

test("Firestore customer store applies the default and maximum page sizes", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  for (let index = 0; index < 55; index++) {
    const customer = record("biz1", `customer-${String(index).padStart(2, "0")}`, "same-time");
    db.records.set(`businesses/biz1/customers/${customer.customerId}`, customer);
  }

  assert.equal((await store.listCustomers("biz1", {})).length, 20);
  assert.equal((await store.listCustomers("biz1", { limit: 50 })).length, 50);
});

test("Firestore customer pagination is stable without duplicates or skipped records", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  for (let index = 0; index < 7; index++) {
    const customer = record("biz1", `customer-${index}`, "same-time");
    db.records.set(`businesses/biz1/customers/${customer.customerId}`, customer);
  }

  const first = await store.listCustomers("biz1", { limit: 3 });
  const second = await store.listCustomers("biz1", { limit: 3, cursor: first[2].customerId });
  const third = await store.listCustomers("biz1", { limit: 3, cursor: second[2].customerId });

  const pagedIds = [...first, ...second, ...third].map(customer => customer.customerId);
  const expectedIds = [...db.records.values()]
    .map(customer => customer.customerId)
    .sort((a, b) => b.localeCompare(a));
  assert.deepEqual(pagedIds, expectedIds);
  assert.equal(new Set(pagedIds).size, expectedIds.length);
});

test("Firestore customer cursors cannot cross business boundaries", async () => {
  const db = new FakeFirestore();
  const store = new FirestoreCustomerStore(db as any);
  const customer = record("biz1", "customer-one", "now");
  db.records.set("businesses/biz1/customers/customer-one", customer);

  await assert.rejects(
    store.listCustomers("biz2", { cursor: customer.customerId }),
    InvalidCustomerCursorError,
  );
});

test("Firestore customer store identifies a missing customer during archive", async () => {
  const store = new FirestoreCustomerStore(new FakeFirestore() as any);
  await assert.rejects(
    store.archiveCustomer("biz1", "missing", "uid1"),
    CustomerNotFoundError,
  );
});
