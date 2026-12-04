import { FieldPath, FieldValue, type Firestore } from 'firebase-admin/firestore';
import { DEFAULT_CUSTOMER_PAGE_SIZE, MAX_CUSTOMER_PAGE_SIZE } from '../schemas/customer';
import type { CreateCustomerInput, CustomerRecord, CustomerListFilters } from '../types/customer';

export class InvalidCustomerCursorError extends Error {
  constructor() {
    super('Invalid customer cursor');
    this.name = 'InvalidCustomerCursorError';
  }
}

export class CustomerNotFoundError extends Error {
  constructor() {
    super('Customer not found');
    this.name = 'CustomerNotFoundError';
  }
}

export interface CustomerStore {
  createCustomer(businessId: string, uid: string, input: CreateCustomerInput): Promise<CustomerRecord>;
  listCustomers(businessId: string, filters: CustomerListFilters): Promise<CustomerRecord[]>;
  getCustomer(businessId: string, customerId: string): Promise<CustomerRecord | null>;
  updateCustomer(businessId: string, customerId: string, uid: string, input: Partial<CreateCustomerInput>): Promise<CustomerRecord | null>;
  archiveCustomer(businessId: string, customerId: string, uid: string): Promise<void>;
}

export class FirestoreCustomerStore implements CustomerStore {
  constructor(private readonly db: Firestore) {}

  private getCollection(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('customers');
  }

  async createCustomer(businessId: string, uid: string, input: CreateCustomerInput): Promise<CustomerRecord> {
    const customerRef = this.getCollection(businessId).doc();
    const now = FieldValue.serverTimestamp();
    const customer: CustomerRecord = {
      customerId: customerRef.id,
      businessId,
      ...input,
      createdAt: now as any,
      updatedAt: now as any,
      createdBy: uid,
      updatedBy: uid,
      archivedAt: null,
      archivedBy: null,
    };
    await customerRef.set(customer);
    return customer;
  }

  async listCustomers(businessId: string, filters: CustomerListFilters): Promise<CustomerRecord[]> {
    const pageSize = Math.min(
      filters.limit ?? DEFAULT_CUSTOMER_PAGE_SIZE,
      MAX_CUSTOMER_PAGE_SIZE,
    );
    let query = this.getCollection(businessId)
      .where('archivedAt', '==', null)
      .orderBy('createdAt', 'desc')
      .orderBy(FieldPath.documentId(), 'desc')
      .limit(pageSize);

    if (filters.cursor) {
      const cursorDoc = await this.getCollection(businessId).doc(filters.cursor).get();
      const cursorData = cursorDoc.data() as CustomerRecord | undefined;
      if (
        !cursorDoc.exists ||
        cursorData?.businessId !== businessId ||
        cursorData.archivedAt !== null ||
        cursorData.customerId !== filters.cursor
      ) {
        throw new InvalidCustomerCursorError();
      }
      query = query.startAfter(cursorDoc);
    }

    const snapshot = await query.get();
    return snapshot.docs.map(doc => doc.data() as CustomerRecord);
  }

  async getCustomer(businessId: string, customerId: string): Promise<CustomerRecord | null> {
    const snapshot = await this.getCollection(businessId).doc(customerId).get();
    if (!snapshot.exists) return null;

    const customer = snapshot.data() as CustomerRecord;
    return customer.archivedAt === null ? customer : null;
  }

  async updateCustomer(businessId: string, customerId: string, uid: string, input: Partial<CreateCustomerInput>): Promise<CustomerRecord | null> {
    const customerRef = this.getCollection(businessId).doc(customerId);
    return await this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(customerRef);
      if (!snapshot.exists) return null;

      const data = snapshot.data() as CustomerRecord;
      if (data.archivedAt !== null) return null;

      const updated = {
        ...data,
        ...input,
        updatedAt: FieldValue.serverTimestamp() as any,
        updatedBy: uid,
      };
      transaction.update(customerRef, updated);
      return updated;
    });
  }

  async archiveCustomer(businessId: string, customerId: string, uid: string): Promise<void> {
    const customerRef = this.getCollection(businessId).doc(customerId);
    await this.db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(customerRef);
      if (!snapshot.exists) throw new CustomerNotFoundError();

      const customer = snapshot.data() as CustomerRecord;
      if (customer.archivedAt !== null) throw new CustomerNotFoundError();

      transaction.update(customerRef, {
        archivedAt: FieldValue.serverTimestamp() as any,
        archivedBy: uid,
        updatedAt: FieldValue.serverTimestamp() as any,
        updatedBy: uid,
      });
    });
  }
}
