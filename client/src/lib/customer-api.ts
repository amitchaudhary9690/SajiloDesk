import type { User } from 'firebase/auth';

export interface FirestoreTimestampJson {
  _seconds: number;
  _nanoseconds: number;
}

export interface TimestampJson {
  seconds: number;
  nanoseconds: number;
}

export type CustomerTimestamp =
  | string
  | FirestoreTimestampJson
  | TimestampJson
  | Record<string, never>;

export interface Customer {
  customerId: string;
  businessId: string;
  name?: string;
  phone?: string;
  email?: string;
  createdAt: CustomerTimestamp;
  updatedAt: CustomerTimestamp;
  createdBy: string;
  updatedBy: string;
  archivedAt?: CustomerTimestamp | null;
  archivedBy?: string | null;
}

export interface CustomerInput {
  name?: string;
  phone?: string;
  email?: string;
}

export type CustomerUpdate = Partial<CustomerInput>;

export interface CustomerListResponse {
  success: true;
  customers: Customer[];
}

export interface CustomerResponse {
  success: true;
  customer: Customer;
}

export interface CustomerArchiveResponse {
  success: true;
}

export interface CustomerApiValidationIssue {
  field: string;
  message: string;
}

export class CustomerApiError extends Error {
  readonly status: number;
  readonly errors: CustomerApiValidationIssue[];

  constructor(
    message: string,
    status: number,
    errors: CustomerApiValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'CustomerApiError';
    this.status = status;
    this.errors = errors;
  }
}


export interface CustomerOrderSummary {
  totalOrders: number;
  fulfilledOrders: number;
  fulfilledSpendingMinor: number;
}

export interface CustomerOrderListResponse {
  success: true;
  orders: any[];
  nextCursor?: string;
  summary: CustomerOrderSummary;
}

export interface CustomerListOptions {
  limit?: number;
  cursor?: string;
}

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const SAFE_API_MESSAGES: Record<string, string> = {
  'Customer not found': 'This customer is no longer available.',
  'Authentication required': 'Please sign in again.',
  'Insufficient permissions': 'You do not have permission to do that.',
};

const SAFE_VALIDATION_FIELDS = new Set(['name', 'phone', 'email']);
const SAFE_VALIDATION_MESSAGES = new Set([
  'Name must be 120 characters or fewer.',
  'Phone must be 20 characters or fewer.',
  'Email must be 254 characters or fewer.',
  'Enter a valid email address.',
  'Enter at least one customer detail.',
]);

function getSafeApiMessage(message: unknown, status: number): string {
  if (
    typeof message === 'string' &&
    Object.prototype.hasOwnProperty.call(SAFE_API_MESSAGES, message)
  ) {
    return SAFE_API_MESSAGES[message];
  }
  if (status === 400) return 'Please check the customer details and try again.';
  if (status === 401) return 'Please sign in again.';
  if (status === 403) return 'You do not have permission to do that.';
  if (status === 404) return 'This customer is no longer available.';
  return 'Unable to complete the customer request. Please try again.';
}

function isValidTimestampParts(
  seconds: unknown,
  nanoseconds: unknown,
): seconds is number {
  return Number.isSafeInteger(seconds) &&
    Number.isInteger(nanoseconds) &&
    (nanoseconds as number) >= 0 &&
    (nanoseconds as number) <= 999_999_999;
}

function parseCustomerTimestamp(value: unknown, status: number): CustomerTimestamp {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) {
    throw new CustomerApiError('The server returned invalid customer timestamp data.', status);
  }

  const keys = Object.keys(value);
  if (keys.length === 0) return {} as Record<string, never>;

  if (
    keys.length === 2 &&
    isValidTimestampParts(value._seconds, value._nanoseconds)
  ) {
    return {
      _seconds: value._seconds,
      _nanoseconds: value._nanoseconds as number,
    };
  }

  if (
    keys.length === 2 &&
    isValidTimestampParts(value.seconds, value.nanoseconds)
  ) {
    return {
      seconds: value.seconds,
      nanoseconds: value.nanoseconds as number,
    };
  }

  throw new CustomerApiError('The server returned invalid customer timestamp data.', status);
}

function parseCustomer(value: unknown, status: number): Customer {
  if (
    !isRecord(value) ||
    typeof value.customerId !== 'string' ||
    typeof value.businessId !== 'string' ||
    !(value.name === undefined || typeof value.name === 'string') ||
    !(value.phone === undefined || typeof value.phone === 'string') ||
    !(value.email === undefined || typeof value.email === 'string') ||
    typeof value.createdBy !== 'string' ||
    typeof value.updatedBy !== 'string' ||
    !(value.archivedBy === undefined || value.archivedBy === null || typeof value.archivedBy === 'string') ||
    !(value.archivedAt === undefined || value.archivedAt === null || isRecord(value.archivedAt) || typeof value.archivedAt === 'string')
  ) {
    throw new CustomerApiError('The server returned invalid customer data.', status);
  }

  return {
    customerId: value.customerId,
    businessId: value.businessId,
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(typeof value.phone === 'string' ? { phone: value.phone } : {}),
    ...(typeof value.email === 'string' ? { email: value.email } : {}),
    createdAt: parseCustomerTimestamp(value.createdAt, status),
    updatedAt: parseCustomerTimestamp(value.updatedAt, status),
    createdBy: value.createdBy,
    updatedBy: value.updatedBy,
    ...(value.archivedAt === undefined
      ? {}
      : {
          archivedAt: value.archivedAt === null
            ? null
            : parseCustomerTimestamp(value.archivedAt, status),
        }),
    ...(value.archivedBy === undefined ? {} : { archivedBy: value.archivedBy }),
  };
}

