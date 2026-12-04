export interface CreateCustomerInput {
  name?: string;
  phone?: string;
  email?: string;
}

export interface CustomerRecord {
  customerId: string;
  businessId: string;
  name?: string;
  phone?: string;
  email?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  archivedAt?: string | null;
  archivedBy?: string | null;
}

export interface CustomerListFilters {
  limit?: number;
  cursor?: string;
}
