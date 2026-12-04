import { z } from 'zod';

export const DEFAULT_CUSTOMER_PAGE_SIZE = 20;
export const MAX_CUSTOMER_PAGE_SIZE = 50;

export const customerIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const customerListQuerySchema = z.object({
  limit: z.string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_CUSTOMER_PAGE_SIZE))
    .default(DEFAULT_CUSTOMER_PAGE_SIZE),
  cursor: customerIdSchema.optional(),
}).strict();

export const createCustomerSchema = z.object({
  name: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().email().max(254).toLowerCase().optional(),
}).refine(
  (data) => data.name || data.phone || data.email,
  {
    message: 'At least one of name, phone, or email must be provided',
    path: ['name'],
  }
).strict();

export const updateCustomerSchema = z.object({
  name: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().email().max(254).toLowerCase().optional(),
}).strict();
