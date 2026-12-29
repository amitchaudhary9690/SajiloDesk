import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import { getDashboardOverview, type DashboardOverview } from '../lib/dashboard-api';
import { ActionCenter } from './ActionCenter';
import './DashboardPage.css';

interface DashboardPageProps {
  user: User;
  business: BusinessWithRole;
  onNavigate(link: string): void;
}

function formatNprMinor(amountMinor: number): string {
  return `रु ${new Intl.NumberFormat('en-NP', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountMinor / 100)}`;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to load dashboard analytics.';
}

function hasNoActivity(overview: DashboardOverview): boolean {
  return overview.products.total === 0 && overview.orders.total === 0;
}

export function DashboardPage({ user, business, onNavigate }: DashboardPageProps) {
  const [dashboardState, setDashboardState] = useState<{
    businessId: string;
    overview: DashboardOverview | null;
    loading: boolean;
    error: string;
  }>(() => ({
    businessId: business.businessId,
    overview: null,
    loading: true,
    error: '',
  }));
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    let active = true;
    const businessId = business.businessId;
    setDashboardState({ businessId, overview: null, loading: true, error: '' });

    getDashboardOverview(user, businessId)
      .then((result) => {
        if (active) {
          setDashboardState({ businessId, overview: result, loading: false, error: '' });
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setDashboardState({
            businessId,
            overview: null,
            loading: false,
            error: getErrorMessage(cause),
          });
        }
      });

    return () => {
      active = false;
    };
  }, [business.businessId, retryCount, user]);

  const currentBusinessState = dashboardState.businessId === business.businessId
    ? dashboardState
    : null;
  const overview = currentBusinessState?.overview ?? null;
  const loading = !currentBusinessState || currentBusinessState.loading;
  const error = currentBusinessState?.error ?? '';

  return (
    <section className="dashboard-page" aria-labelledby="dashboard-heading">
      <header className="dashboard-header">
        <div>
          <p className="dashboard-business-name">{business.name}</p>
          <h2 id="dashboard-heading">Dashboard</h2>
          <p className="dashboard-role">Your role: <strong>{business.role}</strong></p>
        </div>
      </header>

      {loading ? (
        <div className="dashboard-state" role="status">Loading dashboard…</div>
      ) : error ? (
        <div className="dashboard-alert dashboard-alert-error" role="alert">
          <span>{error}</span>
          <button
            className="dashboard-button"
            onClick={() => setRetryCount((count) => count + 1)}
            type="button"
          >
            Retry
          </button>
        </div>
      ) : overview ? (
        <>
          {hasNoActivity(overview) && (
            <div className="dashboard-state dashboard-empty-state">
              <h3>No dashboard data yet</h3>
              <p>Product and order activity will appear here when available.</p>
            </div>
          )}

          <section className="dashboard-summary" aria-label="Business summary">
            <article className="dashboard-card">
              <h3>Total products</h3>
              <p>{overview.products.total.toLocaleString('en-NP')}</p>
            </article>
            <article className="dashboard-card">
              <h3>Available stock</h3>
              <p>{overview.inventory.availableQuantity.toLocaleString('en-NP')}</p>
            </article>
            <article className="dashboard-card">
              <h3>Reserved stock</h3>
              <p>{overview.inventory.totalReservedQuantity.toLocaleString('en-NP')}</p>
            </article>
            <article className="dashboard-card">
              <h3>Total orders</h3>
              <p>{overview.orders.total.toLocaleString('en-NP')}</p>
            </article>
            <article className="dashboard-card dashboard-revenue-card">
              <h3>Fulfilled revenue</h3>
              <p>{formatNprMinor(overview.revenue.totalMinor)}</p>
            </article>
          </section>

          <section className="dashboard-order-status" aria-labelledby="dashboard-orders-heading">
            <h3 id="dashboard-orders-heading">Orders by status</h3>
            <dl className="dashboard-status-list">
              <div className="dashboard-status-item">
                <dt>Pending confirmation</dt>
                <dd>{overview.orders.byStatus.pending_confirmation.toLocaleString('en-NP')}</dd>
              </div>
              <div className="dashboard-status-item">
                <dt>Reserved</dt>
                <dd>{overview.orders.byStatus.reserved.toLocaleString('en-NP')}</dd>
              </div>
              <div className="dashboard-status-item">
                <dt>Cancelled</dt>
                <dd>{overview.orders.byStatus.cancelled.toLocaleString('en-NP')}</dd>
              </div>
              <div className="dashboard-status-item">
                <dt>Fulfilled</dt>
                <dd>{overview.orders.byStatus.fulfilled.toLocaleString('en-NP')}</dd>
              </div>
            </dl>
          </section>

          <ActionCenter user={user} business={business} onNavigate={onNavigate} />
        </>
      ) : null}
    </section>
  );
}

export default DashboardPage;
