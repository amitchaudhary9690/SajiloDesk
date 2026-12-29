import { Timestamp, type Firestore, FieldPath } from 'firebase-admin/firestore';
import { z } from 'zod';
import { orderRecordSchema } from '../schemas/order';
import { productRecordSchema } from '../schemas/product';
import type { ProductStore } from './product-store';
import type { ProductRecord } from '../types/product';
import type { OrderRecord } from '../types/order';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export class AdvisorFactsService {
  constructor(
    private readonly db: Firestore,
    private readonly productStore: ProductStore,
    private readonly projectId = 'unknown',
  ) {}

  private async runFirestoreOperation<T>(operation: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      logSafeFirestoreError({ projectId: this.projectId, databaseId: this.db.databaseId, operation }, error);
      throw error;
    }
  }

  calculateReportingWindow(now: Date): { start: Date; end: Date } {
    const ktmString = now.toLocaleString('en-US', { timeZone: 'Asia/Kathmandu' });
    const ktmDate = new Date(ktmString);
    ktmDate.setHours(0, 0, 0, 0);

    const end = new Date(ktmDate);
    const start = new Date(ktmDate);
    start.setDate(start.getDate() - 90);

    return {
        start: new Date(start.getTime() - (5 * 60 + 45) * 60 * 1000),
        end: new Date(end.getTime() - (5 * 60 + 45) * 60 * 1000),
    };
  }

  private timestampToIso(value: unknown): string {
    if (value instanceof Timestamp) {
      return value.toDate().toISOString();
    }
    if (typeof value === 'string') {
      return value;
    }
    throw new Error('Stored order timestamp is invalid.');
  }

  private fromSnapshot(snapshot: FirebaseFirestore.DocumentSnapshot): OrderRecord {
    const data = snapshot.data();
    if (snapshot.exists === false || !data) {
      throw new Error('Order not found.');
    }

    const optionalTimestampFields = ['confirmedAt', 'cancelledAt', 'fulfilledAt'] as const;
    const convertedOptionalTimestamps = Object.fromEntries(
      optionalTimestampFields.flatMap((field) => {
        const value = data[field];
        return value === undefined ? [] : [[field, this.timestampToIso(value)]];
      }),
    );

    let parsed: any;
    try {
      parsed = orderRecordSchema.parse({
        ...data,
        ...convertedOptionalTimestamps,
        orderId: data.orderId ?? snapshot.id,
        createdAt: this.timestampToIso(data.createdAt),
        updatedAt: this.timestampToIso(data.updatedAt),
      });
    } catch (e) {  throw new Error("In-window order schema validation failed"); }
    return parsed;
  }

  async getInventoryFacts(businessId: string) {
    const products = await this.productStore.listProducts(businessId);
    const inventoryFacts = products
      .filter((p) => p.isActive)
      .map((p) => {
        if (!Number.isSafeInteger(p.stockQuantity) || p.stockQuantity < 0) {
          throw new Error('Invalid stockQuantity');
        }
        if (!Number.isSafeInteger(p.reservedQuantity) || p.reservedQuantity < 0) {
          throw new Error('Invalid reservedQuantity');
        }
        if (p.reservedQuantity > p.stockQuantity) {
          throw new Error('Reserved quantity exceeds stock');
        }
        const availableQuantity = p.stockQuantity - p.reservedQuantity;
        return {
          productId: p.productId,
          name: p.name,
          availableQuantity,
          isOutOfStock: availableQuantity === 0,
        };
      })
      .sort((a, b) => a.productId.localeCompare(b.productId));

    return {
      activeProductCount: products.filter((p) => p.isActive).length,
      outOfStockProductCount: inventoryFacts.filter((f) => f.isOutOfStock).length,
      inventoryFacts,
    };
  }

  async getZeroSalesProducts(businessId: string, now: Date) {
    const window = this.calculateReportingWindow(now);
    const allProducts = await this.productStore.listProducts(businessId);
    
    const productIds = new Set<string>();
    for (const p of allProducts) {
      if (p.isActive) {
        if (productIds.has(p.productId)) throw new Error('Duplicate active product ID');
        productIds.add(p.productId);
      }
    }

    const fulfilledOrders: OrderRecord[] = [];
    const ordersCol = this.db.collection('businesses').doc(businessId).collection('orders');
    
    let query = ordersCol
        .where('status', '==', 'fulfilled')
        .where('fulfilledAt', '>=', Timestamp.fromDate(window.start))
        .where('fulfilledAt', '<', Timestamp.fromDate(window.end));

    let lastDoc: FirebaseFirestore.DocumentSnapshot | undefined;
    let hasMore = true;
    while (hasMore) {
        let pageQuery = query.orderBy('fulfilledAt', 'asc').orderBy(FieldPath.documentId(), 'asc').limit(100);
        if (lastDoc) pageQuery = pageQuery.startAfter(lastDoc);
        
        const snapshot = await this.runFirestoreOperation('orders.list-fulfilled', () => pageQuery.get());
        if (snapshot.empty) {
            hasMore = false;
        } else {
            for (const doc of snapshot.docs) {
                fulfilledOrders.push(this.fromSnapshot(doc));
            }
            lastDoc = snapshot.docs[snapshot.docs.length - 1];
            if (snapshot.docs.length < 100) hasMore = false;
        }
    }

    let missingOrInvalidCreatedAtProducts = 0;
    const zeroSalesProducts: ProductRecord[] = [];

    for (const product of allProducts) {
      if (!product.isActive) continue;
      
      const createdAt = new Date(product.createdAt);
      if (isNaN(createdAt.getTime())) {
          missingOrInvalidCreatedAtProducts++;
          continue;
      }
      if (createdAt > window.start) continue;

      // Check aggregation overflow
      let totalQty = 0;
      for (const order of fulfilledOrders) {
        for (const item of order.items) {
          if (item.productId === product.productId) {
            const nextQty = totalQty + item.quantity;
            if (!Number.isSafeInteger(nextQty)) {
              throw new Error('Fulfilled quantity aggregation overflow');
            }
            totalQty = nextQty;
          }
        }
      }

      if (totalQty === 0) {
        zeroSalesProducts.push(product);
      }
    }

    return {
      zeroSalesProducts: zeroSalesProducts.sort((a, b) => a.productId.localeCompare(b.productId)),
      missingOrInvalidCreatedAtProducts,
    };
  }
}




