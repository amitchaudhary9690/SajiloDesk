import { z } from 'zod';
import { hasAtMostTwoDecimalPlaces } from '../utils/money';

const productNameSchema = z.string().trim().min(1).max(160);
const optionalTextSchema = (max: number) => z.string().trim().max(max).optional();
const productPriceSchema = z.number().finite().min(0).refine(hasAtMostTwoDecimalPlaces, {
  message: 'Price must have at most two decimal places.',
});

export const productIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const createProductSchema = z.object({
  name: productNameSchema,
  sku: optionalTextSchema(80),
  description: optionalTextSchema(2000),
  category: optionalTextSchema(100),
  price: productPriceSchema,
  stockQuantity: z.number().int().safe().min(0),
  unit: z.string().trim().min(1).max(40).default('piece'),
  isActive: z.boolean().default(true),
}).strict();

export const updateProductSchema = z.object({
  name: productNameSchema.optional(),
  sku: optionalTextSchema(80),
  description: optionalTextSchema(2000),
  category: optionalTextSchema(100),
  price: productPriceSchema.optional(),
  stockQuantity: z.number().int().safe().min(0).optional(),
  unit: z.string().trim().min(1).max(40).optional(),
  isActive: z.boolean().optional(),
}).strict().refine((product) => Object.keys(product).length > 0, {
  message: 'At least one product field must be provided.',
});

export const productRecordSchema = z.object({
  productId: productIdSchema,
  name: productNameSchema,
  sku: z.string().max(80).optional(),
  description: z.string().max(2000).optional(),
  category: z.string().max(100).optional(),
  price: z.number().finite().min(0),
  stockQuantity: z.number().int().safe().min(0),
  reservedQuantity: z.number().int().safe().min(0).default(0),
  unit: z.string().min(1).max(40),
  isActive: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict().refine((product) => product.reservedQuantity <= product.stockQuantity, {
  message: 'Reserved quantity cannot exceed stock quantity.',
  path: ['reservedQuantity'],
});
