export type OrderStatus =
  | 'pending_confirmation'
  | 'reserved'
  | 'cancelled'
  | 'fulfilled';

export interface OrderItemInput {
  productId: string;
  quantity: number;
}

export interface OrderCustomer {
  name?: string;
  contact?: string;
}

export interface CreateOrderQuoteInput {
  items: OrderItemInput[];
  customer?: OrderCustomer;
  customerId?: string;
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

export interface OrderRecord {
  orderId: string;
  status: OrderStatus;
  items: OrderItem[];
  currency: 'NPR';
  totalMinor: number;
  customer?: OrderCustomer;
  customerId?: string;
  createdByUid: string;
  createdAt: string;
  updatedAt: string;
  confirmedAt?: string;
  confirmedByUid?: string;
  cancelledAt?: string;
  cancelledByUid?: string;
  cancellationReason?: string;
  fulfilledAt?: string;
  fulfilledByUid?: string;
  idempotencyKey: string;
  requestFingerprint: string;
  confirmationIdempotencyKey?: string;
}
