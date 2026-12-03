import { AggregateField, Timestamp, type Firestore, type Query } from "firebase-admin/firestore";
import type { ProductStore } from "./product-store";
import type { OrderStore } from "./order-store";
import { logSafeFirestoreError } from "../utils/safe-error-diagnostic";

function requireNonNegativeSafeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid analytics aggregate.");
  }
  return value;
}

export interface AnalyticsOverviewFilters {
  startDate?: string;
  endDate?: string;
}

export interface AnalyticsOverviewResult {
  products: {
    total: number;
  };
  inventory: {
    totalStockQuantity: number;
    totalReservedQuantity: number;
    availableQuantity: number;
  };
  orders: {
    total: number;
    byStatus: {
      pending_confirmation: number;
      reserved: number;
      cancelled: number;
      fulfilled: number;
    };
  };
  revenue: {
    totalMinor: number;
    currency: "NPR";
  };
  filters: {
    startDate: string | null;
    endDate: string | null;
  };
}

export interface AnalyticsStore {
  getOverview(
    businessId: string,
    filters: AnalyticsOverviewFilters,
  ): Promise<AnalyticsOverviewResult>;
}

export class FirestoreAnalyticsStore implements AnalyticsStore {
  constructor(
    private readonly db: Firestore,
    private readonly productStore: ProductStore,
    private readonly orderStore: OrderStore,
    private readonly projectId = "unknown",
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

  private productsCollection(businessId: string) {
    return this.db.collection("businesses").doc(businessId).collection("products");
  }

  private ordersCollection(businessId: string) {
    return this.db.collection("businesses").doc(businessId).collection("orders");
  }

  async getOverview(
    businessId: string,
    filters: AnalyticsOverviewFilters,
  ): Promise<AnalyticsOverviewResult> {
    // Product and inventory totals are current snapshots, not date-filtered.
    const productsQuery = this.productsCollection(businessId);
    const ordersCol = this.ordersCollection(businessId);
    let ordersQuery = ordersCol as Query;

    if (filters.startDate || filters.endDate) {
      if (filters.startDate) {
        ordersQuery = ordersQuery.where("createdAt", ">=", Timestamp.fromDate(new Date(filters.startDate)));
      }
      if (filters.endDate) {
        ordersQuery = ordersQuery.where("createdAt", "<", Timestamp.fromDate(new Date(filters.endDate)));
      }
    }

    const statuses = ["pending_confirmation", "reserved", "cancelled", "fulfilled"] as const;
    const revenueQueryBase = ordersCol.where("status", "==", "fulfilled");
    let revenueQuery: Query = revenueQueryBase;
    if (filters.startDate || filters.endDate) {
      if (filters.startDate) {
        revenueQuery = revenueQuery.where("fulfilledAt", ">=", Timestamp.fromDate(new Date(filters.startDate)));
      }
      if (filters.endDate) {
        revenueQuery = revenueQuery.where("fulfilledAt", "<", Timestamp.fromDate(new Date(filters.endDate)));
      }
    }

    const getStatusCount = (status: (typeof statuses)[number]) =>
      this.runFirestoreOperation(
        `analytics.orders.count.${status}`,
        async () => {
          const result = await ordersQuery
            .where("status", "==", status)
            .aggregate({ count: AggregateField.count() })
            .get();
          return requireNonNegativeSafeInteger(result.data().count);
        },
      );

    const [
      productTotals,
      totalOrders,
      pendingConfirmationCount,
      reservedCount,
      cancelledCount,
      fulfilledCount,
      totalRevenueMinor,
    ] = await Promise.all([
      this.runFirestoreOperation(
        "analytics.products.aggregate",
        async () => {
          const result = await productsQuery.aggregate({
            productCount: AggregateField.count(),
            totalStockQuantity: AggregateField.sum("stockQuantity"),
            totalReservedQuantity: AggregateField.sum("reservedQuantity"),
          }).get();
          const data = result.data();
          const totalStockQuantity = requireNonNegativeSafeInteger(data.totalStockQuantity);
          const totalReservedQuantity = requireNonNegativeSafeInteger(data.totalReservedQuantity);
          const availableQuantity = requireNonNegativeSafeInteger(
            totalStockQuantity - totalReservedQuantity,
          );
          return {
            totalProducts: requireNonNegativeSafeInteger(data.productCount),
            totalStockQuantity,
            totalReservedQuantity,
            availableQuantity,
          };
        },
      ),
      this.runFirestoreOperation(
        "analytics.orders.count",
        async () => {
          const result = await ordersQuery
            .aggregate({ total: AggregateField.count() })
            .get();
          return requireNonNegativeSafeInteger(result.data().total);
        },
      ),
      getStatusCount("pending_confirmation"),
      getStatusCount("reserved"),
      getStatusCount("cancelled"),
      getStatusCount("fulfilled"),
      this.runFirestoreOperation(
        "analytics.revenue.sum",
        async () => {
          const result = await revenueQuery
            .aggregate({ total: AggregateField.sum("totalMinor") })
            .get();
          return requireNonNegativeSafeInteger(result.data().total);
        },
      ),
    ]);

    return {
      products: { total: productTotals.totalProducts },
      inventory: {
        totalStockQuantity: productTotals.totalStockQuantity,
        totalReservedQuantity: productTotals.totalReservedQuantity,
        availableQuantity: productTotals.availableQuantity,
      },
      orders: {
        total: totalOrders,
        byStatus: {
          pending_confirmation: pendingConfirmationCount,
          reserved: reservedCount,
          cancelled: cancelledCount,
          fulfilled: fulfilledCount,
        },
      },
      revenue: {
        totalMinor: totalRevenueMinor,
        currency: "NPR",
      },
      filters: {
        startDate: filters.startDate ?? null,
        endDate: filters.endDate ?? null,
      },
    };
  }
}
