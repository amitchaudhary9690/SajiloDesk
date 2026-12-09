import { createHash } from 'node:crypto';
import { AggregateField, FieldPath, FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { productRecordSchema } from '../schemas/product';
import { orderRecordSchema } from '../schemas/order';
import type { ProductRecord } from '../types/product';
import type {
  CreateOrderQuoteInput,
  OrderItem,
  OrderRecord,
} from '../types/order';
import { hasAtMostTwoDecimalPlaces, priceToMinorUnits } from '../utils/money';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export class OrderNotFoundError extends Error {
  constructor() {
    super('Order not found.');
    this.name = 'OrderNotFoundError';
  }
}

export class OrderProductNotFoundError extends Error {
  constructor() {
    super('Product not found.');
    this.name = 'OrderProductNotFoundError';
  }
}

export class OrderConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderConflictError';
  }
}

export interface CreateOrderQuoteResult {
  order: OrderRecord;
  created: boolean;
}

export interface OrderStore {
  createQuote(
    businessId: string,
    uid: string,
    idempotencyKey: string,
    input: CreateOrderQuoteInput,
  ): Promise<CreateOrderQuoteResult>;
  listOrders(businessId: string): Promise<OrderRecord[]>;
  listOrdersByCustomer(
    businessId: string,
    customerId: string,
    filters: { limit?: number; cursor?: string },
  ): Promise<{
    orders: OrderRecord[];
    nextCursor?: string;
    summary: { totalOrders: number; fulfilledOrders: number; fulfilledSpendingMinor: number };
  }>;
  getOrder(businessId: string, orderId: string): Promise<OrderRecord | null>;
  confirmOrder(
    businessId: string,
    orderId: string,
    uid: string,
    idempotencyKey: string,
  ): Promise<OrderRecord>;
  cancelOrder(
    businessId: string,
    orderId: string,
    uid: string,
    reason?: string,
  ): Promise<OrderRecord>;
  fulfillOrder(businessId: string, orderId: string, uid: string): Promise<OrderRecord>;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalFingerprint(input: CreateOrderQuoteInput): string {
  const items = [...input.items].sort((left, right) =>
    left.productId.localeCompare(right.productId),
  );
  return hash(JSON.stringify({
    items,
    customer: input.customerId === undefined ? input.customer ?? null : null,
    ...(input.customerId === undefined ? {} : { customerId: input.customerId }),
  }));
}

export class FirestoreOrderStore implements OrderStore {
  constructor(
    private readonly db: Firestore,
    private readonly projectId = 'unknown',
  ) {}

  private async runFirestoreOperation<T>(
    operation: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      logSafeFirestoreError({
        projectId: this.projectId,
        databaseId: this.db.databaseId,
        operation,
      }, error);
      throw error;
    }
  }

  private orders(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('orders');
  }

  private products(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('products');
  }

  private customers(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('customers');
  }

  private customerSnapshotFromDocument(
    snapshot: FirebaseFirestore.DocumentSnapshot,
    businessId: string,
    customerId: string,
  ): OrderRecord['customer'] {
    const data = snapshot.data();
    if (
      !snapshot.exists ||
      !data ||
      data.businessId !== businessId ||
      data.customerId !== customerId ||
      data.archivedAt !== null
    ) {
      throw new OrderConflictError('This customer is unavailable. Refresh the quote.');
    }

    const name = typeof data.name === 'string' && data.name.trim()
      ? data.name.trim()
      : undefined;
    const phone = typeof data.phone === 'string' && data.phone.trim()
      ? data.phone.trim()
      : undefined;
    const email = typeof data.email === 'string' && data.email.trim()
      ? data.email.trim()
      : undefined;
    const contact = phone ?? email;

    if (!name && !contact) {
      throw new OrderConflictError('This customer has no usable details. Refresh the quote.');
    }

    return {
      ...(name === undefined ? {} : { name }),
      ...(contact === undefined ? {} : { contact }),
    };
  }

  private timestampToIso(value: unknown): string {
    if (!(value instanceof Timestamp)) {
      throw new Error('Stored order timestamp is invalid.');
    }
    return value.toDate().toISOString();
  }

