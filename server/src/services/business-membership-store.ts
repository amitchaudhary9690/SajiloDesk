import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Timestamp,
  type Firestore,
} from 'firebase-admin/firestore';
import { businessRoleSchema } from '../schemas/business';
import type {
  BusinessInvitation,
  BusinessMember,
  BusinessRole,
  CreatedBusinessInvitation,
  InvitationRole,
} from '../types/business';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export const BUSINESS_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface VerifiedInvitationIdentity {
  uid: string;
  email: string;
  emailVerified: boolean;
}

export interface BusinessMembershipStore {
  listMembers(businessId: string): Promise<BusinessMember[]>;
  createInvitation(
    businessId: string,
    actorUid: string,
    email: string,
    role: InvitationRole,
  ): Promise<CreatedBusinessInvitation>;
  listPendingInvitations(businessId: string): Promise<BusinessInvitation[]>;
  acceptInvitation(
    businessId: string,
    invitationId: string,
    token: string,
    identity: VerifiedInvitationIdentity,
  ): Promise<BusinessMember>;
  revokeInvitation(
    businessId: string,
    invitationId: string,
    actorUid: string,
  ): Promise<void>;
  changeMemberRole(
    businessId: string,
    targetUid: string,
    role: BusinessRole,
    actorUid: string,
  ): Promise<BusinessMember>;
  removeMember(businessId: string, targetUid: string, actorUid: string): Promise<void>;
}

export class BusinessMembershipError extends Error {
  constructor(
    message: string,
    readonly status: 403 | 404 | 409,
  ) {
    super(message);
    this.name = 'BusinessMembershipError';
  }
}

function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function invitationTokenMatches(token: string, storedHash: unknown): boolean {
  if (typeof storedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(storedHash)) {
    return false;
  }
  const tokenHash = Buffer.from(hashInvitationToken(token), 'hex');
  const expectedHash = Buffer.from(storedHash, 'hex');
  return timingSafeEqual(tokenHash, expectedHash);
}

function normalizedEmail(email: string): string {
  return email.trim().toLowerCase();
}

function timestampToIso(value: unknown): string | undefined {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return undefined;
}

function timestampToMillis(value: unknown): number | undefined {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return Date.parse(value);
  }
  return undefined;
}

function roleRank(role: BusinessRole): number {
  switch (role) {
    case 'viewer':
      return 0;
    case 'staff':
      return 1;
    case 'admin':
      return 2;
    case 'owner':
      return 3;
  }
}

export class FirestoreBusinessMembershipStore implements BusinessMembershipStore {
  constructor(
    private readonly db: Firestore,
    private readonly projectId = 'unknown',
  ) {}

