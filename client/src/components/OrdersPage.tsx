import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import {
  cancelOrder,
  confirmOrder,
  createQuote,
  fulfillOrder,
  getOrder,
  listOrders,
  OrderApiError,
  type CreateOrderQuoteInput,
  type Order,
  type OrderStatus,
} from '../lib/order-api';
import { listProducts, type Product } from '../lib/product-api';
import { listCustomers, type Customer } from '../lib/customer-api';
import './OrdersPage.css';

interface OrdersPageProps {
  user: User;
  business: BusinessWithRole;
  onBack: () => void;
}

type OrderFilter = 'all' | OrderStatus;
type QuoteAttempt = {
  fingerprint: string;
  idempotencyKey: string;
};

const ORDER_FILTERS: Array<{ value: OrderFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'pending_confirmation', label: 'Quotes' },
  { value: 'reserved', label: 'Reserved' },
  { value: 'fulfilled', label: 'Fulfilled' },
  { value: 'cancelled', label: 'Cancelled' },
];

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function statusLabel(status: OrderStatus): string {
  switch (status) {
    case 'pending_confirmation':
      return 'Quote · not reserved';
    case 'reserved':
      return 'Reserved';
    case 'cancelled':
      return 'Cancelled';
    case 'fulfilled':
      return 'Fulfilled';
  }
}

function formatNprMinor(amountMinor: number): string {
  return `रु ${new Intl.NumberFormat('en-NP', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)}`;
}

function formatNpr(amount: number): string {
  return `रु ${new Intl.NumberFormat('en-NP', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)}`;
}

