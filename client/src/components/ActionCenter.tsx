import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import {
  getActionRecommendations,
  type ActionRecommendation,
} from '../lib/dashboard-api';
import './ActionCenter.css';

interface ActionCenterProps {
  user: User;
  business: BusinessWithRole;
  onNavigate(link: string): void;
}

const PRIORITY_LABELS: Record<string, string> = {
  HIGH: 'High priority',
  MEDIUM: 'Medium priority',
  LOW: 'Low priority',
};

const PRIORITY_CLASSES: Record<string, string> = {
  HIGH: 'action-priority-high',
  MEDIUM: 'action-priority-medium',
  LOW: 'action-priority-low',
};

export function ActionCenter({ user, business, onNavigate }: ActionCenterProps) {
  const [recommendations, setRecommendations] = useState<
    ActionRecommendation[] | null
  >(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const businessId = business.businessId;
    setRecommendations(null);
    setLoading(true);
    setError('');

    getActionRecommendations(user, businessId)
      .then((result) => {
        if (active) {
          setRecommendations(result);
          setLoading(false);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setError(
            cause instanceof Error ? cause.message : 'Unable to load recommendations.',
          );
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [user, business.businessId, onNavigate]);

  const currentRecommendations =
    loading || error ? null : recommendations ?? [];

  return (
    <section className="action-center-page" aria-labelledby="action-center-heading">
      <header className="action-center-header">
        <div>
          <p className="action-center-business-name">{business.name}</p>
          <h2 id="action-center-heading">Action Center</h2>
          <p className="action-center-role">Your role: <strong>{business.role}</strong></p>
        </div>
      </header>

      {loading ? (
        <div className="dashboard-state" role="status">
          Loading recommendations…
        </div>
      ) : error ? (
        <div className="dashboard-alert dashboard-alert-error" role="alert">
          <span>{error}</span>
          <button
            className="dashboard-button"
            onClick={() => window.location.reload()}
            type="button"
          >
            Retry
          </button>
        </div>
      ) : currentRecommendations === null ? (
        <div className="dashboard-state" role="status">
          Preparing recommendations…
        </div>
      ) : currentRecommendations.length === 0 ? (
        <div className="dashboard-state dashboard-empty-state">
          <h3>No recommended actions at this time</h3>
          <p>
            Your business inventory and sales status are currently healthy.
          </p>
        </div>
      ) : (
        <section className="action-center-list" aria-label="Recommended actions">
          {currentRecommendations.map((item) => (
            <article
              key={item.id}
              className={`action-card action-card-${item.priority.toLowerCase()}`}
            >
              <div className="action-card-header">
                <span className={`action-priority ${PRIORITY_CLASSES[item.priority]}`}>
                  {PRIORITY_LABELS[item.priority]}
                </span>
                <span className="action-category">{item.category}</span>
              </div>
              <h3 className="action-card-title">{item.title}</h3>
              <p className="action-card-explanation">{item.explanation}</p>
              <dl className="action-card-evidence">
                <dt>Evidence</dt>
                <dd>{item.evidence}</dd>
              </dl>
              <p className="action-card-next-step">
                <strong>Next step:</strong> {item.nextStep}
              </p>
              <button
                type="button"
                className="action-card-link"
                onClick={() => onNavigate(item.link)}
              >
                Go to {item.link.slice(1)} page
              </button>
            </article>
          ))}
        </section>
      )}
    </section>
  );
}

export default ActionCenter;
