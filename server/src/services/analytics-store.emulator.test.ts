import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { FirestoreOrderStore } from './order-store';
import { FirestoreProductStore } from './product-store';
import { FirestoreAnalyticsStore } from './analytics-store';

const DEMO_PROJECT_ID = 'demo-sajilodesk';

function assertEmulatorEnvironment(): void {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!emulatorHost) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is required; run this test through Firebase CLI emulators:exec.',
    );
  }
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(emulatorHost)) {
    throw new Error('Analytics emulator tests only allow a local Firestore Emulator host.');
  }

  for (const projectId of [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
  ]) {
    if (projectId !== undefined && projectId !== DEMO_PROJECT_ID) {
      throw new Error(`Analytics emulator tests require project ${DEMO_PROJECT_ID}.`);
    }
  }
}

assertEmulatorEnvironment();

test('Firestore analytics aggregates scoped inventory and date-filtered orders', async (t: TestContext) => {
  const app = initializeApp(
    { projectId: DEMO_PROJECT_ID },
    `analytics-emulator-${randomUUID()}`,
  );
  const db = getFirestore(app, 'default');
  if (db.databaseId !== 'default') {
    await deleteApp(app);
    throw new Error('Analytics emulator tests require the default Firestore database.');
  }

  const businessId = `analytics-emulator-${randomUUID()}`;
  const businessRef = db.collection('businesses').doc(businessId);
  const products = businessRef.collection('products');
  const orders = businessRef.collection('orders');
  const store = new FirestoreAnalyticsStore(
    db,
    new FirestoreProductStore(db, DEMO_PROJECT_ID),
    new FirestoreOrderStore(db, DEMO_PROJECT_ID),
    DEMO_PROJECT_ID,
  );

  t.after(async () => {
    try {
      const [productSnapshot, orderSnapshot] = await Promise.all([
        products.get(),
        orders.get(),
      ]);
      const batch = db.batch();
      for (const document of [...productSnapshot.docs, ...orderSnapshot.docs]) {
        batch.delete(document.ref);
      }
      batch.delete(businessRef);
      await batch.commit();
    } finally {
      await deleteApp(app);
    }
  });

  await Promise.all([
    products.doc('product-one').set({
      name: 'Product One',
      price: 10,
      stockQuantity: 10,
      reservedQuantity: 2,
      unit: 'piece',
      isActive: true,
      createdAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z')),
      updatedAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z')),
    }),
    products.doc('product-two').set({
      name: 'Product Two',
      price: 20,
      stockQuantity: 20,
      reservedQuantity: 4,
      unit: 'piece',
      isActive: true,
      createdAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z')),
      updatedAt: Timestamp.fromDate(new Date('2026-01-01T00:00:00.000Z')),
    }),
  ]);

  const startDate = '2026-01-01T00:00:00.000Z';
  const endDate = '2026-01-10T00:00:00.000Z';
  const orderFixtures = [
    {
      id: 'pending',
      status: 'pending_confirmation',
      createdAt: startDate,
      totalMinor: 900,
    },
    {
      id: 'reserved',
      status: 'reserved',
      createdAt: '2026-01-03T00:00:00.000Z',
      totalMinor: 800,
    },
    {
      id: 'cancelled',
      status: 'cancelled',
      createdAt: '2026-01-04T00:00:00.000Z',
      totalMinor: 700,
    },
    {
      id: 'fulfilled-inside',
      status: 'fulfilled',
      createdAt: '2026-01-05T00:00:00.000Z',
      fulfilledAt: '2026-01-06T00:00:00.000Z',
      totalMinor: 125,
    },
    {
      id: 'created-at-end',
      status: 'fulfilled',
      createdAt: endDate,
      fulfilledAt: '2026-01-07T00:00:00.000Z',
      totalMinor: 250,
    },
    {
      id: 'fulfilled-at-end',
      status: 'fulfilled',
      createdAt: '2026-01-08T00:00:00.000Z',
      fulfilledAt: endDate,
      totalMinor: 500,
    },
  ];
  await Promise.all(orderFixtures.map((order) => {
    const { id, createdAt, fulfilledAt, ...data } = order;
    return orders.doc(id).set({
      ...data,
      createdAt: Timestamp.fromDate(new Date(createdAt)),
      ...(fulfilledAt === undefined
        ? {}
        : { fulfilledAt: Timestamp.fromDate(new Date(fulfilledAt)) }),
    });
  }));

  const overview = await store.getOverview(businessId, { startDate, endDate });
  assert.deepEqual(overview, {
    products: { total: 2 },
    inventory: {
      totalStockQuantity: 30,
      totalReservedQuantity: 6,
      availableQuantity: 24,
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
    filters: { startDate, endDate },
  });

  assert.deepEqual(await store.getOverview(`${businessId}-empty`, {}), {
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