function formatDate(value: string, preferredLanguage: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const locale = preferredLanguage === 'en' ? 'en-NP' : 'ne-NP';
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function makeIdempotencyKey(): string {
  if (!globalThis.crypto?.randomUUID) {
    throw new Error('This browser cannot safely generate request identifiers.');
  }
  return globalThis.crypto.randomUUID();
}

function orderFingerprint(input: CreateOrderQuoteInput): string {
  return JSON.stringify({
    items: [...input.items].sort((left, right) =>
      left.productId.localeCompare(right.productId),
    ),
    customer: input.customer ?? null,
  });
}

const MAX_CUSTOMER_PAGE_SIZE = 50;

export default function OrdersPage({ user, business, onBack }: OrdersPageProps) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [pageError, setPageError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [filter, setFilter] = useState<OrderFilter>('all');
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [detailsError, setDetailsError] = useState('');
  const [quoteComposerOpen, setQuoteComposerOpen] = useState(false);
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingProducts, setLoadingProducts] = useState(false);
  const [productError, setProductError] = useState('');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [customerName, setCustomerName] = useState('');
  const [customerContact, setCustomerContact] = useState('');
  const [customerId, setCustomerId] = useState<string | undefined>(undefined);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loadingCustomers, setLoadingCustomers] = useState(false);
  const [customerCursor, setCustomerCursor] = useState<string | null>(null);
  const [customerError, setCustomerError] = useState('');
  const [hasMoreCustomers, setHasMoreCustomers] = useState(true);
  const customerRequestId = useRef(0);
  const [quoteError, setQuoteError] = useState('');
  const [quoteNotice, setQuoteNotice] = useState('');
  const [quoteValidationIssues, setQuoteValidationIssues] = useState<
    Array<{ field: string; message: string }>
  >([]);
  const [savingQuote, setSavingQuote] = useState(false);
  const [actionError, setActionError] = useState('');
  const [activeActionOrderId, setActiveActionOrderId] = useState<string | null>(null);
  const [staleQuoteIds, setStaleQuoteIds] = useState<Set<string>>(() => new Set());
  const quoteAttempt = useRef<QuoteAttempt | null>(null);
  const confirmationKeys = useRef(new Map<string, string>());
  const detailRequestId = useRef(0);

  const canCreateOrFulfill = business.role !== 'viewer';
  const canCancel = business.role === 'owner' || business.role === 'admin';

  const refreshOrders = useCallback(async () => {
    setLoadingOrders(true);
    setPageError('');
    try {
      const loadedOrders = await listOrders(user, business.businessId);
      setOrders(loadedOrders);
      setSelectedOrder((current) => current
        ? loadedOrders.find((order) => order.orderId === current.orderId) ?? current
        : current);
    } catch (error: unknown) {
      setPageError(getErrorMessage(error, 'Unable to load orders.'));
    } finally {
      setLoadingOrders(false);
    }
  }, [business.businessId, user]);

  useEffect(() => {
    let active = true;
    listOrders(user, business.businessId)
      .then((loadedOrders) => {
        if (active) {
          setOrders(loadedOrders);
          setPageError('');
        }
      })
      .catch((error: unknown) => {
        if (active) setPageError(getErrorMessage(error, 'Unable to load orders.'));
      })
      .finally(() => {
        if (active) setLoadingOrders(false);
      });

    return () => {
      active = false;
      detailRequestId.current += 1;
    };
  }, [business.businessId, user]);

  const filteredOrders = useMemo(
    () => filter === 'all'
      ? orders
      : orders.filter((order) => order.status === filter),
    [filter, orders],
  );

  useEffect(() => {
    customerRequestId.current += 1;
  }, [business.businessId]);

  const refreshProducts = useCallback(async (): Promise<{
    products: Product[] | null;
    error: string | null;
  }> => {
    setLoadingProducts(true);
    setProductError('');
    try {
      const loadedProducts = await listProducts(user, business.businessId);
      setProducts(loadedProducts);
      return { products: loadedProducts, error: null };
    } catch (error: unknown) {
      const message = getErrorMessage(error, 'Unable to load products.');
      setProductError(message);
      return { products: null, error: message };
    } finally {
      setLoadingProducts(false);
    }
  }, [business.businessId, user]);

  const updateOrder = (order: Order) => {
    setOrders((current) => [
      order,
      ...current.filter((existing) => existing.orderId !== order.orderId),
    ]);
    setSelectedOrder(order);
    setSelectedOrderId(order.orderId);
  };

  const selectOrder = async (order: Order) => {
    const requestId = ++detailRequestId.current;
    setSelectedOrder(order);
    setSelectedOrderId(order.orderId);
    setDetailsError('');
    setLoadingDetails(true);
    try {
      const latestOrder = await getOrder(user, business.businessId, order.orderId);
      if (detailRequestId.current === requestId) {
        setSelectedOrder(latestOrder);
        setOrders((current) => current.map((item) =>
          item.orderId === latestOrder.orderId ? latestOrder : item,
        ));
      }
    } catch (error: unknown) {
      if (detailRequestId.current === requestId) {
        setDetailsError(getErrorMessage(error, 'Unable to load this order.'));
      }
    } finally {
      if (detailRequestId.current === requestId) setLoadingDetails(false);
    }
  };

  const openQuoteComposer = async (sourceOrder?: Order) => {
    const requestId = ++customerRequestId.current;
    setQuoteComposerOpen(true);
    setQuoteError('');
    setQuoteNotice('');
    setQuoteValidationIssues([]);
    setProductError('');
    setSuccessMessage('');
    setCustomerError('');
    setCustomers([]);
    setCustomerCursor(null);
    setHasMoreCustomers(true);
    setCustomerId(undefined);
    setQuantities(sourceOrder
      ? Object.fromEntries(sourceOrder.items.map((item) => [item.productId, String(item.quantity)]))
      : {});
    const preservedName = customerName;
    const preservedContact = customerContact;
    setCustomerName(sourceOrder?.customer?.name ?? preservedName);
    setCustomerContact(sourceOrder?.customer?.contact ?? preservedContact);
    quoteAttempt.current = null;
    const [productsResult, customersResult] = await Promise.all([
      refreshProducts(),
      (async () => {
        setLoadingCustomers(true);
        setCustomerError('');
        try {
          const response = await listCustomers(user, business.businessId, {
            limit: MAX_CUSTOMER_PAGE_SIZE,
          });
          if (customerRequestId.current !== requestId) return { customers: null, error: null };
          setCustomers(response.customers);
          setCustomerCursor(response.customers.length === MAX_CUSTOMER_PAGE_SIZE ? response.customers[response.customers.length - 1].customerId : null);
          setHasMoreCustomers(response.customers.length === MAX_CUSTOMER_PAGE_SIZE);
          return { customers: response.customers, error: null };
        } catch (error: unknown) {
          if (customerRequestId.current !== requestId) return { customers: null, error: null };
          const message = getErrorMessage(error, 'Unable to load customers.');
          setCustomerError(message);
          return { customers: null, error: message };
        } finally {
          if (customerRequestId.current === requestId) setLoadingCustomers(false);
        }
      })(),
    ]);
    if (customerRequestId.current !== requestId) return;
    if (productsResult.error) {
      setQuoteError(productsResult.error);
    } else if (sourceOrder && productsResult.products) {
      const activeProductIds = new Set(
        productsResult.products.filter((product) => product.isActive)
          .map((product) => product.productId),
      );
      const unavailableItems = sourceOrder.items.filter(
        (item) => !activeProductIds.has(item.productId),
      );
      if (unavailableItems.length > 0) {
        setQuoteNotice(
          `These items are no longer active and were not preselected: ${unavailableItems.map((item) => item.productName).join(', ')}. Review the current products before creating a new quote.`,
        );
      }
    }
    if (customersResult.error) {
      setCustomerName(preservedName);
      setCustomerContact(preservedContact);
    }
  };

  const closeQuoteComposer = () => {
    setQuoteComposerOpen(false);
    setQuoteError('');
    setQuoteNotice('');
    setQuoteValidationIssues([]);
    setProductError('');
    setCustomerError('');
    setCustomers([]);
    setCustomerCursor(null);
    setHasMoreCustomers(true);
    setCustomerId(undefined);
    customerRequestId.current += 1;
    quoteAttempt.current = null;
  };

  const loadMoreCustomers = async () => {
    if (loadingCustomers || !hasMoreCustomers || !customerCursor) return;
    setLoadingCustomers(true);
    try {
      const response = await listCustomers(user, business.businessId, {
        limit: MAX_CUSTOMER_PAGE_SIZE,
        cursor: customerCursor,
      });
      setCustomers((current) => [...current, ...response.customers]);
      setCustomerCursor(response.customers.length === MAX_CUSTOMER_PAGE_SIZE ? response.customers[response.customers.length - 1].customerId : null);
      setHasMoreCustomers(response.customers.length === MAX_CUSTOMER_PAGE_SIZE);
    } catch (error: unknown) {
      setCustomerError(getErrorMessage(error, 'Unable to load customers.'));
    } finally {
      setLoadingCustomers(false);
    }
  };

  const submitQuote = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setQuoteError('');
    setQuoteValidationIssues([]);

    const items: CreateOrderQuoteInput['items'] = [];
    for (const product of products) {
      const rawQuantity = quantities[product.productId] ?? '';
      if (!rawQuantity.trim()) continue;
      const quantity = Number(rawQuantity);
      const available = product.stockQuantity - product.reservedQuantity;
      if (!Number.isSafeInteger(quantity) || quantity < 0) {
        setQuoteError(`Enter a whole-number quantity for ${product.name}.`);
        return;
      }
      if (quantity > available) {
        setQuoteError(
          `${product.name} has ${available} ${product.unit} available. Refresh products before continuing.`,
        );
        return;
      }
      if (quantity > 0) items.push({ productId: product.productId, quantity });
    }

    if (items.length === 0) {
      setQuoteError('Choose at least one product and enter a quantity.');
      return;
    }

    const name = customerName.trim();
    const contact = customerContact.trim();

    if (customerId && !selectedCustomer) {
      setQuoteError('The selected customer is no longer available. Please choose another or enter manually.');
      return;
    }
    const customer = name || contact
      ? {
          ...(name ? { name } : {}),
          ...(contact ? { contact } : {}),
        }
      : undefined;
    const input: CreateOrderQuoteInput = {
      items,
      ...(customer ? { customer } : {}),
      ...(customerId && !customer ? { customerId } : {}),
    };
    const fingerprint = orderFingerprint(input);

    try {
      if (!quoteAttempt.current || quoteAttempt.current.fingerprint !== fingerprint) {
        quoteAttempt.current = {
          fingerprint,
          idempotencyKey: makeIdempotencyKey(),
        };
      }

      setSavingQuote(true);
      setActionError('');
      const order = await createQuote(
        user,
        business.businessId,
        input,
        quoteAttempt.current.idempotencyKey,
      );
      quoteAttempt.current = null;
      updateOrder(order);
      setStaleQuoteIds((current) => {
        const next = new Set(current);
        next.delete(order.orderId);
        return next;
      });
      setSuccessMessage('Quote created. Inventory has not been reserved.');
      setQuoteComposerOpen(false);
      setQuantities({});
      setCustomerName('');
      setCustomerContact('');
      setCustomerId(undefined);
    } catch (error: unknown) {
      const message = getErrorMessage(error, 'Unable to create the quote.');
      setQuoteError(message);
      if (error instanceof OrderApiError) {
        setQuoteValidationIssues(error.errors);
      }
      if (error instanceof OrderApiError && error.status === 409) {
        const refreshResult = await refreshProducts();
        if (refreshResult.error) {
          setQuoteError(`${message} Product refresh failed: ${refreshResult.error}`);
        }
      }
    } finally {
      setSavingQuote(false);
    }
  };

  const reserveOrder = async (order: Order) => {
    const confirmed = window.confirm(
      'Reserve stock on behalf of the business? This records your business action and does not verify customer consent.',
    );
    if (!confirmed) return;

    setActiveActionOrderId(order.orderId);
    setActionError('');
    setSuccessMessage('');
    try {
      let idempotencyKey = confirmationKeys.current.get(order.orderId);
      if (!idempotencyKey) {
        idempotencyKey = makeIdempotencyKey();
        confirmationKeys.current.set(order.orderId, idempotencyKey);
      }
      const updated = await confirmOrder(
        user,
        business.businessId,
        order.orderId,
        idempotencyKey,
      );
      confirmationKeys.current.delete(order.orderId);
      setStaleQuoteIds((current) => {
        const next = new Set(current);
        next.delete(order.orderId);
        return next;
      });
      updateOrder(updated);
      setSuccessMessage('Stock reserved for this order on behalf of the business.');
    } catch (error: unknown) {
      const message = getErrorMessage(error, 'Unable to reserve stock.');
      if (error instanceof OrderApiError && error.status === 409) {
        setStaleQuoteIds((current) => new Set(current).add(order.orderId));
        setActionError(
          `${message} This quote must be recreated before stock can be reserved.`,
        );
        const refreshResult = await refreshProducts();
        if (refreshResult.error) {
          setActionError((current) =>
            `${current} Product refresh failed: ${refreshResult.error}`,
          );
        }
      } else {
        setActionError(message);
      }
    } finally {
      setActiveActionOrderId(null);
    }
  };

  const cancelSelectedOrder = async (order: Order) => {
    const confirmed = window.confirm(
      `Cancel this ${order.status === 'pending_confirmation' ? 'quote' : 'reserved order'}?`,
    );
    if (!confirmed) return;

    setActiveActionOrderId(order.orderId);
    setActionError('');
    setSuccessMessage('');
    try {
      const updated = await cancelOrder(user, business.businessId, order.orderId);
      updateOrder(updated);
      setSuccessMessage('Order cancelled.');
    } catch (error: unknown) {
      setActionError(getErrorMessage(error, 'Unable to cancel this order.'));
    } finally {
      setActiveActionOrderId(null);
    }
  };

  const fulfillSelectedOrder = async (order: Order) => {
    if (!window.confirm('Fulfill this order and deduct the reserved stock?')) return;

    setActiveActionOrderId(order.orderId);
    setActionError('');
    setSuccessMessage('');
    try {
      const updated = await fulfillOrder(user, business.businessId, order.orderId);
      updateOrder(updated);
      setSuccessMessage('Order fulfilled and stock deducted.');
    } catch (error: unknown) {
      setActionError(getErrorMessage(error, 'Unable to fulfill this order.'));
    } finally {
      setActiveActionOrderId(null);
    }
  };

  const selectedCustomer = customers.find((c) => c.customerId === customerId);
  const selectedOrderIsStale = selectedOrder !== null &&
    staleQuoteIds.has(selectedOrder.orderId);
  const quotePreviewTotal = products.reduce((total, product) => {
    if (!product.isActive) return total;
    const quantity = Number(quantities[product.productId] ?? 0);
    return Number.isSafeInteger(quantity) && quantity > 0
      ? total + product.price * quantity
      : total;
  }, 0);

  return (
    <section className="orders-page" aria-labelledby="orders-heading">
      <header className="orders-header">
        <div>
          <button className="orders-back-button" onClick={onBack} type="button">
            ← Businesses
          </button>
          <p className="orders-business-name">{business.name}</p>
          <h2 id="orders-heading">Orders</h2>
          <p className="orders-role">Your role: <strong>{business.role}</strong></p>
        </div>
        {canCreateOrFulfill && (
          <button
            className="orders-button orders-button-primary"
            onClick={() => void openQuoteComposer()}
            type="button"
          >
            Create quote
          </button>
        )}
      </header>

      <p className="orders-list-note">
        Orders are limited to the latest 100. Status filters apply to this list only.
      </p>

      {successMessage && (
        <div className="orders-alert orders-alert-success" role="status">
          {successMessage}
        </div>
      )}
      {pageError && (
        <div className="orders-alert orders-alert-error" role="alert">
          <span>{pageError}</span>
          <button
            className="orders-button"
            disabled={loadingOrders}
            onClick={() => void refreshOrders()}
            type="button"
          >
            Retry
          </button>
        </div>
      )}
      {actionError && (
        <div className="orders-alert orders-alert-error" role="alert">
          {actionError}
        </div>
      )}

      {quoteComposerOpen && (
        <form className="orders-quote-composer" onSubmit={(event) => void submitQuote(event)}>
          <div className="orders-quote-heading">
            <div>
              <h3>Create an order quote</h3>
              <p>Prices and totals are verified by the server when this quote is created.</p>
            </div>
            <button
              className="orders-button"
              disabled={savingQuote}
              onClick={closeQuoteComposer}
              type="button"
            >
              Close
            </button>
          </div>

          <div className="orders-quote-notice" role="note">
            Quote only — inventory has not been reserved.
          </div>

          {quoteError && (
            <div className="orders-alert orders-alert-error" role="alert">
              <div>
                <p>{quoteError}</p>
                {quoteValidationIssues.map((issue, index) => (
                  <p key={`${issue.field}-${index}`}>{issue.field}: {issue.message}</p>
                ))}
              </div>
            </div>
          )}
          {quoteNotice && (
            <div className="orders-quote-warning" role="note">
              {quoteNotice}
            </div>
          )}

          {productError && (
            <div className="orders-alert orders-alert-error" role="alert">
              <span>{productError}</span>
              <button
                className="orders-button"
                disabled={loadingProducts}
                onClick={() => void refreshProducts().then((result) => {
                  if (result.error) setQuoteError(result.error);
                })}
                type="button"
              >
                Retry products
              </button>
            </div>
          )}

          {loadingProducts ? (
            <div className="orders-state" role="status">Loading products…</div>
          ) : products.filter((product) => product.isActive).length === 0 ? (
            <div className="orders-state">
              <h4>No active products</h4>
              <p>Activate a product before creating a quote.</p>
            </div>
          ) : (
            <div className="orders-product-list">
              {products.filter((product) => product.isActive).map((product) => {
                const available = product.stockQuantity - product.reservedQuantity;
                const quantity = Number(quantities[product.productId] ?? 0);
                const previewLineTotal = Number.isSafeInteger(quantity) && quantity > 0
                  ? product.price * quantity
                  : 0;
                return (
                  <div className="orders-product-row" key={product.productId}>
                    <div className="orders-product-description">
                      <strong dir="auto">{product.name}</strong>
                      {product.sku && <span>SKU: {product.sku}</span>}
                      <span>{formatNpr(product.price)} / {product.unit}</span>
                      <span>
                        Available now: {available} {product.unit}
                      </span>
                    </div>
                    <label className="orders-quantity-field">
                      <span>Quantity</span>
                      <input
                        aria-label={`Quantity for ${product.name}`}
                        type="number"
                        min="0"
                        max={available}
                        step="1"
                        value={quantities[product.productId] ?? ''}
                        onChange={(event) => {
                          setQuantities((current) => ({
                            ...current,
                            [product.productId]: event.target.value,
                          }));
                          setQuoteError('');
                          setQuoteValidationIssues([]);
                        }}
                      />
                    </label>
                    <span className="orders-line-preview">
                      Estimate: {formatNpr(previewLineTotal)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {customers.length > 0 && (
            <div className="orders-customer-selector">
              <label>
                Or select existing customer
                <select
                  value={customerId ?? ''}
                  onChange={(event) => {
                    setCustomerId(event.target.value || undefined);
                    setQuoteError('');
                    setQuoteValidationIssues([]);
                  }}
                  disabled={savingQuote}
                >
                  <option value="">-- Select a customer --</option>
                  {customers.map((cust) => (
                    <option key={cust.customerId} value={cust.customerId}>
                      {cust.name ?? 'Unnamed'} {cust.phone ? `(${cust.phone})` : ''}{" "}
                      {cust.email ? `<${cust.email}>` : ''}
                    </option>
                  ))}
                </select>
              </label>
              {hasMoreCustomers && (
                <button className="orders-button" type="button" onClick={loadMoreCustomers} disabled={loadingCustomers}>
                  {loadingCustomers ? 'Loading...' : 'Load more customers'}
                </button>
              )}
              {customerError && (
                <div className="orders-quote-warning" role="alert">{customerError}</div>
              )}
            </div>
          )}

          <div className="orders-customer-fields">
            <label>
              Customer name <span className="orders-optional">(optional)</span>
              <input
                autoComplete="name"
                dir="auto"
                maxLength={120}
                value={customerName}
                onChange={(event) => {
                  setCustomerName(event.target.value);
                  setQuoteError('');
                  setQuoteValidationIssues([]);
                }}
              />
            </label>
            <label>
              Customer contact <span className="orders-optional">(optional)</span>
              <input
                autoComplete="tel"
                dir="auto"
                maxLength={120}
                value={customerContact}
                onChange={(event) => {
                  setCustomerContact(event.target.value);
                  setQuoteError('');
                  setQuoteValidationIssues([]);
                }}
              />
            </label>
          </div>

          <div className="orders-quote-footer">
            <div>
              <p>Displayed prices are estimates; the saved quote returned by the backend is authoritative.</p>
              <strong className="orders-quote-total">
                Estimated total (preview only): {formatNpr(quotePreviewTotal)}
              </strong>
            </div>
            <div className="orders-form-actions">
              <button
                className="orders-button orders-button-primary"
                disabled={savingQuote || loadingProducts || products.every((product) => !product.isActive)}
                type="submit"
              >
                {savingQuote ? 'Creating quote…' : 'Create quote'}
              </button>
              <button
                className="orders-button"
                disabled={savingQuote}
                onClick={closeQuoteComposer}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="orders-filter-row" role="group" aria-label="Filter orders by status">
        {ORDER_FILTERS.map((option) => (
          <button
            aria-pressed={filter === option.value}
            className={`orders-filter${filter === option.value ? ' is-selected' : ''}`}
            key={option.value}
            onClick={() => setFilter(option.value)}
            type="button"
          >
            {option.label}
          </button>
        ))}
        <span className="orders-count" aria-live="polite">
          {loadingOrders ? 'Loading…' : `${filteredOrders.length} orders`}
        </span>
      </div>

      <div className="orders-layout">
        <section className="orders-list-panel" aria-label="Order list">
          {loadingOrders ? (
            <div className="orders-state" role="status">Loading orders…</div>
          ) : orders.length === 0 ? (
            <div className="orders-state">
              <h3>No orders yet</h3>
              <p>Create a quote to begin an order.</p>
              {canCreateOrFulfill && (
                <button
                  className="orders-button orders-button-primary"
                  onClick={() => void openQuoteComposer()}
                  type="button"
                >
                  Create your first quote
                </button>
              )}
            </div>
          ) : filteredOrders.length === 0 ? (
            <div className="orders-state">No orders match this status filter.</div>
          ) : (
            <ul className="orders-list">
              {filteredOrders.map((order) => (
                <li key={order.orderId}>
                  <button
                    aria-current={selectedOrderId === order.orderId ? 'true' : undefined}
                    className={`orders-list-item${selectedOrderId === order.orderId ? ' is-selected' : ''}`}
                    onClick={() => void selectOrder(order)}
                    type="button"
                  >
                    <span className="orders-list-item-top">
                      <strong>Order {order.orderId.slice(0, 8)}</strong>
                      <span className={`orders-status orders-status-${order.status}`}>
                        {statusLabel(order.status)}
                      </span>
                    </span>
                    <span className="orders-list-summary" dir="auto">
                      {order.items.map((item) => `${item.productName} × ${item.quantity}`).join(', ')}
                    </span>
                    {order.customer?.name && (
                      <span className="orders-list-customer" dir="auto">
                        {order.customer.name}
                      </span>
                    )}
                    <span className="orders-list-item-bottom">
                      <time dateTime={order.createdAt}>
                        {formatDate(order.createdAt, business.preferredLanguage)}
                      </time>
                      <strong>{formatNprMinor(order.totalMinor)}</strong>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="orders-details-panel" aria-label="Order details" aria-live="polite">
          {detailsError && (
            <div className="orders-alert orders-alert-error" role="alert">
              {detailsError}
            </div>
          )}
          {loadingDetails ? (
            <div className="orders-state" role="status">Loading order details…</div>
          ) : !selectedOrder ? (
            <div className="orders-state">
              <h3>Select an order</h3>
              <p>Order details and available actions will appear here.</p>
            </div>
          ) : (
            <article className="orders-detail">
              <header className="orders-detail-header">
                <div>
                  <p className="orders-detail-kicker">Order</p>
                  <h3>{selectedOrder.orderId.slice(0, 12)}</h3>
                </div>
                <span className={`orders-status orders-status-${selectedOrder.status}`}>
                  {statusLabel(selectedOrder.status)}
                </span>
              </header>

              {selectedOrder.status === 'pending_confirmation' && (
                <div className="orders-quote-notice" role="note">
                  Quote only — inventory has not been reserved.
                </div>
              )}
              {selectedOrderIsStale && selectedOrder.status === 'pending_confirmation' && (
                <div className="orders-alert orders-alert-error" role="alert">
                  <span>This quote must be recreated before stock can be reserved.</span>
                  {canCreateOrFulfill && (
                    <button
                      className="orders-button"
                      onClick={() => void openQuoteComposer(selectedOrder)}
                      type="button"
                    >
                      Recreate quote
                    </button>
                  )}
                </div>
              )}
              {selectedOrder.customer && (
                <section className="orders-customer-summary">
                  <h4>Customer</h4>
                  {selectedOrder.customer.name && (
                    <p dir="auto">{selectedOrder.customer.name}</p>
                  )}
                  {selectedOrder.customer.contact && (
                    <p dir="auto">{selectedOrder.customer.contact}</p>
                  )}
                </section>
              )}

              <div className="orders-item-table-wrap">
                <table className="orders-item-table">
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col">Qty</th>
                      <th scope="col">Unit price</th>
                      <th scope="col">Line total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedOrder.items.map((item) => (
                      <tr key={item.productId}>
                        <td>
                          <span dir="auto">{item.productName}</span>
                          {item.sku && <small>SKU: {item.sku}</small>}
                        </td>
                        <td>{item.quantity} {item.unit}</td>
                        <td>{formatNprMinor(item.unitPriceMinor)}</td>
                        <td>{formatNprMinor(item.lineTotalMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th colSpan={3} scope="row">Total (NPR)</th>
                      <td>{formatNprMinor(selectedOrder.totalMinor)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              <dl className="orders-timestamps">
                <div>
                  <dt>Created</dt>
                  <dd>{formatDate(selectedOrder.createdAt, business.preferredLanguage)}</dd>
                </div>
                {selectedOrder.confirmedAt && (
                  <div>
                    <dt>Stock reserved by business</dt>
                    <dd>{formatDate(selectedOrder.confirmedAt, business.preferredLanguage)}</dd>
                  </div>
                )}
                {selectedOrder.cancelledAt && (
                  <div>
                    <dt>Cancelled</dt>
                    <dd>{formatDate(selectedOrder.cancelledAt, business.preferredLanguage)}</dd>
                  </div>
                )}
                {selectedOrder.fulfilledAt && (
                  <div>
                    <dt>Fulfilled</dt>
                    <dd>{formatDate(selectedOrder.fulfilledAt, business.preferredLanguage)}</dd>
                  </div>
                )}
              </dl>

              {(selectedOrder.status === 'pending_confirmation' ||
                selectedOrder.status === 'reserved') && (
                <div className="orders-detail-actions">
                  {selectedOrder.status === 'pending_confirmation' &&
                    canCreateOrFulfill &&
                    !selectedOrderIsStale && (
                      <button
                        className="orders-button orders-button-primary"
                        disabled={activeActionOrderId !== null}
                        onClick={() => void reserveOrder(selectedOrder)}
                        type="button"
                      >
                        {activeActionOrderId === selectedOrder.orderId
                          ? 'Reserving…'
                          : 'Reserve stock for business'}
                      </button>
                    )}
                  {selectedOrder.status === 'reserved' && canCreateOrFulfill && (
                    <button
                      className="orders-button orders-button-primary"
                      disabled={activeActionOrderId !== null}
                      onClick={() => void fulfillSelectedOrder(selectedOrder)}
                      type="button"
                    >
                      {activeActionOrderId === selectedOrder.orderId
                        ? 'Fulfilling…'
                        : 'Fulfill order'}
                    </button>
                  )}
                  {canCancel && (
                    <button
                      className="orders-button orders-button-danger"
                      disabled={activeActionOrderId !== null}
                      onClick={() => void cancelSelectedOrder(selectedOrder)}
                      type="button"
                    >
                      Cancel {selectedOrder.status === 'pending_confirmation' ? 'quote' : 'order'}
                    </button>
                  )}
                </div>
              )}
            </article>
          )}
        </section>
      </div>
    </section>
  );
}
