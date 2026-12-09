import { Router, type RequestHandler } from 'express';
import { requireBusinessMembership } from '../middleware/require-business-membership';
import type { CustomerStore } from '../services/customer-store';
import type { OrderStore } from '../services/order-store';
import type { BusinessStore } from '../services/business-store';
import {
  createCustomerSchema,
  customerIdSchema,
  customerListQuerySchema,
  updateCustomerSchema,
} from '../schemas/customer';
import type { BusinessRole } from '../types/business';
import { CustomerNotFoundError, InvalidCustomerCursorError } from '../services/customer-store';

const requireCustomerRoles = (...allowedRoles: BusinessRole[]): RequestHandler =>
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

export const createCustomersRouter = (
  store: CustomerStore,
  businessStore: BusinessStore,
  orderStore: OrderStore,
) => {
  const router = Router({ mergeParams: true });
  
  router.use(requireBusinessMembership(businessStore));

  router.get('/', async (req, res) => {
    const { businessId } = req.params as { businessId: string };
    const pagination = customerListQuerySchema.safeParse(req.query);
    if (!pagination.success) {
      res.status(400).json({ success: false, message: 'Invalid pagination parameters' });
      return;
    }
    try {
      const customers = await store.listCustomers(businessId, {
        limit: pagination.data.limit,
        cursor: pagination.data.cursor,
      });
      res.json({ success: true, customers });
    } catch (error) {
      if (error instanceof InvalidCustomerCursorError) {
        res.status(400).json({ success: false, message: 'Invalid customer cursor' });
        return;
      }
      res.status(500).json({ success: false, message: 'Failed to list customers' });
    }
  });

  router.post('/', requireCustomerRoles('owner', 'admin', 'staff'), async (req, res) => {
    const { businessId } = req.params as { businessId: string };
    const uid = req.user?.uid!;
    const input = createCustomerSchema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ success: false, message: 'Invalid customer details' });
      return;
    }
    try {
      const customer = await store.createCustomer(businessId, uid, input.data);
      res.status(201).json({ success: true, customer });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to create customer' });
    }
  });

  router.get('/:customerId/orders', async (req, res) => {
    const { businessId, customerId } = req.params as { businessId: string; customerId: string };
    const customerIdParsed = customerIdSchema.safeParse(customerId);
    if (!customerIdParsed.success) {
      res.status(400).json({ success: false, message: 'Invalid customer ID' });
      return;
    }
    const limitRaw = req.query.limit;
    const cursorRaw = req.query.cursor;
    let limit = 20;
    if (limitRaw !== undefined) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > 50) {
        res.status(400).json({ success: false, message: 'Invalid limit' });
        return;
      }
      limit = n;
    }
    let cursor: string | undefined;
    if (cursorRaw !== undefined) {
      const c = customerIdSchema.safeParse(cursorRaw);
      if (!c.success) {
        res.status(400).json({ success: false, message: 'Invalid cursor' });
        return;
      }
      cursor = c.data;
    }
    try {
      const customer = await store.getCustomer(businessId, customerIdParsed.data);
      if (!customer) {
        res.status(404).json({ success: false, message: 'Customer not found' });
        return;
      }
      const result = await orderStore.listOrdersByCustomer(businessId, customerIdParsed.data, { limit, cursor });
      res.json({
        success: true,
        orders: result.orders,
        nextCursor: result.nextCursor ?? null,
        summary: result.summary,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid cursor') {
        res.status(400).json({ success: false, message: 'Invalid cursor' });
        return;
      }
      res.status(500).json({ success: false, message: 'Failed to retrieve order history' });
    }
  });

  router.get('/:customerId', async (req, res) => {
    const { businessId, customerId } = req.params as { businessId: string, customerId: string };
    const customerIdParsed = customerIdSchema.safeParse(customerId);
    if (!customerIdParsed.success) {
      res.status(400).json({ success: false, message: 'Invalid customer ID' });
      return;
    }
    try {
      const customer = await store.getCustomer(businessId, customerIdParsed.data);
      if (!customer) {
        res.status(404).json({ success: false, message: 'Customer not found' });
        return;
      }
      res.json({ success: true, customer });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to retrieve customer' });
    }
  });

  router.patch('/:customerId', requireCustomerRoles('owner', 'admin', 'staff'), async (req, res) => {
    const { businessId, customerId } = req.params as { businessId: string, customerId: string };
    const uid = req.user?.uid!;
    const customerIdParsed = customerIdSchema.safeParse(customerId);
    const input = updateCustomerSchema.safeParse(req.body);
    if (!customerIdParsed.success || !input.success) {
      res.status(400).json({ success: false, message: 'Invalid request' });
      return;
    }
    try {
      const customer = await store.updateCustomer(businessId, customerIdParsed.data, uid, input.data);
      if (!customer) {
        res.status(404).json({ success: false, message: 'Customer not found' });
        return;
      }
      res.json({ success: true, customer });
    } catch {
      res.status(500).json({ success: false, message: 'Failed to update customer' });
    }
  });

  router.post('/:customerId/archive', requireCustomerRoles('owner', 'admin'), async (req, res) => {
    const { businessId, customerId } = req.params as { businessId: string, customerId: string };
    const uid = req.user?.uid!;

    const customerIdParsed = customerIdSchema.safeParse(customerId);
    if (!customerIdParsed.success) {
      res.status(400).json({ success: false, message: 'Invalid customer ID' });
      return;
    }
    try {
      await store.archiveCustomer(businessId, customerIdParsed.data, uid);
      res.json({ success: true });
    } catch (error) {
      if (error instanceof CustomerNotFoundError) {
        res.status(404).json({ success: false, message: 'Customer not found' });
        return;
      }
      res.status(500).json({ success: false, message: 'Failed to archive customer' });
    }
  });

  return router;
};
