import type { User } from 'firebase/auth';

export const ORDER_STATUSES = [
  'pending_confirmation',
  'reserved',
  'cancelled',
  'fulfilled',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface OrderCustomer {
  name?: string;
  contact?: string;
}

export interface OrderItem {
  productId: string;
  productName: string;
  sku?: string;
  unit: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface Order {
  orderId: string;
  status: OrderStatus;
  items: OrderItem[];
  currency: 'NPR';
  totalMinor: number;
  customerId?: string;
  customer?: OrderCustomer;
  createdAt: string;
  updatedAt: string;
  confirmedAt?: string;
  cancelledAt?: string;
  cancellationReason?: string;
  fulfilledAt?: string;
}

export interface CreateOrderQuoteInput {
  items: Array<{
    productId: string;
    quantity: number;
  }>;
  customerId?: string;
  customer?: OrderCustomer;
}

export interface OrderApiValidationIssue {
  field: string;
  message: string;
}

export class OrderApiError extends Error {
  readonly status: number;
  readonly errors: OrderApiValidationIssue[];

  constructor(
    message: string,
    status: number,
    errors: OrderApiValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'OrderApiError';
    this.status = status;
    this.errors = errors;
  }
}

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' &&
    (ORDER_STATUSES as readonly string[]).includes(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function parseValidationIssues(value: unknown): OrderApiValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((issue) => {
    if (
      !isRecord(issue) ||
      typeof issue.field !== 'string' ||
      typeof issue.message !== 'string'
    ) {
      return [];
    }
    return [{ field: issue.field, message: issue.message }];
  });
}

async function request(
  user: User,
  businessId: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}/orders${path}`,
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
    throw new OrderApiError(
      'The server returned an invalid response.',
      response.status,
    );
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The order request failed.';
    throw new OrderApiError(
      message,
      response.status,
      isRecord(payload) ? parseValidationIssues(payload.errors) : [],
    );
  }

  return payload;
}

function parseCustomer(value: unknown): OrderCustomer | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    !(value.name === undefined || typeof value.name === 'string') ||
    !(value.contact === undefined || typeof value.contact === 'string') ||
    (value.name === undefined && value.contact === undefined)
  ) {
    throw new Error('The server returned invalid order customer data.');
  }
  return {
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(typeof value.contact === 'string' ? { contact: value.contact } : {}),
  };
}

function parseOrderItem(value: unknown): OrderItem {
  if (
    !isRecord(value) ||
    typeof value.productId !== 'string' ||
    typeof value.productName !== 'string' ||
    !(value.sku === undefined || typeof value.sku === 'string') ||
    typeof value.unit !== 'string' ||
    typeof value.quantity !== 'number' ||
    !Number.isSafeInteger(value.quantity) ||
    value.quantity <= 0 ||
    typeof value.unitPriceMinor !== 'number' ||
    !Number.isSafeInteger(value.unitPriceMinor) ||
    value.unitPriceMinor < 0 ||
    typeof value.lineTotalMinor !== 'number' ||
    !Number.isSafeInteger(value.lineTotalMinor) ||
    value.lineTotalMinor < 0 ||
    !Number.isSafeInteger(value.unitPriceMinor * value.quantity) ||
    value.lineTotalMinor !== value.unitPriceMinor * value.quantity
  ) {
    throw new Error('The server returned invalid order item data.');
  }

  return {
    productId: value.productId,
    productName: value.productName,
    ...(typeof value.sku === 'string' ? { sku: value.sku } : {}),
    unit: value.unit,
    quantity: value.quantity,
    unitPriceMinor: value.unitPriceMinor,
    lineTotalMinor: value.lineTotalMinor,
  };
}

function parseOrder(value: unknown): Order {
  if (
    !isRecord(value) ||
    typeof value.orderId !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(value.orderId) ||
    !isOrderStatus(value.status) ||
    !Array.isArray(value.items) ||
    value.items.length === 0 ||
    value.currency !== 'NPR' ||
    typeof value.totalMinor !== 'number' ||
    !Number.isSafeInteger(value.totalMinor) ||
    value.totalMinor < 0 ||
    !isIsoDate(value.createdAt) ||
    !isIsoDate(value.updatedAt) ||
    !(value.confirmedAt === undefined || isIsoDate(value.confirmedAt)) ||
    !(value.cancelledAt === undefined || isIsoDate(value.cancelledAt)) ||
    !(value.fulfilledAt === undefined || isIsoDate(value.fulfilledAt)) ||
    !(value.cancellationReason === undefined || typeof value.cancellationReason === 'string') ||
    !(value.customerId === undefined || typeof value.customerId === 'string')
  ) {
    throw new Error('The server returned invalid order data.');
  }

  const items = value.items.map(parseOrderItem);
  const calculatedTotal = items.reduce(
    (total, item) => total + item.lineTotalMinor,
    0,
  );
  if (!Number.isSafeInteger(calculatedTotal) || calculatedTotal !== value.totalMinor) {
    throw new Error('The server returned inconsistent order totals.');
  }

  const customer = parseCustomer(value.customer);
  return {
    orderId: value.orderId,
    status: value.status,
    items,
    currency: 'NPR',
    totalMinor: value.totalMinor,
    ...(typeof value.customerId === 'string' ? { customerId: value.customerId } : {}),
    ...(customer ? { customer } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(typeof value.confirmedAt === 'string' ? { confirmedAt: value.confirmedAt } : {}),
    ...(typeof value.cancelledAt === 'string' ? { cancelledAt: value.cancelledAt } : {}),
    ...(typeof value.cancellationReason === 'string'
      ? { cancellationReason: value.cancellationReason }
      : {}),
    ...(typeof value.fulfilledAt === 'string' ? { fulfilledAt: value.fulfilledAt } : {}),
  };
}

function parseOrderEnvelope(payload: unknown): Order {
  if (!isRecord(payload) || payload.success !== true) {
    throw new Error('The server returned invalid order data.');
  }
  return parseOrder(payload.order);
}

export async function listOrders(
  user: User,
  businessId: string,
): Promise<Order[]> {
  const payload = await request(user, businessId, '');
  if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.orders)) {
    throw new Error('The server returned invalid order data.');
  }
  return payload.orders.map(parseOrder);
}

export async function getOrder(
  user: User,
  businessId: string,
  orderId: string,
): Promise<Order> {
  const payload = await request(user, businessId, `/${encodeURIComponent(orderId)}`);
  return parseOrderEnvelope(payload);
}

export async function createQuote(
  user: User,
  businessId: string,
  input: CreateOrderQuoteInput,
  idempotencyKey: string,
): Promise<Order> {
  const payload = await request(user, businessId, '/quotes', {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(input),
  });
  return parseOrderEnvelope(payload);
}

export async function confirmOrder(
  user: User,
  businessId: string,
  orderId: string,
  idempotencyKey: string,
): Promise<Order> {
  const payload = await request(
    user,
    businessId,
    `/${encodeURIComponent(orderId)}/confirm`,
    {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ confirmed: true }),
    },
  );
  return parseOrderEnvelope(payload);
}

export async function cancelOrder(
  user: User,
  businessId: string,
  orderId: string,
  reason?: string,
): Promise<Order> {
  const payload = await request(
    user,
    businessId,
    `/${encodeURIComponent(orderId)}/cancel`,
    {
      method: 'POST',
      body: JSON.stringify(reason === undefined ? {} : { reason }),
    },
  );
  return parseOrderEnvelope(payload);
}

export async function fulfillOrder(
  user: User,
  businessId: string,
  orderId: string,
): Promise<Order> {
  const payload = await request(
    user,
    businessId,
    `/${encodeURIComponent(orderId)}/fulfill`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  return parseOrderEnvelope(payload);
}