  private async runFirestoreOperation<T>(
    operation: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      if (error instanceof BusinessMembershipError) throw error;
      logSafeFirestoreError({
        projectId: this.projectId,
        databaseId: this.db.databaseId,
        operation,
      }, error);
      throw error;
    }
  }

  private members(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('members');
  }

  private invitations(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('invitations');
  }

  private audit(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('membershipAudit');
  }

  private requireActorRole(
    snapshot: FirebaseFirestore.DocumentSnapshot,
    uid: string,
    permittedRoles: readonly BusinessRole[],
  ): BusinessRole {
    const data = snapshot.data();
    const parsedRole = businessRoleSchema.safeParse(data?.role);
    if (
      !snapshot.exists ||
      snapshot.id !== uid ||
      data?.uid !== uid ||
      !parsedRole.success ||
      !permittedRoles.includes(parsedRole.data)
    ) {
      throw new BusinessMembershipError('Insufficient business role.', 403);
    }
    return parsedRole.data;
  }

  private memberFromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): BusinessMember | null {
    const data = snapshot.data();
    const role = businessRoleSchema.safeParse(data?.role);
    if (!snapshot.exists || !data || snapshot.id !== data.uid || !role.success) {
      return null;
    }
    const createdAt = timestampToIso(data.createdAt);
    const updatedAt = timestampToIso(data.updatedAt);
    return {
      uid: snapshot.id,
      role: role.data,
      ...(createdAt ? { createdAt } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }

  async listMembers(businessId: string): Promise<BusinessMember[]> {
    return this.runFirestoreOperation('business.members.list', async () => {
      const snapshot = await this.members(businessId).get();
      return snapshot.docs
        .map((member) => this.memberFromSnapshot(member))
        .filter((member): member is BusinessMember => member !== null)
        .sort((left, right) => left.uid.localeCompare(right.uid));
    });
  }

  async createInvitation(
    businessId: string,
    actorUid: string,
    email: string,
    role: InvitationRole,
  ): Promise<CreatedBusinessInvitation> {
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashInvitationToken(token);
    const normalized = normalizedEmail(email);
    const invitationRef = this.invitations(businessId).doc();
    const auditRef = this.audit(businessId).doc();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + BUSINESS_INVITATION_TTL_MS);

    await this.runFirestoreOperation('business.invitations.create', () =>
      this.db.runTransaction(async (transaction) => {
        const actorRef = this.members(businessId).doc(actorUid);
        const actorSnapshot = await transaction.get(actorRef);
        this.requireActorRole(actorSnapshot, actorUid, ['owner', 'admin']);
        if (role !== 'staff' && role !== 'viewer') {
          throw new BusinessMembershipError(
            'Only Staff or Viewer invitations may be created.',
            403,
          );
        }

        const createdAtValue = Timestamp.fromDate(createdAt);
        transaction.create(invitationRef, {
          email: normalized,
          emailNormalized: normalized,
          role,
          tokenHash,
          status: 'pending',
          createdByUid: actorUid,
          createdAt: createdAtValue,
          updatedAt: createdAtValue,
          expiresAt: Timestamp.fromDate(expiresAt),
        });
        transaction.create(auditRef, {
          action: 'invitation_created',
          actorUid,
          invitationId: invitationRef.id,
          role,
          createdAt: createdAtValue,
        });
      }),
    );

    return {
      invitationId: invitationRef.id,
      email: normalized,
      role,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      token,
    };
  }

  async listPendingInvitations(businessId: string): Promise<BusinessInvitation[]> {
    return this.runFirestoreOperation('business.invitations.list', async () => {
      const snapshot = await this.invitations(businessId)
        .where('status', '==', 'pending')
        .get();
      const now = Date.now();
      return snapshot.docs.flatMap((invitation) => {
        const data = invitation.data();
        const role = data.role === 'staff' || data.role === 'viewer'
          ? data.role
          : null;
        const createdAt = timestampToIso(data.createdAt);
        const expiresAt = timestampToIso(data.expiresAt);
        const expiresAtMillis = timestampToMillis(data.expiresAt);
        if (
          !role ||
          typeof data.email !== 'string' ||
          !createdAt ||
          !expiresAt ||
          expiresAtMillis === undefined ||
          expiresAtMillis <= now
        ) {
          return [];
        }
        return [{
          invitationId: invitation.id,
          email: data.email,
          role,
          createdAt,
          expiresAt,
        }];
      }).sort((left, right) => left.expiresAt.localeCompare(right.expiresAt));
    });
  }

  async acceptInvitation(
    businessId: string,
    invitationId: string,
    token: string,
    identity: VerifiedInvitationIdentity,
  ): Promise<BusinessMember> {
    if (!identity.emailVerified || !identity.email.trim() || !identity.uid.trim()) {
      throw new BusinessMembershipError(
        'A verified invited email is required to accept this invitation.',
        403,
      );
    }

    const invitationRef = this.invitations(businessId).doc(invitationId);
    const memberRef = this.members(businessId).doc(identity.uid);
    const auditRef = this.audit(businessId).doc();

    return this.runFirestoreOperation('business.invitations.accept', () =>
      this.db.runTransaction(async (transaction) => {
        const [invitationSnapshot, memberSnapshot] = await Promise.all([
          transaction.get(invitationRef),
          transaction.get(memberRef),
        ]);
        if (!invitationSnapshot.exists) {
          throw new BusinessMembershipError('Invitation not found.', 404);
        }

        const invitation = invitationSnapshot.data();
        if (
          !invitation ||
          typeof invitation.emailNormalized !== 'string' ||
          !invitationTokenMatches(token, invitation.tokenHash) ||
          normalizedEmail(identity.email) !== invitation.emailNormalized
        ) {
          throw new BusinessMembershipError(
            'Invitation is invalid for this account.',
            403,
          );
        }
        if (invitation.status !== 'pending') {
          throw new BusinessMembershipError(
            'Invitation is no longer available.',
            409,
          );
        }
        const expiresAt = timestampToMillis(invitation.expiresAt);
        if (expiresAt === undefined || expiresAt <= Date.now()) {
          throw new BusinessMembershipError('Invitation has expired.', 409);
        }
        if (memberSnapshot.exists) {
          throw new BusinessMembershipError(
            'This account is already a business member.',
            409,
          );
        }
        const role = invitation.role === 'staff' || invitation.role === 'viewer'
          ? invitation.role
          : null;
        if (!role || typeof invitation.createdByUid !== 'string') {
          throw new BusinessMembershipError('Invitation data is invalid.', 409);
        }

        const acceptedAt = Timestamp.now();
        transaction.create(memberRef, {
          uid: identity.uid,
          role,
          createdAt: acceptedAt,
          createdByUid: invitation.createdByUid,
          acceptedAt,
          acceptedByUid: identity.uid,
          updatedAt: acceptedAt,
          updatedByUid: identity.uid,
        });
        transaction.update(invitationRef, {
          status: 'accepted',
          acceptedAt,
          acceptedByUid: identity.uid,
          updatedAt: acceptedAt,
        });
        transaction.create(auditRef, {
          action: 'member_added',
          actorUid: identity.uid,
          targetUid: identity.uid,
          role,
          invitationId,
          createdAt: acceptedAt,
        });

        return {
          uid: identity.uid,
          role,
          createdAt: acceptedAt.toDate().toISOString(),
        };
      }),
    );
  }

  async revokeInvitation(
    businessId: string,
    invitationId: string,
    actorUid: string,
  ): Promise<void> {
    const actorRef = this.members(businessId).doc(actorUid);
    const invitationRef = this.invitations(businessId).doc(invitationId);
    const auditRef = this.audit(businessId).doc();

    await this.runFirestoreOperation('business.invitations.revoke', () =>
      this.db.runTransaction(async (transaction) => {
        const [actorSnapshot, invitationSnapshot] = await Promise.all([
          transaction.get(actorRef),
          transaction.get(invitationRef),
        ]);
        this.requireActorRole(actorSnapshot, actorUid, ['owner', 'admin']);
        if (!invitationSnapshot.exists) {
          throw new BusinessMembershipError('Invitation not found.', 404);
        }
        if (invitationSnapshot.get('status') !== 'pending') {
          throw new BusinessMembershipError(
            'Invitation is no longer available.',
            409,
          );
        }

        const revokedAt = Timestamp.now();
        transaction.update(invitationRef, {
          status: 'revoked',
          revokedAt,
          revokedByUid: actorUid,
          updatedAt: revokedAt,
        });
        transaction.create(auditRef, {
          action: 'invitation_revoked',
          actorUid,
          invitationId,
          createdAt: revokedAt,
        });
      }),
    );
  }

  async changeMemberRole(
    businessId: string,
    targetUid: string,
    role: BusinessRole,
    actorUid: string,
  ): Promise<BusinessMember> {
    const membersRef = this.members(businessId);
    const actorRef = membersRef.doc(actorUid);
    const targetRef = membersRef.doc(targetUid);
    const auditRef = this.audit(businessId).doc();

    return this.runFirestoreOperation('business.members.change-role', () =>
      this.db.runTransaction(async (transaction) => {
        const [actorSnapshot, targetSnapshot, membersSnapshot] = await Promise.all([
          transaction.get(actorRef),
          transaction.get(targetRef),
          transaction.get(membersRef),
        ]);
        this.requireActorRole(actorSnapshot, actorUid, ['owner']);
        const target = this.memberFromSnapshot(targetSnapshot);
        if (!target) {
          throw new BusinessMembershipError('Business member not found.', 404);
        }
        if (actorUid === targetUid && roleRank(role) > roleRank(target.role)) {
          throw new BusinessMembershipError(
            'You cannot increase your own business role.',
            403,
          );
        }
        if (role === target.role) return target;

        const ownerCount = membersSnapshot.docs.filter((member) =>
          member.id === member.get('uid') && member.get('role') === 'owner',
        ).length;
        if (target.role === 'owner' && role !== 'owner' && ownerCount <= 1) {
          throw new BusinessMembershipError(
            'The last business owner cannot be demoted.',
            409,
          );
        }

        const changedAt = Timestamp.now();
        transaction.update(targetRef, {
          role,
          updatedAt: changedAt,
          updatedByUid: actorUid,
          roleChangedAt: changedAt,
          roleChangedByUid: actorUid,
        });
        transaction.create(auditRef, {
          action: 'member_role_changed',
          actorUid,
          targetUid,
          fromRole: target.role,
          toRole: role,
          createdAt: changedAt,
        });
        return {
          ...target,
          role,
          updatedAt: changedAt.toDate().toISOString(),
        };
      }),
    );
  }

  async removeMember(
    businessId: string,
    targetUid: string,
    actorUid: string,
  ): Promise<void> {
    const membersRef = this.members(businessId);
    const actorRef = membersRef.doc(actorUid);
    const targetRef = membersRef.doc(targetUid);
    const auditRef = this.audit(businessId).doc();

    await this.runFirestoreOperation('business.members.remove', () =>
      this.db.runTransaction(async (transaction) => {
        const [actorSnapshot, targetSnapshot, membersSnapshot] = await Promise.all([
          transaction.get(actorRef),
          transaction.get(targetRef),
          transaction.get(membersRef),
        ]);
        this.requireActorRole(actorSnapshot, actorUid, ['owner']);
        const target = this.memberFromSnapshot(targetSnapshot);
        if (!target) {
          throw new BusinessMembershipError('Business member not found.', 404);
        }

        const ownerCount = membersSnapshot.docs.filter((member) =>
          member.id === member.get('uid') && member.get('role') === 'owner',
        ).length;
        if (target.role === 'owner' && ownerCount <= 1) {
          throw new BusinessMembershipError(
            'The last business owner cannot be removed.',
            409,
          );
        }

        const removedAt = Timestamp.now();
        transaction.delete(targetRef);
        transaction.create(auditRef, {
          action: 'member_removed',
          actorUid,
          targetUid,
          fromRole: target.role,
          createdAt: removedAt,
        });
      }),
    );
  }
}
