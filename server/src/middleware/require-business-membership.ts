import type { RequestHandler } from 'express';
import { businessIdSchema } from '../schemas/business';
import type { BusinessStore } from '../services/business-store';

export const requireBusinessMembership = (store: BusinessStore): RequestHandler =>
  async (req, res, next) => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }

    const businessId = businessIdSchema.safeParse(req.params.businessId);
    if (!businessId.success) {
      res.status(400).json({ success: false, message: 'Invalid business ID' });
      return;
    }

    try {
      const role = await store.getMembershipRole(businessId.data, uid);
      if (!role) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }

      req.businessMembership = { businessId: businessId.data, role };
      next();
    } catch {
      console.error('[Business] Membership verification failed');
      res.status(500).json({ success: false, message: 'Unable to verify business membership' });
    }
  };
