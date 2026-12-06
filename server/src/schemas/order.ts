import { z } from 'zod';
import { productIdSchema } from './product';

export const orderIdSchema = z.string().regex(/^[a-f0-9]{64}$/i);
export const idempotencyKeySchema = z.string().trim().min(8).max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

export const orderStatusSchema = z.enum([
  'pending_confirmation',
  'reserved',
  'cancelled',
  'fulfilled',
]);

export const orderCustomerSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  contact: z.string().trim().min(1).max(120).optional(),
}).strict().refine((customer) => customer.name !== undefined || customer.contact !== undefined, {
  message: 'Customer name or contact is required when customer details are provided.',
});

const orderCustomerSnapshotSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  contact: z.string().trim().min(1).max(254).optional(),
}).strict().refine((customer) => customer.name !== undefined || customer.contact !== undefined, {
  message: 'Customer name or contact is required when customer details are provided.',
});

export const customerIdSchema = z.string().trim().min(1).max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const createOrderQuoteSchema = z.object({
  items: z.array(z.object({
    productId: productIdSchema,
    quantity: z.number().int().positive().safe(),
  }).strict()).min(1).max(50).refine(
    (items) => new Set(items.map((item) => item.productId)).size === items.length,
    { message: 'Each product may only appear once.' },
  ),
  customer: orderCustomerSchema.optional(),
  customerId: customerIdSchema.optional(),
}).strict().refine((data) => !(data.customer !== undefined && data.customerId !== undefined), {
  message: 'Cannot supply both customer details and a customer ID. Provide one or the other.',
  path: ['customer'],
});

export const confirmOrderSchema = z.object({
  confirmed: z.literal(true),
}).strict();

export const cancelOrderSchema = z.object({
  reason: z.string().trim().max(500).optional(),
}).strict();

export const fulfillOrderSchema = z.object({}).strict();

const minorAmountSchema = z.number().int().nonnegative().safe();

export const orderRecordSchema = z.object({
  orderId: orderIdSchema,
  status: orderStatusSchema,
  items: z.array(z.object({
    productId: productIdSchema,
    productName: z.string().min(1).max(160),
    sku: z.string().max(80).optional(),
    unit: z.string().min(1).max(40),
    quantity: z.number().int().positive().safe(),
    unitPriceMinor: minorAmountSchema,
    lineTotalMinor: minorAmountSchema,
  }).strict()).min(1).max(50),
  currency: z.literal('NPR'),
  totalMinor: minorAmountSchema,
  customer: orderCustomerSnapshotSchema.optional(),
  customerId: customerIdSchema.optional(),
  createdByUid: z.string().min(1).max(128),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  confirmedAt: z.string().datetime().optional(),
  confirmedByUid: z.string().min(1).max(128).optional(),
  cancelledAt: z.string().datetime().optional(),
  cancelledByUid: z.string().min(1).max(128).optional(),
  cancellationReason: z.string().max(500).optional(),
  fulfilledAt: z.string().datetime().optional(),
  fulfilledByUid: z.string().min(1).max(128).optional(),
  idempotencyKey: idempotencyKeySchema,
  requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
  confirmationIdempotencyKey: idempotencyKeySchema.optional(),
}).strict().refine((order) => {
  const lineTotalsAreValid = order.items.every((item) =>
    Number.isSafeInteger(item.unitPriceMinor * item.quantity) &&
    item.unitPriceMinor * item.quantity === item.lineTotalMinor,
  );
  const calculatedTotal = order.items.reduce(
    (total, item) => total + item.lineTotalMinor,
    0,
  );
  return lineTotalsAreValid &&
    Number.isSafeInteger(calculatedTotal) &&
    calculatedTotal === order.totalMinor;
}, {
  message: 'Order totals do not match the line items.',
  path: ['totalMinor'],
});
