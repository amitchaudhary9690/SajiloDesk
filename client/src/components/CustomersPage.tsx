import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import {
  archiveCustomer,
  createCustomer,
  CustomerApiError,
  getCustomer,
  listCustomers,
  updateCustomer,
  listCustomerOrders,
  type Customer,
  type CustomerApiValidationIssue,
  type CustomerInput,
  type CustomerTimestamp,
  type CustomerUpdate,
  type CustomerOrderSummary,
} from '../lib/customer-api';
import type { Order } from '../lib/order-api';
import './CustomersPage.css';

interface CustomersPageProps {
  user: User;
  business: BusinessWithRole;
  onBack: () => void;
}

interface CustomerFormValues {
  name: string;
  phone: string;
  email: string;
}

interface CustomersListState {
  businessId: string;
  customers: Customer[];
  loading: boolean;
  loadingMore: boolean;
  error: string;
  nextCursor?: string;
}

interface CustomerFormProps {
  formId: string;
  initialCustomer?: Customer;
  title: string;
  submitLabel: string;
  saving: boolean;
  apiError: string;
  apiErrors: CustomerApiValidationIssue[];
  requireOneField?: boolean;
  onCancel?: () => void;
  onSubmit: (input: CustomerInput) => Promise<void>;
}

const CUSTOMER_PAGE_SIZE = 20;


function formatNprMinor(amountMinor: number): string {
  return `रु ${new Intl.NumberFormat('en-NP', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)}`;
}

interface CustomerOrderHistoryState {
  orders: Order[];
  summary: CustomerOrderSummary | null;
  nextCursor?: string;
  loading: boolean;
  loadingMore: boolean;
  error: string;
}

function getCustomerFormValues(customer?: Customer): CustomerFormValues {
  return {
    name: customer?.name ?? '',
    phone: customer?.phone ?? '',
    email: customer?.email ?? '',
  };
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof CustomerApiError) {
    const details = error.errors.map(issue => issue.message).filter(Boolean).join(' ');
    return details ? `${error.message} ${details}` : error.message;
  }
  return fallback;
}

