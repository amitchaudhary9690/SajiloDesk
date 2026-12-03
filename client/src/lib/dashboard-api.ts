import type { User } from 'firebase/auth';

export interface DashboardFilters {
  startDate?: string;
  endDate?: string;
}

export interface DashboardOverview {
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
    currency: 'NPR';
  };
  filters: {
    startDate: string | null;
    endDate: string | null;
  };
}

export class DashboardApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DashboardApiError';
    this.status = status;
  }
}

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseDashboardOverview(value: unknown): DashboardOverview {
  if (!isRecord(value)) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const products = value.products;
  if (!isRecord(products) || !isNonNegativeSafeInteger(products.total)) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const inventory = value.inventory;
  if (
    !isRecord(inventory) ||
    !isNonNegativeSafeInteger(inventory.totalStockQuantity) ||
    !isNonNegativeSafeInteger(inventory.totalReservedQuantity) ||
    !isNonNegativeSafeInteger(inventory.availableQuantity)
  ) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const orders = value.orders;
  if (!isRecord(orders) || !isNonNegativeSafeInteger(orders.total)) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const byStatus = orders.byStatus;
  if (
    !isRecord(byStatus) ||
    !isNonNegativeSafeInteger(byStatus.pending_confirmation) ||
    !isNonNegativeSafeInteger(byStatus.reserved) ||
    !isNonNegativeSafeInteger(byStatus.cancelled) ||
    !isNonNegativeSafeInteger(byStatus.fulfilled)
  ) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const revenue = value.revenue;
  if (!isRecord(revenue) || !isNonNegativeSafeInteger(revenue.totalMinor) || revenue.currency !== 'NPR') {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  const filters = value.filters;
  if (
    !isRecord(filters) ||
    !(filters.startDate === null || typeof filters.startDate === 'string') ||
    !(filters.endDate === null || typeof filters.endDate === 'string')
  ) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  return {
    products: { total: products.total },
    inventory: {
      totalStockQuantity: inventory.totalStockQuantity,
      totalReservedQuantity: inventory.totalReservedQuantity,
      availableQuantity: inventory.availableQuantity,
    },
    orders: {
      total: orders.total,
      byStatus: {
        pending_confirmation: byStatus.pending_confirmation,
        reserved: byStatus.reserved,
        cancelled: byStatus.cancelled,
        fulfilled: byStatus.fulfilled,
      },
    },
    revenue: {
      totalMinor: revenue.totalMinor,
      currency: 'NPR',
    },
    filters: {
      startDate: filters.startDate ?? null,
      endDate: filters.endDate ?? null,
    },
  };
}

async function request(
  user: User,
  businessId: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}/analytics${path}`,
    {
      ...init,
      headers: {
        ...init?.headers,
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new DashboardApiError('The server returned an invalid response.', response.ok ? 500 : response.status);
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The dashboard request failed.';
    throw new DashboardApiError(message, response.status);
  }

  return payload;
}

export async function getDashboardOverview(
  user: User,
  businessId: string,
  filters?: DashboardFilters,
): Promise<DashboardOverview> {
  const params = new URLSearchParams();
  if (filters?.startDate) params.set('startDate', filters.startDate);
  if (filters?.endDate) params.set('endDate', filters.endDate);
  const query = params.toString();
  const path = `/overview${query ? '?' + query : ''}`;

  const payload = await request(user, businessId, path);

  if (!isRecord(payload) || payload.success !== true) {
    throw new DashboardApiError('The server returned invalid analytics data.', 500);
  }

  return parseDashboardOverview(payload.overview);
}
