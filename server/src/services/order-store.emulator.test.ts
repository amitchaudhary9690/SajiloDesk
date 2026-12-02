import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import {
  FirestoreOrderStore,
  OrderConflictError,
} from './order-store';

const DEMO_PROJECT_ID = 'demo-sajilodesk';
const PRODUCT_ID = 'test-product';

function assertEmulatorEnvironment(): void {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!emulatorHost) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is required; run this test through Firebase CLI emulators:exec.',
    );
  }
  if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(emulatorHost)) {
    throw new Error('Order emulator tests only allow a local Firestore Emulator host.');
  }

  for (const projectId of [
    process.env.GCLOUD_PROJECT,
    process.env.GOOGLE_CLOUD_PROJECT,
  ]) {
    if (projectId !== undefined && projectId !== DEMO_PROJECT_ID) {
      throw new Error(`Order emulator tests require project ${DEMO_PROJECT_ID}.`);
    }
  }

  const firebaseConfig = process.env.FIREBASE_CONFIG;
  if (firebaseConfig) {
    let parsedConfig: unknown;
    try {
      parsedConfig = JSON.parse(firebaseConfig) as unknown;
    } catch {
      throw new Error('FIREBASE_CONFIG must be valid JSON for emulator tests.');
    }
    if (typeof parsedConfig === 'object' && parsedConfig !== null) {
      const projectId = Reflect.get(parsedConfig, 'projectId')
        ?? Reflect.get(parsedConfig, 'project_id');
      if (projectId !== undefined && projectId !== DEMO_PROJECT_ID) {
        throw new Error(`Order emulator tests require project ${DEMO_PROJECT_ID}.`);
      }
    }
  }
}

assertEmulatorEnvironment();

interface EmulatorFixture {
  businessId: string;
  store: FirestoreOrderStore;
  db: ReturnType<typeof getFirestore>;
}

async function createFixture(
  testContext: TestContext,
  stockQuantity: number,
): Promise<EmulatorFixture> {
  const app = initializeApp(
    { projectId: DEMO_PROJECT_ID },
    `order-emulator-${randomUUID()}`,
  );
  const db = getFirestore(app, 'default');
  if (db.databaseId !== 'default') {
    await deleteApp(app);
    throw new Error('Order emulator tests require the default Firestore database.');
  }

  const businessId = `order-emulator-${randomUUID()}`;
  const businessRef = db.collection('businesses').doc(businessId);
  const products = businessRef.collection('products');
  const orders = businessRef.collection('orders');

  testContext.after(async () => {
    try {
      const orderSnapshots = await orders.get();
      const batch = db.batch();
      for (const order of orderSnapshots.docs) {
        batch.delete(order.ref);
      }
      batch.delete(products.doc(PRODUCT_ID));
      batch.delete(businessRef);
      await batch.commit();
    } finally {
      await deleteApp(app);
    }
  });

  const now = Timestamp.now();
  await products.doc(PRODUCT_ID).set({
    name: 'Test Product',
    price: 12.5,
    stockQuantity,
    reservedQuantity: 0,
    unit: 'piece',
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });

  return {
    businessId,
    store: new FirestoreOrderStore(db, DEMO_PROJECT_ID),
    db,
  };
}

async function createQuote(
  fixture: EmulatorFixture,
  key: string,
  quantity: number,
) {
  return fixture.store.createQuote(fixture.businessId, 'emulator-test-uid', key, {
    items: [{ productId: PRODUCT_ID, quantity }],
  });
}

test('Firestore Emulator allows only one concurrent confirmation for the final unit', async (t) => {
  const fixture = await createFixture(t, 1);
  const [firstQuote, secondQuote] = await Promise.all([
    createQuote(fixture, 'quote-final-unit-one', 1),
    createQuote(fixture, 'quote-final-unit-two', 1),
  ]);

  const results = await Promise.allSettled([
    fixture.store.confirmOrder(
      fixture.businessId,
      firstQuote.order.orderId,
      'emulator-test-uid',
      'confirm-final-unit-one',
    ),
    fixture.store.confirmOrder(
      fixture.businessId,
      secondQuote.order.orderId,
      'emulator-test-uid',
      'confirm-final-unit-two',
    ),
  ]);

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.ok(rejected);
  assert.ok(rejected.reason instanceof OrderConflictError);

  const product = await fixture.db
    .collection('businesses')
    .doc(fixture.businessId)
    .collection('products')
    .doc(PRODUCT_ID)
    .get();
  assert.equal(product.get('stockQuantity'), 1);
  assert.equal(product.get('reservedQuantity'), 1);
});

test('Firestore Emulator repeated confirmation reserves inventory only once', async (t) => {
  const fixture = await createFixture(t, 5);
  const quote = await createQuote(fixture, 'quote-confirm-retry', 2);

  const first = await fixture.store.confirmOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
    'confirm-retry-key',
  );
  const retry = await fixture.store.confirmOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
    'confirm-retry-key',
  );

  assert.equal(first.status, 'reserved');
  assert.equal(retry.status, 'reserved');
  const product = await fixture.db
    .collection('businesses')
    .doc(fixture.businessId)
    .collection('products')
    .doc(PRODUCT_ID)
    .get();
  assert.equal(product.get('stockQuantity'), 5);
  assert.equal(product.get('reservedQuantity'), 2);
});

test('Firestore Emulator cancellation releases reserved inventory exactly once', async (t) => {
  const fixture = await createFixture(t, 5);
  const quote = await createQuote(fixture, 'quote-cancel-once', 2);
  await fixture.store.confirmOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
    'confirm-cancel-once',
  );

  const first = await fixture.store.cancelOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
  );
  const retry = await fixture.store.cancelOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
  );

  assert.equal(first.status, 'cancelled');
  assert.equal(retry.status, 'cancelled');
  assert.equal(retry.cancelledAt, first.cancelledAt);
  const product = await fixture.db
    .collection('businesses')
    .doc(fixture.businessId)
    .collection('products')
    .doc(PRODUCT_ID)
    .get();
  assert.equal(product.get('stockQuantity'), 5);
  assert.equal(product.get('reservedQuantity'), 0);
});

test('Firestore Emulator fulfillment decrements stock exactly once', async (t) => {
  const fixture = await createFixture(t, 5);
  const quote = await createQuote(fixture, 'quote-fulfill-once', 2);
  await fixture.store.confirmOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
    'confirm-fulfill-once',
  );

  const first = await fixture.store.fulfillOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
  );
  const retry = await fixture.store.fulfillOrder(
    fixture.businessId,
    quote.order.orderId,
    'emulator-test-uid',
  );

  assert.equal(first.status, 'fulfilled');
  assert.equal(retry.status, 'fulfilled');
  assert.equal(retry.fulfilledAt, first.fulfilledAt);
  const product = await fixture.db
    .collection('businesses')
    .doc(fixture.businessId)
    .collection('products')
    .doc(PRODUCT_ID)
    .get();
  assert.equal(product.get('stockQuantity'), 3);
  assert.equal(product.get('reservedQuantity'), 0);
});