function parseTimestampDate(value: CustomerTimestamp | undefined): Date | null {
  if (value === undefined) return null;
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  const timestamp = value as {
    _seconds?: number;
    _nanoseconds?: number;
    seconds?: number;
    nanoseconds?: number;
  };
  const seconds = timestamp._seconds ?? timestamp.seconds;
  const nanoseconds = timestamp._nanoseconds ?? timestamp.nanoseconds ?? 0;
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    typeof nanoseconds !== 'number' ||
    !Number.isFinite(nanoseconds)
  ) {
    return null;
  }

  const date = new Date(seconds * 1000 + nanoseconds / 1_000_000);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatCustomerDate(
  value: CustomerTimestamp | undefined,
  preferredLanguage: BusinessWithRole['preferredLanguage'],
): string {
  const date = parseTimestampDate(value);
  if (!date) return '—';

  return new Intl.DateTimeFormat(preferredLanguage === 'ne' ? 'ne-NP' : 'en-NP', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function isActiveCustomer(customer: Customer): boolean {
  return customer.archivedAt === null || customer.archivedAt === undefined;
}

function getCustomerFieldError(
  field: keyof CustomerFormValues,
  localErrors: Partial<CustomerFormValues>,
  apiErrors: CustomerApiValidationIssue[],
): string {
  return localErrors[field] ??
    apiErrors.find(issue => issue.field === field)?.message ??
    '';
}

function CustomerForm({
  formId,
  initialCustomer,
  title,
  submitLabel,
  saving,
  apiError,
  apiErrors,
  requireOneField = false,
  onCancel,
  onSubmit,
}: CustomerFormProps) {
  const [values, setValues] = useState<CustomerFormValues>(
    () => getCustomerFormValues(initialCustomer),
  );
  const [validationErrors, setValidationErrors] =
    useState<Partial<CustomerFormValues>>({});
  const [generalValidationError, setGeneralValidationError] = useState('');

  const updateValue = (field: keyof CustomerFormValues, value: string) => {
    setValues(current => ({ ...current, [field]: value }));
    setValidationErrors(current => ({ ...current, [field]: undefined }));
    setGeneralValidationError('');
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const errors: Partial<CustomerFormValues> = {};
    const trimmed = {
      name: values.name.trim(),
      phone: values.phone.trim(),
      email: values.email.trim(),
    };

    if (trimmed.name.length > 120) errors.name = 'Name must be 120 characters or fewer.';
    if (trimmed.phone.length > 20) errors.phone = 'Phone must be 20 characters or fewer.';
    if (trimmed.email.length > 254) errors.email = 'Email must be 254 characters or fewer.';
    if (
      trimmed.email &&
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed.email)
    ) {
      errors.email = 'Enter a valid email address.';
    }

    if (
      requireOneField &&
      !trimmed.name &&
      !trimmed.phone &&
      !trimmed.email
    ) {
      setGeneralValidationError('Enter at least one customer detail.');
    } else {
      setGeneralValidationError('');
    }

    setValidationErrors(errors);
    if (Object.keys(errors).length > 0 || (
      requireOneField &&
      !trimmed.name &&
      !trimmed.phone &&
      !trimmed.email
    )) {
      return;
    }

    const input: CustomerInput = requireOneField && !initialCustomer
      ? {
          ...(trimmed.name ? { name: trimmed.name } : {}),
          ...(trimmed.phone ? { phone: trimmed.phone } : {}),
          ...(trimmed.email ? { email: trimmed.email } : {}),
        }
      : trimmed;

    await onSubmit(input);
  };

  const nameError = getCustomerFieldError('name', validationErrors, apiErrors);
  const phoneError = getCustomerFieldError('phone', validationErrors, apiErrors);
  const emailError = getCustomerFieldError('email', validationErrors, apiErrors);

  return (
    <form className="customers-form" onSubmit={handleSubmit} noValidate>
      <h3>{title}</h3>
      {(generalValidationError || apiError) && (
        <div className="customers-alert customers-alert-error" role="alert">
          {generalValidationError || apiError}
        </div>
      )}
      <div className="customers-form-grid">
        <label className="customers-field" htmlFor={`${formId}-name`}>
          Name
          <input
            id={`${formId}-name`}
            autoComplete="name"
            value={values.name}
            maxLength={120}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? `${formId}-name-error` : undefined}
            onChange={event => updateValue('name', event.target.value)}
          />
          {nameError && (
            <span className="customers-field-error" id={`${formId}-name-error`}>
              {nameError}
            </span>
          )}
        </label>
        <label className="customers-field" htmlFor={`${formId}-phone`}>
          Phone
          <input
            id={`${formId}-phone`}
            autoComplete="tel"
            type="tel"
            value={values.phone}
            maxLength={20}
            aria-invalid={Boolean(phoneError)}
            aria-describedby={phoneError ? `${formId}-phone-error` : undefined}
            onChange={event => updateValue('phone', event.target.value)}
          />
          {phoneError && (
            <span className="customers-field-error" id={`${formId}-phone-error`}>
              {phoneError}
            </span>
          )}
        </label>
        <label className="customers-field customers-field-wide" htmlFor={`${formId}-email`}>
          Email
          <input
            id={`${formId}-email`}
            autoComplete="email"
            type="email"
            value={values.email}
            maxLength={254}
            aria-invalid={Boolean(emailError)}
            aria-describedby={emailError ? `${formId}-email-error` : undefined}
            onChange={event => updateValue('email', event.target.value)}
          />
          {emailError && (
            <span className="customers-field-error" id={`${formId}-email-error`}>
              {emailError}
            </span>
          )}
        </label>
      </div>
      {apiErrors.filter(issue => !['name', 'phone', 'email'].includes(issue.field)).length > 0 && (
        <ul className="customers-api-field-errors" aria-label="Additional validation errors">
          {apiErrors
            .filter(issue => !['name', 'phone', 'email'].includes(issue.field))
            .map((issue, index) => <li key={`${issue.field}-${index}`}>{issue.message}</li>)}
        </ul>
      )}
      <div className="customers-form-actions">
        <button
          className="customers-button customers-button-primary"
          disabled={saving}
          type="submit"
        >
          {saving ? 'Saving…' : submitLabel}
        </button>
        {onCancel && (
          <button
            className="customers-button"
            disabled={saving}
            onClick={onCancel}
            type="button"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

export default function CustomersPage({ user, business, onBack }: CustomersPageProps) {
  const [listState, setListState] = useState<CustomersListState>(() => ({
    businessId: business.businessId,
    customers: [],
    loading: true,
    loadingMore: false,
    error: '',
  }));
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [selectedBusinessId, setSelectedBusinessId] = useState<string | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState(false);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createSaving, setCreateSaving] = useState(false);
  const [updateSaving, setUpdateSaving] = useState(false);
  const [archiveSaving, setArchiveSaving] = useState(false);
  const [createError, setCreateError] = useState('');
  const [createErrors, setCreateErrors] = useState<CustomerApiValidationIssue[]>([]);

  const [detailError, setDetailError] = useState('');
  const [orderHistory, setOrderHistory] = useState<CustomerOrderHistoryState>({
    orders: [],
    summary: null,
    loading: false,
    loadingMore: false,
    error: '',
  });

  const [detailErrors, setDetailErrors] = useState<CustomerApiValidationIssue[]>([]);
  const [detailNotice, setDetailNotice] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const listRequestId = useRef(0);
  const detailRequestId = useRef(0);
  const loadMoreRequestId = useRef(0);
  const createRequestId = useRef(0);
  const updateRequestId = useRef(0);
  const archiveRequestId = useRef(0);
  const loadingMoreRequest = useRef(false);
  const businessGeneration = useRef({
    businessId: business.businessId,
    generation: 0,
  });

  useLayoutEffect(() => {
    const current = businessGeneration.current;
    if (current.businessId === business.businessId) return;

    businessGeneration.current = {
      businessId: business.businessId,
      generation: current.generation + 1,
    };
    listRequestId.current += 1;
    detailRequestId.current += 1;
    loadMoreRequestId.current += 1;
    createRequestId.current += 1;
    updateRequestId.current += 1;
    archiveRequestId.current += 1;
    loadingMoreRequest.current = false;
    setListState({
      businessId: business.businessId,
      customers: [],
      loading: true,
      loadingMore: false,
      error: '',
    });
    setSelectedCustomerId(null);
    setSelectedBusinessId(null);
    setSelectedCustomer(null);
    setOrderHistory({ orders: [], summary: null, loading: false, loadingMore: false, error: '' });
    setLoadingDetails(false);
    setEditingCustomer(false);
    setShowCreateForm(false);
    setCreateSaving(false);
    setUpdateSaving(false);
    setArchiveSaving(false);
    setCreateError('');
    setCreateErrors([]);
    setDetailError('');
    setDetailErrors([]);
    setDetailNotice('');
    setSuccessMessage('');
  }, [business.businessId]);

  const isCurrentBusinessRequest = useCallback(
    (businessId: string, generation: number) =>
      businessGeneration.current.businessId === businessId &&
      businessGeneration.current.generation === generation,
    [],
  );

  const canCreateOrUpdate =
    business.role === 'owner' ||
    business.role === 'admin' ||
    business.role === 'staff';
  const canArchive = business.role === 'owner' || business.role === 'admin';
  const currentList = listState.businessId === business.businessId
    ? listState
    : {
        businessId: business.businessId,
        customers: [],
        loading: true,
        loadingMore: false,
        error: '',
      };

  const reloadCustomers = useCallback(async () => {
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (!isCurrentBusinessRequest(businessId, generation)) return;

    const requestId = ++listRequestId.current;
    loadMoreRequestId.current += 1;
    detailRequestId.current += 1;
    loadingMoreRequest.current = false;
    setListState({
      businessId,
      customers: [],
      loading: true,
      loadingMore: false,
      error: '',
    });
    setSelectedCustomerId(null);
    setSelectedBusinessId(null);
    setSelectedCustomer(null);
    setLoadingDetails(false);
    setEditingCustomer(false);
    setDetailError('');
    setDetailErrors([]);
    setDetailNotice('');

    try {
      const response = await listCustomers(user, businessId, { limit: CUSTOMER_PAGE_SIZE });
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== listRequestId.current
      ) return;
      const activeCustomers = response.customers.filter(isActiveCustomer);
      setListState({
        businessId,
        customers: activeCustomers,
        loading: false,
        loadingMore: false,
        error: '',
        ...(response.customers.length === CUSTOMER_PAGE_SIZE
          ? { nextCursor: response.customers[response.customers.length - 1].customerId }
          : {}),
      });
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== listRequestId.current
      ) return;
      setListState({
        businessId,
        customers: [],
        loading: false,
        loadingMore: false,
        error: getErrorMessage(error, 'Unable to load customers.'),
      });
    }
  }, [business.businessId, isCurrentBusinessRequest, user]);

  useEffect(() => {
    void reloadCustomers();
    return () => {
      listRequestId.current += 1;
      detailRequestId.current += 1;
      loadMoreRequestId.current += 1;
      loadingMoreRequest.current = false;
    };
  }, [reloadCustomers]);

  const removeCustomerFromList = (customerId: string) => {
    setListState(current => {
      if (current.businessId !== business.businessId) return current;
      const customerIndex = current.customers.findIndex(
        customer => customer.customerId === customerId,
      );
      if (customerIndex < 0) return current;

      const isCursorCustomer = current.nextCursor === customerId;
      const nextCursor = isCursorCustomer
        ? current.customers[customerIndex - 1]?.customerId
        : current.nextCursor;

      return {
        ...current,
        customers: current.customers.filter(customer => customer.customerId !== customerId),
        ...(nextCursor ? { nextCursor } : { nextCursor: undefined }),
      };
    });
  };

  const loadMoreCustomers = async () => {
    const cursor = currentList.nextCursor;
    if (!cursor || currentList.loadingMore || loadingMoreRequest.current) return;
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (!isCurrentBusinessRequest(businessId, generation)) return;

    loadingMoreRequest.current = true;
    const loadRequestId = ++loadMoreRequestId.current;
    const requestId = listRequestId.current;
    setListState(current => current.businessId === businessId
      ? { ...current, loadingMore: true, error: '' }
      : current);

    try {
      const response = await listCustomers(user, businessId, {
        limit: CUSTOMER_PAGE_SIZE,
        cursor,
      });
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        loadRequestId !== loadMoreRequestId.current ||
        requestId !== listRequestId.current
      ) return;

      setListState(current => {
        if (current.businessId !== businessId) return current;
        const activeCustomers = response.customers.filter(isActiveCustomer);
        const seenIds = new Set(current.customers.map(customer => customer.customerId));
        const newCustomers = activeCustomers.filter(customer => !seenIds.has(customer.customerId));
        return {
          ...current,
          customers: [...current.customers, ...newCustomers],
          loadingMore: false,
          error: '',
          ...(response.customers.length === CUSTOMER_PAGE_SIZE
            ? { nextCursor: response.customers[response.customers.length - 1].customerId }
            : { nextCursor: undefined }),
        };
      });
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        loadRequestId !== loadMoreRequestId.current ||
        requestId !== listRequestId.current
      ) return;
      setListState(current => current.businessId === businessId
        ? {
            ...current,
            loadingMore: false,
            error: getErrorMessage(error, 'Unable to load more customers.'),
          }
        : current);
    } finally {
      if (
        isCurrentBusinessRequest(businessId, generation) &&
        loadRequestId === loadMoreRequestId.current
      ) {
        loadingMoreRequest.current = false;
      }
    }
  };

  const selectCustomer = async (customer: Customer) => {
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (!isCurrentBusinessRequest(businessId, generation)) return;

    const requestId = ++detailRequestId.current;
    setSelectedCustomerId(customer.customerId);
    setSelectedBusinessId(businessId);
    setSelectedCustomer(null);
    setOrderHistory({ orders: [], summary: null, loading: true, loadingMore: false, error: '' });
    setLoadingDetails(true);
    setEditingCustomer(false);
    setDetailError('');
    setDetailErrors([]);
    setDetailNotice('');

    try {
      const response = await getCustomer(user, businessId, customer.customerId);
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== detailRequestId.current
      ) return;
      if (!isActiveCustomer(response.customer)) {
        throw new CustomerApiError('Customer not found', 404);
      }
      setSelectedCustomer(response.customer);
      try {
        const ordersResponse = await listCustomerOrders(user, businessId, customer.customerId, { limit: 20 });
        if (!isCurrentBusinessRequest(businessId, generation) || requestId !== detailRequestId.current) return;
        setOrderHistory({ orders: ordersResponse.orders, summary: ordersResponse.summary, nextCursor: ordersResponse.nextCursor, loading: false, loadingMore: false, error: '' });
      } catch (orderError: unknown) {
        if (!isCurrentBusinessRequest(businessId, generation) || requestId !== detailRequestId.current) return;
        setOrderHistory({ orders: [], summary: null, nextCursor: undefined, loading: false, loadingMore: false, error: getErrorMessage(orderError, 'Unable to load order history.') });
      }
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== detailRequestId.current
      ) return;
      if (error instanceof CustomerApiError && error.status === 404) {
        removeCustomerFromList(customer.customerId);
        setDetailError('This customer is no longer available.');
      } else {
        setDetailError(getErrorMessage(error, 'Unable to load this customer.'));
      }
      setOrderHistory({ orders: [], summary: null, loading: false, loadingMore: false, error: '' });
    } finally {
      if (
        isCurrentBusinessRequest(businessId, generation) &&
        requestId === detailRequestId.current
      ) {
        setLoadingDetails(false);
      }
    }
  };

  const closeDetails = () => {
    detailRequestId.current += 1;
    setSelectedCustomerId(null);
    setSelectedBusinessId(null);
    setSelectedCustomer(null);
    setLoadingDetails(false);
    setEditingCustomer(false);
    setDetailError('');
    setDetailErrors([]);
    setDetailNotice('');
  };

  const submitCreate = async (input: CustomerInput) => {
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (!isCurrentBusinessRequest(businessId, generation)) return;

    const requestId = ++createRequestId.current;
    setCreateSaving(true);
    setCreateError('');
    setCreateErrors([]);
    setSuccessMessage('');
    try {
      await createCustomer(user, businessId, input);
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== createRequestId.current
      ) return;
      setShowCreateForm(false);
      setSuccessMessage('Customer created.');
      await reloadCustomers();
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== createRequestId.current
      ) return;
      setCreateError(getErrorMessage(error, 'Unable to create customer.'));
      setCreateErrors(error instanceof CustomerApiError ? error.errors : []);
    } finally {
      if (
        isCurrentBusinessRequest(businessId, generation) &&
        requestId === createRequestId.current
      ) {
        setCreateSaving(false);
      }
    }
  };

  const submitUpdate = async (input: CustomerUpdate) => {
    if (!selectedCustomerId) return;
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (
      selectedBusinessId !== businessId ||
      !isCurrentBusinessRequest(businessId, generation)
    ) return;

    const customerId = selectedCustomerId;
    const requestId = ++updateRequestId.current;
    setUpdateSaving(true);
    setDetailError('');
    setDetailErrors([]);
    setDetailNotice('');
    try {
      const response = await updateCustomer(
        user,
        businessId,
        customerId,
        input,
      );
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== updateRequestId.current
      ) return;
      if (!isActiveCustomer(response.customer)) {
        throw new CustomerApiError('Customer not found', 404);
      }
      setSelectedCustomer(response.customer);
      setListState(current => current.businessId === businessId
        ? {
            ...current,
            customers: current.customers.map(customer =>
              customer.customerId === response.customer.customerId
                ? response.customer
                : customer,
            ),
          }
        : current);
      setEditingCustomer(false);
      setDetailNotice('Customer updated.');
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== updateRequestId.current
      ) return;
      if (error instanceof CustomerApiError && error.status === 404) {
        removeCustomerFromList(customerId);
        setSelectedCustomer(null);
        setDetailError('This customer is no longer available.');
      } else {
        setDetailError(getErrorMessage(error, 'Unable to update customer.'));
        setDetailErrors(error instanceof CustomerApiError ? error.errors : []);
      }
    } finally {
      if (
        isCurrentBusinessRequest(businessId, generation) &&
        requestId === updateRequestId.current
      ) {
        setUpdateSaving(false);
      }
    }
  };

  const handleArchive = async () => {
    if (!selectedCustomer || !canArchive || archiveSaving) return;
    const businessId = business.businessId;
    const generation = businessGeneration.current.generation;
    if (
      selectedBusinessId !== businessId ||
      !isCurrentBusinessRequest(businessId, generation)
    ) return;

    const customerId = selectedCustomer.customerId;
    const customerName = selectedCustomer.name?.trim() || 'this customer';
    if (!window.confirm(`Archive ${customerName}? It will be removed from the active customer list.`)) {
      return;
    }

    const requestId = ++archiveRequestId.current;
    setArchiveSaving(true);
    setDetailError('');
    setDetailNotice('');
    try {
      await archiveCustomer(user, businessId, customerId);
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== archiveRequestId.current
      ) return;
      removeCustomerFromList(customerId);
      setSelectedCustomerId(null);
      setSelectedBusinessId(null);
      setSelectedCustomer(null);
      setEditingCustomer(false);
      setSuccessMessage('Customer archived.');
    } catch (error: unknown) {
      if (
        !isCurrentBusinessRequest(businessId, generation) ||
        requestId !== archiveRequestId.current
      ) return;
      if (error instanceof CustomerApiError && error.status === 404) {
        removeCustomerFromList(customerId);
        setSelectedCustomer(null);
        setDetailError('This customer is no longer available.');
      } else {
        setDetailError(getErrorMessage(error, 'Unable to archive customer.'));
      }
    } finally {
      if (
        isCurrentBusinessRequest(businessId, generation) &&
        requestId === archiveRequestId.current
      ) {
        setArchiveSaving(false);
      }
    }
  };

  return (
    <section className="customers-page" aria-labelledby="customers-heading">
      <header className="customers-header">
        <div>
          <button className="customers-back-button" onClick={onBack} type="button">
            ← Businesses
          </button>
          <p className="customers-business-name">{business.name}</p>
          <h2 id="customers-heading">Customers</h2>
          <p className="customers-role">Your role: <strong>{business.role}</strong></p>
        </div>
        {canCreateOrUpdate && (
          <button
            className="customers-button customers-button-primary"
            onClick={() => {
              setShowCreateForm(current => !current);
              setCreateError('');
              setCreateErrors([]);
            }}
            type="button"
          >
            {showCreateForm ? 'Close form' : 'Add customer'}
          </button>
        )}
      </header>

      {successMessage && (
        <div className="customers-alert customers-alert-success" role="status">
          {successMessage}
        </div>
      )}

      {showCreateForm && canCreateOrUpdate && (
        <CustomerForm
          key={`create-${business.businessId}`}
          formId="customers-create"
          title="Add customer"
          submitLabel="Create customer"
          saving={createSaving}
          apiError={createError}
          apiErrors={createErrors}
          requireOneField
          onCancel={() => {
            setShowCreateForm(false);
            setCreateError('');
            setCreateErrors([]);
          }}
          onSubmit={submitCreate}
        />
      )}

      {currentList.error && (
        <div className="customers-alert customers-alert-error" role="alert">
          <span>{currentList.error}</span>
          <button
            className="customers-button"
            disabled={currentList.loading}
            onClick={() => void reloadCustomers()}
            type="button"
          >
            Retry
          </button>
        </div>
      )}

      <div className="customers-layout">
        <section className="customers-list-panel" aria-label="Customer list">
          <div className="customers-panel-heading">
            <div>
              <h3>Customer list</h3>
              <p>{currentList.customers.length} loaded</p>
            </div>
          </div>

          {currentList.loading ? (
            <div className="customers-state" role="status">Loading customers…</div>
          ) : currentList.customers.length === 0 ? (
            <div className="customers-state">
              <h4>No active customers</h4>
              <p>Customers you add will appear here.</p>
            </div>
          ) : (
            <>
              <div className="customers-table-wrap">
                <table className="customers-table">
                  <thead>
                    <tr>
                      <th scope="col">Name</th>
                      <th scope="col">Phone</th>
                      <th scope="col">Email</th>
                      <th scope="col">Created</th>
                      <th scope="col"><span className="customers-visually-hidden">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {currentList.customers.map(customer => (
                      <tr
                        className={
                          selectedBusinessId === business.businessId &&
                          selectedCustomerId === customer.customerId
                            ? 'customers-row-selected'
                            : ''
                        }
                        key={customer.customerId}
                      >
                        <td>{customer.name?.trim() || '—'}</td>
                        <td>{customer.phone?.trim() || '—'}</td>
                        <td>{customer.email?.trim() || '—'}</td>
                        <td>{formatCustomerDate(customer.createdAt, business.preferredLanguage)}</td>
                        <td>
                          <button
                            className="customers-button customers-button-small"
                            disabled={
                              loadingDetails &&
                              selectedBusinessId === business.businessId &&
                              selectedCustomerId === customer.customerId
                            }
                            onClick={() => void selectCustomer(customer)}
                            type="button"
                          >
                            {loadingDetails &&
                            selectedBusinessId === business.businessId &&
                            selectedCustomerId === customer.customerId
                              ? 'Loading…'
                              : 'View'}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {currentList.nextCursor && (
                <div className="customers-load-more">
                  <button
                    className="customers-button"
                    disabled={currentList.loadingMore}
                    onClick={() => void loadMoreCustomers()}
                    type="button"
                  >
                    {currentList.loadingMore ? 'Loading…' : 'Load More'}
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        {selectedCustomerId && selectedBusinessId === business.businessId && (
          <aside className="customers-detail-panel" aria-labelledby="customers-detail-heading">
            <div className="customers-panel-heading">
              <h3 id="customers-detail-heading">Customer details</h3>
              <button
                aria-label="Close customer details"
                className="customers-close-button"
                onClick={closeDetails}
                type="button"
              >
                ×
              </button>
            </div>

            {loadingDetails ? (
              <div className="customers-state" role="status">Loading customer…</div>
            ) : detailError && !selectedCustomer ? (
              <div className="customers-detail-content">
                <div className="customers-alert customers-alert-error" role="alert">
                  {detailError}
                </div>
                <button className="customers-button" onClick={closeDetails} type="button">
                  Close
                </button>
              </div>
            ) : selectedCustomer ? (
              <div className="customers-detail-content">
                {detailNotice && (
                  <div className="customers-alert customers-alert-success" role="status">
                    {detailNotice}
                  </div>
                )}
                {detailError && (
                  <div className="customers-alert customers-alert-error" role="alert">
                    {detailError}
                  </div>
                )}
                {editingCustomer && canCreateOrUpdate ? (
                  <CustomerForm
                    key={`edit-${selectedCustomer.customerId}`}
                    formId="customers-edit"
                    initialCustomer={selectedCustomer}
                    title="Edit customer"
                    submitLabel="Save changes"
                    saving={updateSaving}
                    apiError={detailError}
                    apiErrors={detailErrors}
                    requireOneField
                    onCancel={() => {
                      setEditingCustomer(false);
                      setDetailError('');
                      setDetailErrors([]);
                    }}
                    onSubmit={submitUpdate}
                  />
                ) : (
                  <>
                    <dl className="customers-detail-list">
                      <div>
                        <dt>Name</dt>
                        <dd>{selectedCustomer.name?.trim() || '—'}</dd>
                      </div>
                      <div>
                        <dt>Phone</dt>
                        <dd>{selectedCustomer.phone?.trim() || '—'}</dd>
                      </div>
                      <div>
                        <dt>Email</dt>
                        <dd>{selectedCustomer.email?.trim() || '—'}</dd>
                      </div>
                      <div>
                        <dt>Created</dt>
                        <dd>{formatCustomerDate(selectedCustomer.createdAt, business.preferredLanguage)}</dd>
                      </div>
                    </dl>

                    <div className="customers-order-history-section" style={{ marginTop: '20px', borderTop: '1px solid var(--border)', paddingTop: '16px' }}>
                      <h4 style={{ margin: '0 0 12px' }}>Order History</h4>
                      {orderHistory.loading ? (
                        <div className="customers-state" role="status">Loading order history…</div>
                      ) : orderHistory.error ? (
                        <div className="customers-alert customers-alert-error" role="alert">{orderHistory.error}</div>
                      ) : orderHistory.summary ? (
                        <>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', marginBottom: '12px', fontSize: '13px' }}>
                            <div style={{ background: 'var(--social-bg)', padding: '8px', borderRadius: '4px' }}>
                              <div style={{ color: 'var(--muted)' }}>Total Orders</div>
                              <div style={{ fontWeight: 'bold' }}>{orderHistory.summary.totalOrders}</div>
                            </div>
                            <div style={{ background: 'var(--social-bg)', padding: '8px', borderRadius: '4px' }}>
                              <div style={{ color: 'var(--muted)' }}>Fulfilled</div>
                              <div style={{ fontWeight: 'bold' }}>{orderHistory.summary.fulfilledOrders}</div>
                            </div>
                            <div style={{ background: 'var(--social-bg)', padding: '8px', borderRadius: '4px' }}>
                              <div style={{ color: 'var(--muted)' }}>Fulfilled Spending</div>
                              <div style={{ fontWeight: 'bold' }}>{formatNprMinor(orderHistory.summary.fulfilledSpendingMinor)}</div>
                            </div>
                          </div>
                          {orderHistory.orders.length === 0 ? (
                            <p style={{ color: 'var(--muted)', fontSize: '13px' }}>No linked orders found.</p>
                          ) : (
                            <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                              {orderHistory.orders.map(order => (
                                <li key={order.orderId} style={{ background: 'var(--social-bg)', padding: '8px 12px', borderRadius: '4px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '13px' }}>
                                  <div>
                                    <div style={{ fontWeight: '500' }}>Order #{order.orderId.slice(0, 8)} · <span style={{ textTransform: 'capitalize' }}>{order.status}</span></div>
                                    <div style={{ color: 'var(--muted)', fontSize: '12px' }}>{new Date(order.createdAt).toLocaleDateString()}</div>
                                  </div>
                                  <div style={{ fontWeight: 'bold' }}>{formatNprMinor(order.totalMinor)}</div>
                                </li>
                              ))}
                            </ul>
                          )}
                          {orderHistory.nextCursor && (
                            <button
                              className="customers-button"
                              disabled={orderHistory.loadingMore}
                              onClick={async () => {
                                setOrderHistory(curr => ({ ...curr, loadingMore: true }));
                                try {
                                  const res = await listCustomerOrders(user, business.businessId, selectedCustomer.customerId, { limit: 20, cursor: orderHistory.nextCursor });
                                  setOrderHistory(curr => ({
                                    ...curr,
                                    orders: [...curr.orders, ...res.orders],
                                    nextCursor: res.nextCursor,
                                    loadingMore: false,
                                  }));
                                } catch {
                                  setOrderHistory(curr => ({ ...curr, loadingMore: false, error: 'Unable to load more orders.' }));
                                }
                              }}
                              type="button"
                              style={{ width: '100%' }}
                            >
                              {orderHistory.loadingMore ? 'Loading…' : 'Load More'}
                            </button>
                          )}
                        </>
                      ) : null}
                    </div>
                    <div className="customers-detail-actions">
                      {canCreateOrUpdate && (
                        <button
                          className="customers-button"
                          onClick={() => {
                            setEditingCustomer(true);
                            setDetailError('');
                            setDetailErrors([]);
                            setDetailNotice('');
                          }}
                          type="button"
                        >
                          Edit
                        </button>
                      )}
                      {canArchive && (
                        <button
                          className="customers-button customers-button-danger"
                          disabled={archiveSaving}
                          onClick={() => void handleArchive()}
                          type="button"
                        >
                          {archiveSaving ? 'Archiving…' : 'Archive'}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </aside>
        )}
      </div>
    </section>
  );
}
