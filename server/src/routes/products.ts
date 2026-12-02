import { Router, type RequestHandler } from 'express';
import { businessIdSchema } from '../schemas/business';
import { createProductSchema, productIdSchema, updateProductSchema } from '../schemas/product';
import type { BusinessRole } from '../types/business';
import type { BusinessStore } from '../services/business-store';
import {
  ReservedInventoryConflictError,
  type ProductStore,
} from '../services/product-store';
import { requireBusinessMembership } from '../middleware/require-business-membership';

const requireProductRoles = (...allowedRoles: BusinessRole[]): RequestHandler =>
  (req, res, next) => {
    const membership = req.businessMembership;
    if (!membership || membership.businessId !== req.params.businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }
    if (!allowedRoles.includes(membership.role)) {
      res.status(403).json({ success: false, message: 'Insufficient business role' });
      return;
    }
    next();
  };

const invalidInputResponse = (
  res: Parameters<RequestHandler>[1],
  message: string,
  issues: Array<{ path: PropertyKey[]; message: string }>,
) => {
  res.status(400).json({
    success: false,
    message,
    errors: issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    })),
  });
};

export const createProductsRouter = (
  productStore: ProductStore,
  businessStore: BusinessStore,
) => {
  const router = Router({ mergeParams: true });
  router.use(requireBusinessMembership(businessStore));

  router.get('/', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }

    try {
      const products = await productStore.listProducts(businessId);
      res.json({ success: true, products });
    } catch {
      res.status(500).json({ success: false, message: 'Unable to load products' });
    }
  });

  router.post('/', requireProductRoles('owner', 'admin', 'staff'), async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }

    const input = createProductSchema.safeParse(req.body);
    if (!input.success) {
      invalidInputResponse(res, 'Invalid product details', input.error.issues);
      return;
    }

    try {
      const product = await productStore.createProduct(businessId, input.data);
      res.status(201).json({ success: true, product });
    } catch {
      res.status(500).json({ success: false, message: 'Unable to create product' });
    }
  });

  router.get('/:productId', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    const productId = productIdSchema.safeParse(req.params.productId);
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }
    if (!productId.success) {
      res.status(400).json({ success: false, message: 'Invalid product ID' });
      return;
    }

    try {
      const product = await productStore.getProduct(businessId, productId.data);
      if (!product) {
        res.status(404).json({ success: false, message: 'Product not found' });
        return;
      }
      res.json({ success: true, product });
    } catch {
      res.status(500).json({ success: false, message: 'Unable to load product' });
    }
  });

  router.patch(
    '/:productId',
    requireProductRoles('owner', 'admin'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const productId = productIdSchema.safeParse(req.params.productId);
      if (!businessId) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }
      if (!productId.success) {
        res.status(400).json({ success: false, message: 'Invalid product ID' });
        return;
      }

      const input = updateProductSchema.safeParse(req.body);
      if (!input.success) {
        invalidInputResponse(res, 'Invalid product details', input.error.issues);
        return;
      }

      try {
        const product = await productStore.updateProduct(
          businessId,
          productId.data,
          input.data,
        );
        if (!product) {
          res.status(404).json({ success: false, message: 'Product not found' });
          return;
        }
        res.json({ success: true, product });
      } catch (error: unknown) {
        if (error instanceof ReservedInventoryConflictError) {
          res.status(409).json({ success: false, message: error.message });
          return;
        }
        res.status(500).json({ success: false, message: 'Unable to update product' });
      }
    },
  );

  router.delete(
    '/:productId',
    requireProductRoles('owner', 'admin'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const productId = productIdSchema.safeParse(req.params.productId);
      if (!businessId) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }
      if (!productId.success) {
        res.status(400).json({ success: false, message: 'Invalid product ID' });
        return;
      }

      try {
        const deleted = await productStore.deleteProduct(businessId, productId.data);
        if (!deleted) {
          res.status(404).json({ success: false, message: 'Product not found' });
          return;
        }
        res.json({ success: true });
      } catch (error: unknown) {
        if (error instanceof ReservedInventoryConflictError) {
          res.status(409).json({ success: false, message: error.message });
          return;
        }
        res.status(500).json({ success: false, message: 'Unable to delete product' });
      }
    },
  );

  return router;
};
