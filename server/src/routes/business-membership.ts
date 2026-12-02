import { Router, type RequestHandler, type Response } from 'express';
import {
  acceptBusinessInvitationSchema,
  businessIdSchema,
  businessInvitationIdSchema,
  businessMemberUidSchema,
  createBusinessInvitationSchema,
  emptyBusinessMembershipRequestSchema,
  updateBusinessMemberRoleSchema,
} from '../schemas/business';
import { requireBusinessMembership } from '../middleware/require-business-membership';
import type { BusinessStore } from '../services/business-store';
import {
  BusinessMembershipError,
  type BusinessMembershipStore,
} from '../services/business-membership-store';
import type { BusinessRole } from '../types/business';

const requireMembershipRoles = (...allowedRoles: BusinessRole[]): RequestHandler =>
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

function respondWithMembershipError(res: Response, error: unknown): void {
  if (error instanceof BusinessMembershipError) {
    res.status(error.status).json({ success: false, message: error.message });
    return;
  }
  console.error('[BusinessMembership] Request failed');
  res.status(500).json({
    success: false,
    message: 'Unable to process the business membership request.',
  });
}

function validBusinessAndInvitationIds(
  businessIdValue: unknown,
  invitationIdValue: unknown,
  res: Response,
): { businessId: string; invitationId: string } | null {
  const businessId = businessIdSchema.safeParse(businessIdValue);
  const invitationId = businessInvitationIdSchema.safeParse(invitationIdValue);
  if (!businessId.success || !invitationId.success) {
    res.status(400).json({ success: false, message: 'Invalid business or invitation ID' });
    return null;
  }
  return { businessId: businessId.data, invitationId: invitationId.data };
}

export const createBusinessMembershipRouter = (
  store: BusinessMembershipStore,
  businessStore: BusinessStore,
  authenticate: RequestHandler,
) => {
  const router = Router({ mergeParams: true });

  router.get(
    '/members',
    authenticate,
    requireBusinessMembership(businessStore),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      if (!businessId) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }
      try {
        const members = await store.listMembers(businessId);
        res.json({ success: true, members });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.get(
    '/invitations',
    authenticate,
    requireBusinessMembership(businessStore),
    requireMembershipRoles('owner', 'admin'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      if (!businessId) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }
      try {
        const invitations = await store.listPendingInvitations(businessId);
        res.json({ success: true, invitations });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.post(
    '/invitations',
    authenticate,
    requireBusinessMembership(businessStore),
    requireMembershipRoles('owner', 'admin'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const actorUid = req.user?.uid;
      const input = createBusinessInvitationSchema.safeParse(req.body);
      if (!businessId || !actorUid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid business invitation', input.error.issues);
        return;
      }
      try {
        const invitation = await store.createInvitation(
          businessId,
          actorUid,
          input.data.email,
          input.data.role,
        );
        res.status(201).json({ success: true, invitation });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.post(
    '/invitations/:invitationId/accept',
    authenticate,
    async (req, res) => {
      const ids = validBusinessAndInvitationIds(
        req.params.businessId,
        req.params.invitationId,
        res,
      );
      const actor = req.user;
      const input = acceptBusinessInvitationSchema.safeParse(req.body);
      if (!ids) return;
      if (!actor?.uid || !actor.email || actor.emailVerified !== true) {
        res.status(403).json({
          success: false,
          message: 'A verified Firebase email is required to accept an invitation.',
        });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid invitation acceptance', input.error.issues);
        return;
      }
      try {
        const member = await store.acceptInvitation(
          ids.businessId,
          ids.invitationId,
          input.data.token,
          {
            uid: actor.uid,
            email: actor.email,
            emailVerified: actor.emailVerified,
          },
        );
        res.json({ success: true, member });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.post(
    '/invitations/:invitationId/revoke',
    authenticate,
    requireBusinessMembership(businessStore),
    requireMembershipRoles('owner', 'admin'),
    async (req, res) => {
      const ids = validBusinessAndInvitationIds(
        req.params.businessId,
        req.params.invitationId,
        res,
      );
      const actorUid = req.user?.uid;
      const input = emptyBusinessMembershipRequestSchema.safeParse(req.body ?? {});
      if (!ids) return;
      if (!actorUid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid invitation revocation', input.error.issues);
        return;
      }
      try {
        await store.revokeInvitation(ids.businessId, ids.invitationId, actorUid);
        res.json({ success: true });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.patch(
    '/members/:memberUid/role',
    authenticate,
    requireBusinessMembership(businessStore),
    requireMembershipRoles('owner'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const targetUid = businessMemberUidSchema.safeParse(req.params.memberUid);
      const actorUid = req.user?.uid;
      const input = updateBusinessMemberRoleSchema.safeParse(req.body);
      if (!businessId || !actorUid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!targetUid.success) {
        res.status(400).json({ success: false, message: 'Invalid member ID' });
        return;
      }
      if (!input.success) {
        invalidInputResponse(res, 'Invalid business member role', input.error.issues);
        return;
      }
      try {
        const member = await store.changeMemberRole(
          businessId,
          targetUid.data,
          input.data.role,
          actorUid,
        );
        res.json({ success: true, member });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  router.delete(
    '/members/:memberUid',
    authenticate,
    requireBusinessMembership(businessStore),
    requireMembershipRoles('owner'),
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const targetUid = businessMemberUidSchema.safeParse(req.params.memberUid);
      const actorUid = req.user?.uid;
      if (!businessId || !actorUid) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }
      if (!targetUid.success) {
        res.status(400).json({ success: false, message: 'Invalid member ID' });
        return;
      }
      try {
        await store.removeMember(businessId, targetUid.data, actorUid);
        res.json({ success: true });
      } catch (error: unknown) {
        respondWithMembershipError(res, error);
      }
    },
  );

  return router;
};
