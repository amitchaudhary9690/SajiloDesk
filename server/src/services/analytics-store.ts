import { FieldValue, Timestamp, type Firestore, type Query } from "firebase-admin/firestore";
import { AggregateField } from "firebase-admin/firestore";
import type { ProductStore } from "./product-store";
import type { OrderStore } from "./order-store";
import { logSafeFirestoreError } from "../utils/safe-error-diagnostic";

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
    // Products and inventory: current snapshot (not date-filtered)
    const productsSnapshot = await this.runFirestoreOperation(
      "analytics.products.list",
      () => this.productsCollection(businessId).get(),
    );

    let totalStockQuantity = 0;
    let totalReservedQuantity = 0;
    for (const doc of productsSnapshot.docs) {
      const data = doc.data();
      totalStockQuantity += data.stockQuantity ?? 0;
      totalReservedQuantity += data.reservedQuantity ?? 0;
    }
    const totalProducts = productsSnapshot.docs.length;
    const availableQuantity = totalStockQuantity - totalReservedQuantity;

    // Orders: use aggregation queries
    const ordersCol = this.ordersCollection(businessId);

    // Build base query for orders filtered by createdAt
    let ordersQuery = ordersCol as Query;

    if (filters.startDate || filters.endDate) {
      if (filters.startDate) {
        ordersQuery = ordersQuery.where("createdAt", ">=", Timestamp.fromDate(new Date(filters.startDate)));
      }
      if (filters.endDate) {
        ordersQuery = ordersQuery.where("createdAt", "<", Timestamp.fromDate(new Date(filters.endDate)));
      }
    }

    // Total orders count
    const totalOrdersAgg = await this.runFirestoreOperation(
      "analytics.orders.count",
      () => ordersQuery.aggregate({ total: AggregateField.count() }).get(),
    );
    const totalOrders = totalOrdersAgg.data().total ?? 0;

    // Status counts - run separate aggregations for each status to avoid missing documents
    const statuses = ["pending_confirmation", "reserved", "cancelled", "fulfilled"] as const;
    const statusCounts: Record<string, number> = {};

    for (const status of statuses) {
      let statusQuery = ordersQuery.where("status", "==", status);
      const statusAgg = await this.runFirestoreOperation(
        `analytics.orders.count.${status}`,
        () => statusQuery.aggregate({ count: AggregateField.count() }).get(),
      );
      statusCounts[status] = statusAgg.data().count ?? 0;
    }

    // Revenue: fulfilled orders filtered by fulfilledAt (not createdAt)
    let revenueQuery = ordersCol.where("status", "==", "fulfilled") as Query;
    if (filters.startDate || filters.endDate) {
      if (filters.startDate) {
        revenueQuery = revenueQuery.where("fulfilledAt", ">=", Timestamp.fromDate(new Date(filters.startDate)));
      }
      if (filters.endDate) {
        revenueQuery = revenueQuery.where("fulfilledAt", "<", Timestamp.fromDate(new Date(filters.endDate)));
      }
    }

    const revenueAgg = await this.runFirestoreOperation(
      "analytics.revenue.sum",
      () => revenueQuery.aggregate({ total: AggregateField.sum("totalMinor") }).get(),
    );
    const totalRevenueMinor = revenueAgg.data().total ?? 0;

    return {
      products: { total: totalProducts },
      inventory: {
        totalStockQuantity,
        totalReservedQuantity,
        availableQuantity,
      },
      orders: {
        total: totalOrders,
        byStatus: {
          pending_confirmation: statusCounts.pending_confirmation ?? 0,
          reserved: statusCounts.reserved ?? 0,
          cancelled: statusCounts.cancelled ?? 0,
          fulfilled: statusCounts.fulfilled ?? 0,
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