  private productFromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): ProductRecord {
    const data = snapshot.data();
    if (!snapshot.exists || !data) {
      throw new OrderProductNotFoundError();
    }

    return productRecordSchema.parse({
      ...data,
      productId: snapshot.id,
      reservedQuantity: data.reservedQuantity === undefined ? 0 : data.reservedQuantity,
      createdAt: this.timestampToIso(data.createdAt),
      updatedAt: this.timestampToIso(data.updatedAt),
    });
  }

  private orderFromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): OrderRecord {
    const data = snapshot.data();
    if (!snapshot.exists || !data) {
      throw new OrderNotFoundError();
    }

    const optionalTimestampFields = [
      'confirmedAt',
      'cancelledAt',
      'fulfilledAt',
    ] as const;
    const convertedOptionalTimestamps = Object.fromEntries(
      optionalTimestampFields.flatMap((field) => {
        const value = data[field];
        return value === undefined ? [] : [[field, this.timestampToIso(value)]];
      }),
    );

    return orderRecordSchema.parse({
      ...data,
      ...convertedOptionalTimestamps,
      orderId: snapshot.id,
      createdAt: this.timestampToIso(data.createdAt),
      updatedAt: this.timestampToIso(data.updatedAt),
    });
  }

  private async productItems(
    businessId: string,
    input: CreateOrderQuoteInput,
    transaction: FirebaseFirestore.Transaction,
  ): Promise<{ items: OrderItem[]; totalMinor: number }> {
    const refs = input.items.map((item) => this.products(businessId).doc(item.productId));
    const snapshots = await Promise.all(refs.map((ref) => transaction.get(ref)));
    const products = snapshots.map((snapshot) => this.productFromSnapshot(snapshot));
    const items: OrderItem[] = [];
    let totalMinor = 0;

    for (let index = 0; index < input.items.length; index += 1) {
      const requestedItem = input.items[index];
      const product = products[index];
      if (!product.isActive) {
        throw new OrderConflictError('A quoted product is inactive. Refresh the quote.');
      }

      const availableQuantity = product.stockQuantity - product.reservedQuantity;
      if (availableQuantity < requestedItem.quantity) {
        throw new OrderConflictError('There is not enough available stock. Refresh the quote.');
      }

      let unitPriceMinor: number;
      try {
        if (!hasAtMostTwoDecimalPlaces(product.price)) {
          throw new RangeError('Price has sub-minor-unit precision.');
        }
        unitPriceMinor = priceToMinorUnits(product.price);
      } catch {
        throw new OrderConflictError(
          'A product price cannot be represented safely. Update the product price and retry.',
        );
      }

      const lineTotalMinor = unitPriceMinor * requestedItem.quantity;
      if (!Number.isSafeInteger(lineTotalMinor) ||
          !Number.isSafeInteger(totalMinor + lineTotalMinor)) {
        throw new OrderConflictError('The order total exceeds the supported amount.');
      }

      totalMinor += lineTotalMinor;
      items.push({
        productId: product.productId,
        productName: product.name,
        ...(product.sku === undefined ? {} : { sku: product.sku }),
        unit: product.unit,
        quantity: requestedItem.quantity,
        unitPriceMinor,
        lineTotalMinor,
      });
    }

    return { items, totalMinor };
  }

  async createQuote(
    businessId: string,
    uid: string,
    idempotencyKey: string,
    input: CreateOrderQuoteInput,
  ): Promise<CreateOrderQuoteResult> {
    const orderId = hash(idempotencyKey);
    const fingerprint = canonicalFingerprint(input);
    const orderRef = this.orders(businessId).doc(orderId);

    const result = await this.runFirestoreOperation(
      'orders.create-quote',
      () => this.db.runTransaction(async (transaction) => {
        const existing = await transaction.get(orderRef);
        if (existing.exists) {
          const order = this.orderFromSnapshot(existing);
          if (order.requestFingerprint !== fingerprint) {
            throw new OrderConflictError(
              'This idempotency key was already used with different quote details.',
            );
          }
          return { order, created: false };
        }

        const { items, totalMinor } = await this.productItems(
          businessId,
          input,
          transaction,
        );
        const customerSnapshot = input.customerId === undefined
          ? input.customer
          : this.customerSnapshotFromDocument(
              await transaction.get(this.customers(businessId).doc(input.customerId)),
              businessId,
              input.customerId,
            );
        const order: Omit<OrderRecord, 'createdAt' | 'updatedAt' | 'orderId'> = {
          status: 'pending_confirmation',
          items,
          currency: 'NPR',
          totalMinor,
          ...(customerSnapshot === undefined ? {} : { customer: customerSnapshot }),
          ...(input.customerId === undefined ? {} : { customerId: input.customerId }),
          createdByUid: uid,
          idempotencyKey,
          requestFingerprint: fingerprint,
        };
        transaction.create(orderRef, {
          ...order,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return { order: null, created: true };
      }),
    );

    if (result.order) {
      return result;
    }
    const snapshot = await this.runFirestoreOperation(
      'orders.get-after-quote',
      () => orderRef.get(),
    );
    return { order: this.orderFromSnapshot(snapshot), created: result.created };
  }

  async listOrders(businessId: string): Promise<OrderRecord[]> {
    const snapshot = await this.runFirestoreOperation(
      'orders.list',
      () => this.orders(businessId).orderBy('createdAt', 'desc').limit(100).get(),
    );
    return snapshot.docs.map((order) => this.orderFromSnapshot(order));
  }
  async listOrdersByCustomer(
    businessId: string,
    customerId: string,
    filters: { limit?: number; cursor?: string },
  ): Promise<{
    orders: OrderRecord[];
    nextCursor?: string;
    summary: { totalOrders: number; fulfilledOrders: number; fulfilledSpendingMinor: number };
  }> {
    const pageSize = Math.min(Math.max(filters.limit ?? 20, 1), 50);

    const baseQuery = this.orders(businessId).where('customerId', '==', customerId);

    const [totalAggregate, fulfilledAggregate] = await Promise.all([
      this.runFirestoreOperation(
        'orders.list-by-customer.total',
        () => baseQuery.aggregate({ totalOrders: AggregateField.count() }).get(),
      ),
      this.runFirestoreOperation(
        'orders.list-by-customer.fulfilled',
        () => baseQuery
          .where('status', '==', 'fulfilled')
          .aggregate({
            fulfilledOrders: AggregateField.count(),
            fulfilledSpendingMinor: AggregateField.sum('totalMinor'),
          })
          .get(),
      ),
    ]);

    const totalData = totalAggregate.data() as { totalOrders?: number };
    const fulfilledData = fulfilledAggregate.data() as {
      fulfilledOrders?: number;
      fulfilledSpendingMinor?: number;
    };

    let query = baseQuery
      .orderBy('createdAt', 'desc')
      .orderBy(FieldPath.documentId(), 'desc')
      .limit(pageSize);

    if (filters.cursor) {
      const cursorDoc = await this.runFirestoreOperation(
        'orders.list-by-customer.cursor',
        () => this.orders(businessId).doc(filters.cursor as string).get(),
      );
      const cursorData = cursorDoc.data();
      if (
        !cursorDoc.exists ||
        cursorData?.customerId !== customerId ||
        cursorDoc.id !== filters.cursor
      ) {
        throw new Error('Invalid cursor');
      }
      query = query.startAfter(cursorDoc);
    }

    const snapshot = await this.runFirestoreOperation(
      'orders.list-by-customer',
      () => query.get(),
    );
    const orders = snapshot.docs.map((doc) => this.orderFromSnapshot(doc));
    const nextCursor = snapshot.docs.length === pageSize
      ? snapshot.docs[snapshot.docs.length - 1].id
      : undefined;

    return {
      orders,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      summary: {
        totalOrders: totalData.totalOrders ?? 0,
        fulfilledOrders: fulfilledData.fulfilledOrders ?? 0,
        fulfilledSpendingMinor: fulfilledData.fulfilledSpendingMinor ?? 0,
      },
    };
  }
  async getOrder(businessId: string, orderId: string): Promise<OrderRecord | null> {
    const snapshot = await this.runFirestoreOperation(
      'orders.get',
      () => this.orders(businessId).doc(orderId).get(),
    );
    return snapshot.exists ? this.orderFromSnapshot(snapshot) : null;
  }

  async confirmOrder(
    businessId: string,
    orderId: string,
    uid: string,
    idempotencyKey: string,
  ): Promise<OrderRecord> {
    const orderRef = this.orders(businessId).doc(orderId);
    await this.runFirestoreOperation(
      'orders.confirm',
      () => this.db.runTransaction(async (transaction) => {
        const orderSnapshot = await transaction.get(orderRef);
        if (!orderSnapshot.exists) {
          throw new OrderNotFoundError();
        }
        const order = this.orderFromSnapshot(orderSnapshot);
        if (order.status === 'reserved') {
          if (order.confirmationIdempotencyKey !== idempotencyKey) {
            throw new OrderConflictError('This order has already been confirmed.');
          }
          return;
        }
        if (order.status !== 'pending_confirmation') {
          throw new OrderConflictError('Only a pending quote can be confirmed.');
        }

        const productRefs = order.items.map((item) => this.products(businessId).doc(item.productId));
        const productSnapshots = await Promise.all(
          productRefs.map((ref) => transaction.get(ref)),
        );
        const products = productSnapshots.map((snapshot) => this.productFromSnapshot(snapshot));

        for (let index = 0; index < order.items.length; index += 1) {
          const item = order.items[index];
          const product = products[index];
          if (!product.isActive) {
            throw new OrderConflictError('A quoted product is inactive. Refresh the quote.');
          }
          if (
            !hasAtMostTwoDecimalPlaces(product.price) ||
            priceToMinorUnits(product.price) !== item.unitPriceMinor
          ) {
            throw new OrderConflictError('A product price changed. Refresh and reconfirm the quote.');
          }
          if (product.stockQuantity - product.reservedQuantity < item.quantity) {
            throw new OrderConflictError('There is not enough available stock. Refresh the quote.');
          }
        }

        for (let index = 0; index < order.items.length; index += 1) {
          transaction.update(productRefs[index], {
            reservedQuantity: products[index].reservedQuantity + order.items[index].quantity,
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        transaction.update(orderRef, {
          status: 'reserved',
          confirmedAt: FieldValue.serverTimestamp(),
          confirmedByUid: uid,
          confirmationIdempotencyKey: idempotencyKey,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }),
    );

    const snapshot = await this.runFirestoreOperation(
      'orders.get-after-confirm',
      () => orderRef.get(),
    );
    return this.orderFromSnapshot(snapshot);
  }

  async cancelOrder(
    businessId: string,
    orderId: string,
    uid: string,
    reason?: string,
  ): Promise<OrderRecord> {
    const orderRef = this.orders(businessId).doc(orderId);
    await this.runFirestoreOperation(
      'orders.cancel',
      () => this.db.runTransaction(async (transaction) => {
        const orderSnapshot = await transaction.get(orderRef);
        if (!orderSnapshot.exists) {
          throw new OrderNotFoundError();
        }
        const order = this.orderFromSnapshot(orderSnapshot);
        if (order.status === 'cancelled') {
          return;
        }
        if (order.status === 'fulfilled') {
          throw new OrderConflictError('A fulfilled order cannot be cancelled.');
        }
        if (order.status !== 'pending_confirmation' && order.status !== 'reserved') {
          throw new OrderConflictError('This order cannot be cancelled.');
        }

        const productRefs = order.status === 'reserved'
          ? order.items.map((item) => this.products(businessId).doc(item.productId))
          : [];
        const productSnapshots = await Promise.all(
          productRefs.map((ref) => transaction.get(ref)),
        );
        const products = productSnapshots.map((snapshot) => this.productFromSnapshot(snapshot));

        if (order.status === 'reserved') {
          for (let index = 0; index < order.items.length; index += 1) {
            if (products[index].reservedQuantity < order.items[index].quantity) {
              throw new OrderConflictError('Reserved inventory is inconsistent; cancellation was not applied.');
            }
          }
          for (let index = 0; index < order.items.length; index += 1) {
            transaction.update(productRefs[index], {
              reservedQuantity: products[index].reservedQuantity - order.items[index].quantity,
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
        }

        transaction.update(orderRef, {
          status: 'cancelled',
          cancelledAt: FieldValue.serverTimestamp(),
          cancelledByUid: uid,
          ...(reason === undefined ? {} : { cancellationReason: reason }),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }),
    );

    const snapshot = await this.runFirestoreOperation(
      'orders.get-after-cancel',
      () => orderRef.get(),
    );
    return this.orderFromSnapshot(snapshot);
  }

  async fulfillOrder(
    businessId: string,
    orderId: string,
    uid: string,
  ): Promise<OrderRecord> {
    const orderRef = this.orders(businessId).doc(orderId);
    await this.runFirestoreOperation(
      'orders.fulfill',
      () => this.db.runTransaction(async (transaction) => {
        const orderSnapshot = await transaction.get(orderRef);
        if (!orderSnapshot.exists) {
          throw new OrderNotFoundError();
        }
        const order = this.orderFromSnapshot(orderSnapshot);
        if (order.status === 'fulfilled') {
          return;
        }
        if (order.status !== 'reserved') {
          throw new OrderConflictError('Only a reserved order can be fulfilled.');
        }

        const productRefs = order.items.map((item) => this.products(businessId).doc(item.productId));
        const productSnapshots = await Promise.all(
          productRefs.map((ref) => transaction.get(ref)),
        );
        const products = productSnapshots.map((snapshot) => this.productFromSnapshot(snapshot));

        for (let index = 0; index < order.items.length; index += 1) {
          const item = order.items[index];
          const product = products[index];
          if (
            product.stockQuantity < item.quantity ||
            product.reservedQuantity < item.quantity
          ) {
            throw new OrderConflictError(
              'Inventory is inconsistent; fulfillment was not applied.',
            );
          }
        }

        for (let index = 0; index < order.items.length; index += 1) {
          transaction.update(productRefs[index], {
            stockQuantity: products[index].stockQuantity - order.items[index].quantity,
            reservedQuantity: products[index].reservedQuantity - order.items[index].quantity,
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        transaction.update(orderRef, {
          status: 'fulfilled',
          fulfilledAt: FieldValue.serverTimestamp(),
          fulfilledByUid: uid,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }),
    );

    const snapshot = await this.runFirestoreOperation(
      'orders.get-after-fulfill',
      () => orderRef.get(),
    );
    return this.orderFromSnapshot(snapshot);
  }
}
