import { Router, type RequestHandler, type Response } from 'express';
import { requireBusinessMembership } from '../middleware/require-business-membership';
import {
  cancelOrderSchema,
  confirmOrderSchema,
  createOrderQuoteSchema,
  fulfillOrderSchema,
  idempotencyKeySchema,
  orderIdSchema,
} from '../schemas/order';
import type { BusinessStore } from '../services/business-store';
import {
  OrderConflictError,
  OrderNotFoundError,
  OrderProductNotFoundError,
  type OrderStore,
} from '../services/order-store';
import type { BusinessRole } from '../types/business';

const requireOrderRoles = (...allowedRoles: BusinessRole[]): RequestHandler =>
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

function invalidInputResponse(
  res: Response,
  message: string,
  issues: Array<{ path: PropertyKey[]; message: string }>,
): void {
  res.status(400).json({
    success: false,
    message,
    errors: issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    })),
  });
}

function respondWithOrderError(res: Response, error: unknown): void {
  if (error instanceof OrderNotFoundError || error instanceof OrderProductNotFoundError) {
    res.status(404).json({ success: false, message: error.message });
    return;
  }
  if (error instanceof OrderConflictError) {
    res.status(409).json({ success: false, message: error.message });
    return;
  }
  console.error('[Orders] Request failed');
  res.status(500).json({ success: false, message: 'Unable to process the order request.' });
}

function parseIdempotencyKey(
  req: Parameters<RequestHandler>[0],
  res: Response,
): string | null {
  const parsed = idempotencyKeySchema.safeParse(req.get('Idempotency-Key'));
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      message: 'A valid Idempotency-Key header is required.',
    });
    return null;
  }
  return parsed.data;
}

export const createOrdersRouter = (
  store: OrderStore,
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
      const orders = await store.listOrders(businessId);
      res.json({ success: true, orders });
    } catch (error: unknown) {
      respondWithOrderError(res, error);
    }
  });

  router.post(
    '/quotes',
    requireOrderRoles('owner', 'admin', 'staff'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const uid = req.user?.uid;
      if (!businessId || !uid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }

      const input = createOrderQuoteSchema.safeParse(req.body);
      if (!input.success) {
        invalidInputResponse(res, 'Invalid order quote', input.error.issues);
        return;
      }
      const idempotencyKey = parseIdempotencyKey(req, res);
      if (!idempotencyKey) return;

      try {
        const result = await store.createQuote(
          businessId,
          uid,
          idempotencyKey,
          input.data,
        );
        res.status(result.created ? 201 : 200).json({
          success: true,
          order: result.order,
        });
      } catch (error: unknown) {
        respondWithOrderError(res, error);
      }
    },
  );

  router.get('/:orderId', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    const orderId = orderIdSchema.safeParse(req.params.orderId);
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }
    if (!orderId.success) {
      res.status(400).json({ success: false, message: 'Invalid order ID' });
      return;
    }

    try {
      const order = await store.getOrder(businessId, orderId.data);
      if (!order) {
        res.status(404).json({ success: false, message: 'Order not found' });
        return;
      }
      res.json({ success: true, order });
    } catch (error: unknown) {
      respondWithOrderError(res, error);
    }
  });

  router.post(
    '/:orderId/confirm',
    requireOrderRoles('owner', 'admin', 'staff'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const uid = req.user?.uid;
      const orderId = orderIdSchema.safeParse(req.params.orderId);
      const input = confirmOrderSchema.safeParse(req.body);
      if (!businessId || !uid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!orderId.success) {
        res.status(400).json({ success: false, message: 'Invalid order ID' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Explicit order confirmation is required', input.error.issues);
        return;
      }
      const idempotencyKey = parseIdempotencyKey(req, res);
      if (!idempotencyKey) return;

      try {
        const order = await store.confirmOrder(
          businessId,
          orderId.data,
          uid,
          idempotencyKey,
        );
        res.json({ success: true, order });
      } catch (error: unknown) {
        respondWithOrderError(res, error);
      }
    },
  );

  router.post(
    '/:orderId/cancel',
    requireOrderRoles('owner', 'admin'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const uid = req.user?.uid;
      const orderId = orderIdSchema.safeParse(req.params.orderId);
      const input = cancelOrderSchema.safeParse(req.body ?? {});
      if (!businessId || !uid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!orderId.success) {
        res.status(400).json({ success: false, message: 'Invalid order ID' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid cancellation request', input.error.issues);
        return;
      }

      try {
        const order = await store.cancelOrder(
          businessId,
          orderId.data,
          uid,
          input.data.reason,
        );
        res.json({ success: true, order });
      } catch (error: unknown) {
        respondWithOrderError(res, error);
      }
    },
  );

  router.post(
    '/:orderId/fulfill',
    requireOrderRoles('owner', 'admin', 'staff'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const uid = req.user?.uid;
      const orderId = orderIdSchema.safeParse(req.params.orderId);
      const input = fulfillOrderSchema.safeParse(req.body ?? {});
      if (!businessId || !uid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!orderId.success) {
        res.status(400).json({ success: false, message: 'Invalid order ID' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid fulfillment request', input.error.issues);
        return;
      }

      try {
        const order = await store.fulfillOrder(businessId, orderId.data, uid);
        res.json({ success: true, order });
      } catch (error: unknown) {
        respondWithOrderError(res, error);
      }
    },
  );

  return router;
};
