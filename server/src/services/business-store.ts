import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { businessRecordSchema, businessRoleSchema } from '../schemas/business';
import type { BusinessRole, BusinessRecord, BusinessWithRole, CreateBusinessInput } from '../types/business';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export interface BusinessStore {
  createBusiness(uid: string, input: CreateBusinessInput): Promise<BusinessRecord>;
  listBusinessesForUser(uid: string): Promise<BusinessWithRole[]>;
  getBusiness(businessId: string): Promise<BusinessRecord | null>;
  getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null>;
}

export class FirestoreBusinessStore implements BusinessStore {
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
      logSafeFirestoreError({
        projectId: this.projectId,
        databaseId: this.db.databaseId,
        operation,
      }, error);
      throw error;
    }
  }

  async createBusiness(uid: string, input: CreateBusinessInput): Promise<BusinessRecord> {
    const businessRef = this.db.collection('businesses').doc();
    const memberRef = businessRef.collection('members').doc(uid);
    const auditRef = businessRef.collection('membershipAudit').doc();
    const business: BusinessRecord = { businessId: businessRef.id, ...input };

    await this.db.runTransaction(async (transaction) => {
      transaction.create(businessRef, {
        ...business,
        createdBy: uid,
        createdAt: FieldValue.serverTimestamp(),
      });
      transaction.create(memberRef, {
        uid,
        role: 'owner',
        createdAt: FieldValue.serverTimestamp(),
        createdByUid: uid,
        updatedAt: FieldValue.serverTimestamp(),
        updatedByUid: uid,
      });
      transaction.create(auditRef, {
        action: 'member_added',
        actorUid: uid,
        targetUid: uid,
        toRole: 'owner',
        createdAt: FieldValue.serverTimestamp(),
      });
    });

    return business;
  }

  async listBusinessesForUser(uid: string): Promise<BusinessWithRole[]> {
    const membershipSnapshots = await this.runFirestoreOperation(
      'collectionGroup(members).where(uid == authenticatedUid).get',
      () => this.db
        .collectionGroup('members')
        .where('uid', '==', uid)
        .get(),
    );

    const businesses = await Promise.all(membershipSnapshots.docs.map(async (membership) => {
      if (membership.id !== uid || membership.get('uid') !== uid) {
        return null;
      }

      const role = businessRoleSchema.safeParse(membership.get('role'));
      const businessRef = membership.ref.parent.parent;
      if (!role.success || !businessRef || businessRef.parent.id !== 'businesses') {
        return null;
      }

      const businessSnapshot = await this.runFirestoreOperation(
        'businesses/{businessId}.get',
        () => businessRef.get(),
      );
      if (!businessSnapshot.exists) {
        return null;
      }

      const business = businessRecordSchema.safeParse({
        ...businessSnapshot.data(),
        businessId: businessSnapshot.id,
      });
      return business.success ? { ...business.data, role: role.data } : null;
    }));

    return businesses.filter((business): business is BusinessWithRole => business !== null);
  }

  async getBusiness(businessId: string): Promise<BusinessRecord | null> {
    const snapshot = await this.db.collection('businesses').doc(businessId).get();
    if (!snapshot.exists) {
      return null;
    }

    const business = businessRecordSchema.safeParse({
      ...snapshot.data(),
      businessId: snapshot.id,
    });
    return business.success ? business.data : null;
  }

  async getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null> {
    const snapshot = await this.db
      .collection('businesses')
      .doc(businessId)
      .collection('members')
      .doc(uid)
      .get();
    if (!snapshot.exists || snapshot.get('uid') !== uid) {
      return null;
    }

    const role = businessRoleSchema.safeParse(snapshot.get('role'));
    return role.success ? role.data : null;
  }
}