function parseValidationIssues(value: unknown): CustomerApiValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((issue) => {
    if (
      !isRecord(issue) ||
      typeof issue.field !== 'string' ||
      !SAFE_VALIDATION_FIELDS.has(issue.field) ||
      typeof issue.message !== 'string'
    ) {
      return [];
    }
    return [{
      field: issue.field,
      message: SAFE_VALIDATION_MESSAGES.has(issue.message)
        ? issue.message
        : 'Please check this field.',
    }];
  });
}

async function request(
  user: User,
  businessId: string,
  path: string,
  init?: RequestInit,
): Promise<{ payload: unknown; status: number }> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}/customers${path}`,
    {
      ...init,
      headers: {
        ...init?.headers,
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CustomerApiError('The server returned an invalid response.', response.status);
  }

  if (!response.ok) {
    const message = getSafeApiMessage(
      isRecord(payload) ? payload.message : undefined,
      response.status,
    );
    throw new CustomerApiError(
      message,
      response.status,
      isRecord(payload) ? parseValidationIssues(payload.errors) : [],
    );
  }

  return { payload, status: response.status };
}


export async function listCustomerOrders(
  user: User,
  businessId: string,
  customerId: string,
  options: CustomerListOptions = {},
): Promise<CustomerOrderListResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor !== undefined) params.set('cursor', options.cursor);
  const query = params.toString();
  const { payload, status } = await request(
    user,
    businessId,
    '/' + encodeURIComponent(customerId) + '/orders' + (query ? '?' + query : ''),
  );

  if (
    !isRecord(payload) ||
    payload.success !== true ||
    !Array.isArray(payload.orders) ||
    !isRecord(payload.summary)
  ) {
    throw new CustomerApiError('The server returned invalid order history data.', status);
  }

  return {
    success: true,
    orders: payload.orders,
    nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : undefined,
    summary: {
      totalOrders: Number(payload.summary.totalOrders),
      fulfilledOrders: Number(payload.summary.fulfilledOrders),
      fulfilledSpendingMinor: Number(payload.summary.fulfilledSpendingMinor),
    },
  };
}

export async function listCustomers(
  user: User,
  businessId: string,
  options: CustomerListOptions = {},
): Promise<CustomerListResponse> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.cursor !== undefined) params.set('cursor', options.cursor);
  const query = params.toString();
  const { payload, status } = await request(
    user,
    businessId,
    query ? `?${query}` : '',
  );

  if (
    !isRecord(payload) ||
    payload.success !== true ||
    !Array.isArray(payload.customers)
  ) {
    throw new CustomerApiError('The server returned invalid customer data.', status);
  }

  return {
    success: true,
    customers: payload.customers.map(customer => parseCustomer(customer, status)),
  };
}

export async function getCustomer(
  user: User,
  businessId: string,
  customerId: string,
): Promise<CustomerResponse> {
  const { payload, status } = await request(
    user,
    businessId,
    `/${encodeURIComponent(customerId)}`,
  );
  if (!isRecord(payload) || payload.success !== true) {
    throw new CustomerApiError('The server returned invalid customer data.', status);
  }
  return {
    success: true,
    customer: parseCustomer(payload.customer, status),
  };
}

export async function createCustomer(
  user: User,
  businessId: string,
  input: CustomerInput,
): Promise<CustomerResponse> {
  const { payload, status } = await request(user, businessId, '', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!isRecord(payload) || payload.success !== true) {
    throw new CustomerApiError('The server returned invalid customer data.', status);
  }
  return {
    success: true,
    customer: parseCustomer(payload.customer, status),
  };
}

export async function updateCustomer(
  user: User,
  businessId: string,
  customerId: string,
  input: CustomerUpdate,
): Promise<CustomerResponse> {
  const { payload, status } = await request(
    user,
    businessId,
    `/${encodeURIComponent(customerId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  if (!isRecord(payload) || payload.success !== true) {
    throw new CustomerApiError('The server returned invalid customer data.', status);
  }
  return {
    success: true,
    customer: parseCustomer(payload.customer, status),
  };
}

export async function archiveCustomer(
  user: User,
  businessId: string,
  customerId: string,
): Promise<CustomerArchiveResponse> {
  const { payload, status } = await request(
    user,
    businessId,
    `/${encodeURIComponent(customerId)}/archive`,
    { method: 'POST' },
  );
  if (!isRecord(payload) || payload.success !== true) {
    throw new CustomerApiError('The server returned invalid archive data.', status);
  }
  return { success: true };
}
