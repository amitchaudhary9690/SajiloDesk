import { useState, useEffect } from 'react';
import { 
  createUserWithEmailAndPassword, 
  signInWithEmailAndPassword, 
  signOut, 
  onAuthStateChanged,
  type User 
} from 'firebase/auth';
import { auth } from './lib/firebase';
import { getUserBusinesses, type BusinessWithRole } from './lib/business-api';
import AssistantPage from './components/AssistantPage';
import BusinessOnboarding from './components/BusinessOnboarding';
import OrdersPage from './components/OrdersPage';
import ProductsPage from './components/ProductsPage';
import './App.css';

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export default function App() {
  const [backendStatus, setBackendStatus] = useState<'loading' | 'connected' | 'failed'>('loading');
  const [backendMessage, setBackendMessage] = useState<string>('');

  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [isRegistering, setIsRegistering] = useState<boolean>(false);
  const [email, setEmail] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [businesses, setBusinesses] = useState<BusinessWithRole[]>([]);
  const [selectedBusiness, setSelectedBusiness] = useState<BusinessWithRole | null>(null);
  const [selectedBusinessModule, setSelectedBusinessModule] = useState<
    'products' | 'assistant' | 'orders'
  >('products');
  const [businessLoading, setBusinessLoading] = useState<boolean>(false);
  const [businessError, setBusinessError] = useState<string>('');
  const [businessRetry, setBusinessRetry] = useState<number>(0);

  const checkHealth = async () => {
    setBackendStatus('loading');
    setBackendMessage('');
    try {
      const res = await fetch('http://localhost:5000/api/health');
      if (!res.ok) {
        throw new Error(`HTTP error! status: ${res.status}`);
      }
      const data = await res.json();
      if (data.success) {
        setBackendStatus('connected');
        setBackendMessage(data.message);
      } else {
        setBackendStatus('failed');
        setBackendMessage('Invalid response from backend');
      }
    } catch (err: unknown) {
      setBackendStatus('failed');
      setBackendMessage(getErrorMessage(err, 'Failed to connect to backend'));
    }
  };

  useEffect(() => {
    checkHealth();
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setSelectedBusiness(null);
      setUser(currentUser);
      setAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!user) {
      setBusinesses([]);
      setBusinessError('');
      setBusinessLoading(false);
      return;
    }

    let active = true;
    setBusinessLoading(true);
    setBusinessError('');
    getUserBusinesses(user)
      .then((userBusinesses) => {
        if (active) setBusinesses(userBusinesses);
      })
      .catch((error: unknown) => {
        if (active) setBusinessError(getErrorMessage(error, 'Unable to load businesses.'));
      })
      .finally(() => {
        if (active) setBusinessLoading(false);
      });

    return () => {
      active = false;
    };
  }, [user, businessRetry]);

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setSubmitting(true);
    try {
      if (isRegistering) {
        await createUserWithEmailAndPassword(auth, email, password);
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
      setEmail('');
      setPassword('');
    } catch (err: unknown) {
      setAuthError(getErrorMessage(err, 'Authentication failed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    setAuthError('');
    setSelectedBusiness(null);
    try {
      await signOut(auth);
    } catch (err: unknown) {
      setAuthError(getErrorMessage(err, 'Failed to logout'));
    }
  };

  return (
    <div id="center">
      <h1>SajiloDesk AI</h1>
      <p>Bilingual Nepali + English multi-tenant SaaS for small businesses</p>

      <div className="backend-status-card">
        <div className="status-title">Backend Connection Status</div>

        {backendStatus === 'loading' && (
          <div className="status-badge status-loading">
            <span className="status-dot"></span>
            Checking connection...
          </div>
        )}

        {backendStatus === 'connected' && (
          <div>
            <div className="status-badge status-connected">
              <span className="status-dot"></span>
              Backend connected
            </div>
            <div className="status-message">{backendMessage}</div>
          </div>
        )}

        {backendStatus === 'failed' && (
          <div>
            <div className="status-badge status-failed">
              <span className="status-dot"></span>
              Backend connection failed
            </div>
            <div className="status-message">{backendMessage}</div>
            <button className="retry-btn" onClick={checkHealth}>
              Retry Connection
            </button>
          </div>
        )}
      </div>

      <div
        className={`backend-status-card account-dashboard-card${selectedBusiness ? ' products-dashboard-card' : ''}`}
        style={{ marginTop: '20px' }}
      >
        <div className="status-title">
          {authLoading ? 'Loading Auth...' : user ? 'Account Dashboard' : isRegistering ? 'Register' : 'Login'}
        </div>

        {authLoading ? (
          <div className="status-badge status-loading">
            <span className="status-dot"></span>
            Restoring session...
          </div>
        ) : user ? (
          <div>
            <div className="status-message" style={{ marginBottom: '16px' }}>
              Logged in as: <strong>{user.email}</strong>
            </div>

            {authError && <div role="alert" style={{ color: '#b91c1c' }}>{authError}</div>}

            {selectedBusiness ? (
              <>
                <div className="business-module-switch" role="group" aria-label="Business modules">
                  <button
                    aria-pressed={selectedBusinessModule === 'products'}
                    className={selectedBusinessModule === 'products' ? 'is-selected' : ''}
                    onClick={() => setSelectedBusinessModule('products')}
                    type="button"
                  >
                    Products
                  </button>
                  <button
                    aria-pressed={selectedBusinessModule === 'assistant'}
                    className={selectedBusinessModule === 'assistant' ? 'is-selected' : ''}
                    onClick={() => setSelectedBusinessModule('assistant')}
                    type="button"
                  >
                    AI Assistant
                  </button>
                  <button
                    aria-pressed={selectedBusinessModule === 'orders'}
                    className={selectedBusinessModule === 'orders' ? 'is-selected' : ''}
                    onClick={() => setSelectedBusinessModule('orders')}
                    type="button"
                  >
                    Orders
                  </button>
                </div>
                {selectedBusinessModule === 'products' ? (
                  <ProductsPage
                    user={user}
                    business={selectedBusiness}
                    onBack={() => setSelectedBusiness(null)}
                  />
                ) : selectedBusinessModule === 'assistant' ? (
                  <AssistantPage
                    user={user}
                    business={selectedBusiness}
                    onBack={() => setSelectedBusiness(null)}
                  />
                ) : (
                  <OrdersPage
                    user={user}
                    business={selectedBusiness}
                    onBack={() => setSelectedBusiness(null)}
                  />
                )}
              </>
            ) : businessLoading ? (
              <div className="status-badge status-loading">
                <span className="status-dot"></span>
                Loading your businesses...
              </div>
            ) : businessError ? (
              <div role="alert" style={{ color: '#b91c1c', marginBottom: '12px' }}>
                {businessError}
                <button
                  className="retry-btn"
                  onClick={() => setBusinessRetry((retry) => retry + 1)}
                  type="button"
                >
                  Retry
                </button>
              </div>
            ) : businesses.length === 0 ? (
              <BusinessOnboarding
                user={user}
                onCreated={(business) => setBusinesses((current) => [...current, business])}
              />
            ) : (
              <div style={{ textAlign: 'left', marginBottom: '16px' }}>
                {businesses.map((business) => (
                  <section
                    key={business.businessId}
                    className="backend-status-card"
                    style={{ minWidth: 'unset', margin: '12px 0', padding: '12px' }}
                  >
                    <h2 style={{ margin: '0 0 8px' }}>{business.name}</h2>
                    <div>Role: <strong>{business.role}</strong></div>
                    <div>{business.businessType} · {business.country}</div>
                    <div>Preferred language: {business.preferredLanguage}</div>
                    <button
                      className="retry-btn"
                      onClick={() => {
                        setSelectedBusiness(business);
                        setSelectedBusinessModule('products');
                      }}
                      type="button"
                    >
                      {business.role === 'viewer' ? 'View products' : 'Manage products'}
                    </button>
                  </section>
                ))}
              </div>
            )}

            <button className="retry-btn" onClick={handleLogout}>
              Logout
            </button>
          </div>
        ) : (
          <form onSubmit={handleAuth} style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: 'left' }}>
            {authError && (
              <div style={{ color: '#ef4444', fontSize: '13px', background: '#fee2e2', padding: '8px', borderRadius: '4px' }}>
                {authError}
              </div>
            )}
            <div>
              <label style={{ fontSize: '12px', display: 'block', marginBottom: '4px' }}>Email</label>
              <input 
                type="email" 
                value={email} 
                onChange={(e) => setEmail(e.target.value)} 
                required 
                style={{ width: '100%', padding: '8px', borderRadius: '4px', border: '1px solid var(--border)', background: 'var(--social-bg)', color: 'inherit', boxSizing: 'border-box' }}
              />
            </div>
            <div>
              <label style={{ fontSize: '12px', display: 'block', marginBottom: '4px' }}>Password</label>
              <div style={{ position: 'relative' }}>
                <input 
                  type={showPassword ? 'text' : 'password'} 
                  value={password} 
                  onChange={(e) => setPassword(e.target.value)} 
                  required 
                  style={{ width: '100%', padding: '8px', paddingRight: '50px', borderRadius: '4px', border: '1px solid var(--border)', background: 'var(--social-bg)', color: 'inherit', boxSizing: 'border-box' }}
                />
                <button 
                  type="button" 
                  onClick={() => setShowPassword(!showPassword)}
                  style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>
            <button 
              type="submit" 
              className="retry-btn" 
              style={{ width: '100%', marginTop: '8px' }}
              disabled={submitting}
            >
              {submitting ? 'Processing...' : isRegistering ? 'Register' : 'Login'}
            </button>
            <div style={{ textAlign: 'center', marginTop: '8px' }}>
              <button 
                type="button" 
                onClick={() => { setIsRegistering(!isRegistering); setAuthError(''); }}
                style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: '13px', textDecoration: 'underline' }}
              >
                {isRegistering ? 'Already have an account? Login' : 'Need an account? Register'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}