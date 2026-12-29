import { useState, useEffect, useRef } from 'react';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  type User
} from 'firebase/auth';
import { auth } from './lib/firebase';
import { getUserBusinesses, type BusinessWithRole } from './lib/business-api';
import AssistantPage from './components/AssistantPage';
import BusinessOnboarding from './components/BusinessOnboarding';
import CustomersPage from './components/CustomersPage';
import DashboardPage from './components/DashboardPage';
import OrdersPage from './components/OrdersPage';
import ProductsPage from './components/ProductsPage';
import TeamPage from './components/TeamPage';
import { acceptInvitation } from './lib/team-api';
import './App.css';

interface InvitationRoute {
  businessId?: string;
  invitationId?: string;
  invitedEmail?: string;
  token?: string;
  routeError?: string;
}

function readInvitationRoute(): InvitationRoute | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (hash !== '#/invite' && !hash.startsWith('#/invite?')) return null;

  const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
  const params = new URLSearchParams(query);
  const businessId = params.get('businessId') ?? '';
  const invitationId = params.get('invitationId') ?? '';
  const invitedEmail = params.get('email')?.trim();
  const receivedToken = params.get('token') ?? '';
  const validIds = /^[A-Za-z0-9_-]{1,128}$/.test(businessId) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(invitationId);
  const validToken = /^[a-f0-9]{64}$/i.test(receivedToken);
  const cleanParams = new URLSearchParams();
  if (validIds) {
    cleanParams.set('businessId', businessId);
    cleanParams.set('invitationId', invitationId);
  }
  if (invitedEmail && invitedEmail.length <= 254) {
    cleanParams.set('email', invitedEmail);
  }
  const cleanQuery = cleanParams.toString();
  const cleanHash = `#/invite${cleanQuery ? `?${cleanQuery}` : ''}`;
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}${cleanHash}`,
  );

  return {
    ...(validIds ? { businessId, invitationId } : {}),
    ...(invitedEmail && invitedEmail.length <= 254 ? { invitedEmail } : {}),
    ...(validToken && validIds ? { token: receivedToken } : {}),
    ...(!validIds
      ? { routeError: 'This invitation link is incomplete or invalid.' }
      : {}),
  };
}

let pendingInitialInvitationRoute = readInvitationRoute();

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function getFirebaseErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

const PASSWORD_RESET_CONFIRMATION =
  'If an account exists for this email, a password reset link has been sent.';

export default function App() {
  const [backendStatus, setBackendStatus] = useState<'loading' | 'connected' | 'failed'>('loading');
  const [backendMessage, setBackendMessage] = useState<string>('');

  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [isRegistering, setIsRegistering] = useState<boolean>(false);
  const [email, setEmail] = useState<string>(pendingInitialInvitationRoute?.invitedEmail ?? '');
  const [password, setPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [showPasswordReset, setShowPasswordReset] = useState<boolean>(false);
  const [resetEmail, setResetEmail] = useState<string>('');
  const [resetSending, setResetSending] = useState<boolean>(false);
  const [resetConfirmation, setResetConfirmation] = useState<string>('');
  const [resetError, setResetError] = useState<string>('');
  const resetInFlightRef = useRef(false);
  const [invitationRoute, setInvitationRoute] =
    useState<InvitationRoute | null>(pendingInitialInvitationRoute);
  const [invitationToken, setInvitationToken] =
    useState(pendingInitialInvitationRoute?.token ?? '');
  const [invitationError, setInvitationError] = useState('');
  const [invitationNotice, setInvitationNotice] = useState('');
  const [invitationAccepting, setInvitationAccepting] = useState(false);
  const [invitationAccepted, setInvitationAccepted] = useState(false);
  const [invitationEmailVerified, setInvitationEmailVerified] = useState<boolean | null>(null);
  const [verificationEmailSending, setVerificationEmailSending] = useState(false);
  const [verificationRefreshing, setVerificationRefreshing] = useState(false);
  const [joinedBusiness, setJoinedBusiness] = useState<BusinessWithRole | null>(null);
  const [businessRefreshError, setBusinessRefreshError] = useState('');
  const [businesses, setBusinesses] = useState<BusinessWithRole[]>([]);
  const [selectedBusiness, setSelectedBusiness] = useState<BusinessWithRole | null>(null);
  const [selectedBusinessModule, setSelectedBusinessModule] = useState<
    'dashboard' | 'products' | 'assistant' | 'orders' | 'team' | 'customers'
  >('dashboard');
  const [businessLoading, setBusinessLoading] = useState<boolean>(false);
  const [businessError, setBusinessError] = useState<string>('');
  const [businessRetry, setBusinessRetry] = useState<number>(0);
  const invitationEmailMismatch = Boolean(
    invitationRoute?.invitedEmail &&
    user?.email?.trim().toLowerCase() !== invitationRoute.invitedEmail.toLowerCase(),
  );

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
    pendingInitialInvitationRoute = null;
  }, []);

  useEffect(() => {
    const handleHashChange = () => {
      const route = readInvitationRoute();
      setInvitationRoute(route);
      setInvitationToken(route?.token ?? '');
      setInvitationError('');
      setInvitationNotice('');
      setInvitationAccepted(false);
      setJoinedBusiness(null);
      if (route?.invitedEmail) setEmail(route.invitedEmail);
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    checkHealth();
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setSelectedBusiness(null);
      setUser(currentUser);
      setInvitationEmailVerified(null);
      setInvitationAccepted(false);
      setJoinedBusiness(null);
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
  const handleNavigate = (link: string): void => {
    if (link === "/products") {
      setSelectedBusinessModule("products");
      return;
    }
    if (link === "/orders") {
      setSelectedBusinessModule("orders");
      return;
    }
    // No dedicated analytics page exists in this app.
    // Route analytics recommendations to Orders so the CTA opens a real section.
    setSelectedBusinessModule("orders");
  };


  const openPasswordReset = () => {
    setShowPasswordReset((previous) => {
      if (previous) return previous;
      setResetEmail(email.trim());
      setResetConfirmation('');
      setResetError('');
      return true;
    });
  };

  const handlePasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (resetInFlightRef.current) return;
    const targetEmail = resetEmail.trim();
    if (!targetEmail) {
      setResetConfirmation('');
      setResetError('Enter your account email address.');
      return;
    }
    resetInFlightRef.current = true;
    setResetSending(true);
    setResetConfirmation('');
    setResetError('');
    try {
      await sendPasswordResetEmail(auth, targetEmail);
      setResetConfirmation(PASSWORD_RESET_CONFIRMATION);
      setResetEmail('');
    } catch (error: unknown) {
      const code = getFirebaseErrorCode(error);
      if (code === 'auth/user-not-found' || code === 'auth/invalid-email') {
        // Show the same confirmation so the UI never reveals whether an
        // address is registered or acceptable.
        setResetConfirmation(PASSWORD_RESET_CONFIRMATION);
        setResetEmail('');
      } else if (code === 'auth/too-many-requests') {
        setResetError('Too many requests. Please wait a little while and try again.');
      } else if (code === 'auth/network-request-failed') {
        setResetError('Network error. Check your connection and try again.');
      } else {
        setResetError('Unable to send the password reset email. Please try again.');
      }
    } finally {
      resetInFlightRef.current = false;
      setResetSending(false);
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

  const refreshInvitationVerification = async () => {
    if (!user) return;
    setVerificationRefreshing(true);
    setInvitationError('');
    try {
      await user.reload();
      await user.getIdToken(true);
      setInvitationEmailVerified(user.emailVerified);
      setInvitationNotice(
        user.emailVerified
          ? 'Email verification is confirmed. You can continue.'
          : 'Email is not verified yet. Verify it, then check again.',
      );
    } catch (error: unknown) {
      setInvitationError(getErrorMessage(error, 'Unable to refresh email verification.'));
    } finally {
      setVerificationRefreshing(false);
    }
  };

  const handleSendVerificationEmail = async () => {
    if (!user) return;
    if (invitationEmailMismatch) {
      setInvitationError('Sign in with the email address this invitation was sent to.');
      return;
    }
    setVerificationEmailSending(true);
    setInvitationError('');
    setInvitationNotice('');
    try {
      await sendEmailVerification(user);
      setInvitationNotice('Verification email sent. Verify your email, then check again.');
    } catch (error: unknown) {
      setInvitationError(getErrorMessage(error, 'Unable to send a verification email.'));
    } finally {
      setVerificationEmailSending(false);
    }
  };

  const refreshJoinedBusiness = async (): Promise<BusinessWithRole | null> => {
    if (!user || !invitationRoute?.businessId) return null;
    setBusinessRefreshError('');
    try {
      const loadedBusinesses = await getUserBusinesses(user);
      setBusinesses(loadedBusinesses);
      const business = loadedBusinesses.find(
        (item) => item.businessId === invitationRoute.businessId,
      ) ?? null;
      setJoinedBusiness(business);
      if (!business) {
        setBusinessRefreshError('The business is not available in your account yet. Refresh and try again.');
      }
      return business;
    } catch (error: unknown) {
      setBusinessRefreshError(getErrorMessage(error, 'Unable to refresh your business list.'));
      return null;
    }
  };

  const handleAcceptInvitation = async () => {
    if (!user || !invitationRoute?.businessId || !invitationRoute.invitationId) return;
    setInvitationError('');
    setInvitationNotice('');
    if (invitationRoute.routeError) {
      setInvitationError(invitationRoute.routeError);
      return;
    }
    if (invitationEmailMismatch) {
      setInvitationError('Sign in with the email address this invitation was sent to.');
      return;
    }
    if (!(invitationEmailVerified ?? user.emailVerified)) {
      setInvitationError('Verify your Firebase email before accepting this invitation.');
      return;
    }
    const token = invitationToken.trim();
    if (!/^[a-f0-9]{64}$/i.test(token)) {
      setInvitationError('Enter the 64-character invitation token from the invitation link.');
      return;
    }

    setInvitationAccepting(true);
    try {
      await acceptInvitation(
        user,
        invitationRoute.businessId,
        invitationRoute.invitationId,
        token,
      );
      setInvitationAccepted(true);
      setInvitationToken('');
      setInvitationRoute((current) => current ? { ...current, token: undefined } : current);
      setInvitationNotice('Invitation accepted. The business confirmed your membership.');
      setJoinedBusiness(null);
      await refreshJoinedBusiness();
    } catch (error: unknown) {
      const message = getErrorMessage(error, 'Unable to accept the invitation.');
      setInvitationError(
        error instanceof TypeError
          ? `${message} No automatic retry was made. You can retry deliberately.`
          : message,
      );
    } finally {
      setInvitationAccepting(false);
    }
  };

  const handleEnterJoinedBusiness = async () => {
    const business = joinedBusiness ?? await refreshJoinedBusiness();
    if (!business) return;
    setSelectedBusiness(business);
    setSelectedBusinessModule('dashboard');
    setInvitationToken('');
    setInvitationRoute(null);
    setInvitationAccepted(false);
    setInvitationNotice('');
    setInvitationError('');
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}`,
    );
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
        className={`backend-status-card account-dashboard-card${selectedBusiness || invitationRoute ? ' products-dashboard-card' : ''}`}
        style={{ marginTop: '20px' }}
      >
        <div className="status-title">
          {authLoading
            ? 'Loading Auth...'
            : user
              ? 'Account Dashboard'
              : showPasswordReset && !isRegistering
                ? 'Reset Password'
                : isRegistering
                  ? 'Register'
                  : 'Login'}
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

            {invitationRoute ? (
              <section className="backend-status-card team-invitation-acceptance">
                <h2>Accept a business invitation</h2>
                {invitationRoute.invitedEmail && (
                  <p className="status-message">
                    Invitation email: <strong dir="auto">{invitationRoute.invitedEmail}</strong>
                  </p>
                )}
                {invitationRoute.routeError && (
                  <div role="alert" className="team-app-alert team-app-alert-error">
                    {invitationRoute.routeError}
                  </div>
                )}
                {invitationError && (
                  <div role="alert" className="team-app-alert team-app-alert-error">
                    {invitationError}
                  </div>
                )}
                {invitationNotice && (
                  <div role="status" aria-live="polite" className="team-app-alert team-app-alert-success">
                    {invitationNotice}
                  </div>
                )}
                {invitationEmailMismatch && (
                    <p className="team-app-alert team-app-alert-error" role="alert">
                      Sign in with the email address this invitation was sent to.
                    </p>
                )}

                {invitationAccepted ? (
                  <div className="team-app-acceptance-success">
                    <p>Your membership was confirmed by the backend.</p>
                    {businessRefreshError && (
                      <div role="alert" className="team-app-alert team-app-alert-error">
                        {businessRefreshError}
                      </div>
                    )}
                    <button
                      className="retry-btn"
                      disabled={businessLoading}
                      onClick={() => void handleEnterJoinedBusiness()}
                      type="button"
                    >
                      {joinedBusiness ? 'Enter joined business' : 'Refresh and enter business'}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="team-app-verification">
                      <h3>Email verification</h3>
                      {(invitationEmailVerified ?? user.emailVerified) ? (
                        <p role="status">Your Firebase email is verified.</p>
                      ) : (
                        <>
                          <p>
                            Verify the invited email address before accepting. Keep this page
                            open while you verify your email.
                          </p>
                          <button
                            className="retry-btn"
                            disabled={verificationEmailSending || invitationEmailMismatch}
                            onClick={() => void handleSendVerificationEmail()}
                            type="button"
                          >
                            {verificationEmailSending ? 'Sending…' : 'Send verification email'}
                          </button>
                        </>
                      )}
                      <button
                        className="retry-btn"
                        disabled={verificationRefreshing}
                        onClick={() => void refreshInvitationVerification()}
                        type="button"
                      >
                        {verificationRefreshing ? 'Checking…' : 'Refresh verification status'}
                      </button>
                    </div>

                    <form
                      className="team-app-acceptance-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleAcceptInvitation();
                      }}
                    >
                      <label>
                        Invitation token
                        <input
                          autoComplete="off"
                          dir="ltr"
                          maxLength={64}
                          onChange={(event) => setInvitationToken(event.target.value.trim())}
                          pattern="[A-Fa-f0-9]{64}"
                          required
                          spellCheck={false}
                          type="text"
                          value={invitationToken}
                        />
                      </label>
                      <p>
                        If the token was removed from the link, paste the token supplied by
                        the business owner or administrator.
                      </p>
                      <button
                        className="retry-btn"
                        disabled={
                          invitationAccepting ||
                          Boolean(invitationRoute.routeError) ||
                          !(invitationEmailVerified ?? user.emailVerified)
                        }
                        type="submit"
                      >
                        {invitationAccepting ? 'Accepting…' : 'Accept invitation'}
                      </button>
                    </form>

                    {invitationError && (
                      <button
                        className="retry-btn"
                        disabled={businessLoading}
                        onClick={() => void refreshJoinedBusiness()}
                        type="button"
                      >
                        Check business access
                      </button>
                    )}
                    {joinedBusiness && !invitationAccepted && (
                      <div className="team-app-existing-access">
                        <p>
                          This account already has access to the business. This does not
                          indicate whether the current invitation was accepted.
                        </p>
                        <button
                          className="retry-btn"
                          onClick={() => void handleEnterJoinedBusiness()}
                          type="button"
                        >
                          Enter business
                        </button>
                      </div>
                    )}
                    {businessRefreshError && (
                      <p role="status" className="team-app-muted">{businessRefreshError}</p>
                    )}
                  </>
                )}
              </section>
            ) : (
              <>
                {authError && <div role="alert" style={{ color: '#b91c1c' }}>{authError}</div>}
                {selectedBusiness ? (
                  <>
                    <div className="business-module-switch" role="group" aria-label="Business modules">
                      <button
                        aria-pressed={selectedBusinessModule === 'dashboard'}
                        className={selectedBusinessModule === 'dashboard' ? 'is-selected' : ''}
                        onClick={() => setSelectedBusinessModule('dashboard')}
                        type="button"
                      >
                        Dashboard
                      </button>
                      <button
                        aria-pressed={selectedBusinessModule === 'products'}
                        className={selectedBusinessModule === 'products' ? 'is-selected' : ''}
                        onClick={() => setSelectedBusinessModule('products')}
                        type="button"
                      >
                        Products
                      </button>
                      <button
                        aria-pressed={selectedBusinessModule === 'customers'}
                        className={selectedBusinessModule === 'customers' ? 'is-selected' : ''}
                        onClick={() => setSelectedBusinessModule('customers')}
                        type="button"
                      >
                        Customers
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
                      <button
                        aria-pressed={selectedBusinessModule === 'team'}
                        className={selectedBusinessModule === 'team' ? 'is-selected' : ''}
                        onClick={() => setSelectedBusinessModule('team')}
                        type="button"
                      >
                        Team
                      </button>
                    </div>
                    {selectedBusinessModule === 'dashboard' ? (
                      <DashboardPage
                        user={user}
                        business={selectedBusiness}
                        onNavigate={handleNavigate}
                      />
                    ) : selectedBusinessModule === 'products' ? (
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
                    ) : selectedBusinessModule === 'orders' ? (
                      <OrdersPage
                        user={user}
                        business={selectedBusiness}
                        onBack={() => setSelectedBusiness(null)}
                      />
                    ) : selectedBusinessModule === 'customers' ? (
                      <CustomersPage
                        user={user}
                        business={selectedBusiness}
                        onBack={() => setSelectedBusiness(null)}
                      />
                    ) : (
                      <TeamPage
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
                            setSelectedBusinessModule('dashboard');
                          }}
                          type="button"
                        >
                          {business.role === 'viewer' ? 'View products' : 'Manage products'}
                        </button>
                      </section>
                    ))}
                  </div>
                )}
              </>
            )}

            <button className="retry-btn" onClick={handleLogout}>
              Logout
            </button>
          </div>
        ) : (
          <>
            {invitationRoute && (
              <p className="team-app-invite-prompt" role="status">
                Sign in or register with the invited email address to continue.
                {invitationRoute.invitedEmail && (
                  <> Invitation for <strong dir="auto">{invitationRoute.invitedEmail}</strong>.</>
                )}
              </p>
            )}
            {showPasswordReset && !isRegistering ? (
              <form onSubmit={handlePasswordReset} style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: 'left' }}>
                <p style={{ fontSize: '13px', margin: 0 }}>
                  Enter the email address for your SajiloDesk account. If it is registered, we will email a link to set a new password.
                </p>
                {resetConfirmation && (
                  <div role="status" aria-live="polite" style={{ color: '#166534', fontSize: '13px', background: '#dcfce7', padding: '8px', borderRadius: '4px' }}>
                    {resetConfirmation}
                  </div>
                )}
                {resetError && (
                  <div role="alert" style={{ color: '#ef4444', fontSize: '13px', background: '#fee2e2', padding: '8px', borderRadius: '4px' }}>
                    {resetError}
                  </div>
                )}
                <div>
                  <label htmlFor="reset-email" style={{ fontSize: '12px', display: 'block', marginBottom: '4px' }}>Email</label>
                  <input
                    id="reset-email"
                    type="email"
                    autoComplete="email"
                    value={resetEmail}
                    onChange={(e) => { setResetEmail(e.target.value); setResetConfirmation(''); setResetError(''); }}
                    required
                    disabled={resetSending}
                    style={{ width: '100%', padding: '8px', borderRadius: '4px', border: '1px solid var(--border)', background: 'var(--social-bg)', color: 'inherit', boxSizing: 'border-box' }}
                  />
                </div>
                <button
                  type="submit"
                  className="retry-btn"
                  style={{ width: '100%', marginTop: '8px' }}
                  disabled={resetSending || !resetEmail.trim()}
                >
                  {resetSending ? 'Sending...' : 'Send reset email'}
                </button>
                <div style={{ textAlign: 'center', marginTop: '8px' }}>
                  <button
                    type="button"
                    onClick={() => { setShowPasswordReset(false); setResetConfirmation(''); setResetError(''); setResetEmail(''); }}
                    disabled={resetSending}
                    style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: '13px', textDecoration: 'underline' }}
                  >
                    Back to login
                  </button>
                </div>
              </form>
            ) : (
              <>
                {authError && (
                  <div role="alert" style={{ color: '#ef4444', fontSize: '13px', background: '#fee2e2', padding: '8px', borderRadius: '4px' }}>
                    {authError}
                  </div>
                )}
                <form onSubmit={handleAuth} style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: 'left' }}>
              <div>
                <label htmlFor="account-email" style={{ fontSize: '12px', display: 'block', marginBottom: '4px' }}>Email</label>
                <input
                  id="account-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  style={{ width: '100%', padding: '8px', borderRadius: '4px', border: '1px solid var(--border)', background: 'var(--social-bg)', color: 'inherit', boxSizing: 'border-box' }}
                />
              </div>
              <div>
                <label htmlFor="account-password" style={{ fontSize: '12px', display: 'block', marginBottom: '4px' }}>Password</label>
                <div style={{ position: 'relative' }}>
                  <input
                    id="account-password"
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
              {!isRegistering && (
                <div style={{ textAlign: 'right', marginTop: '-4px' }}>
                  <button
                    type="button"
                    onClick={openPasswordReset}
                    style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: '13px', textDecoration: 'underline' }}
                  >
                    Forgot Password?
                  </button>
                </div>
              )}
              <div style={{ textAlign: 'center', marginTop: '8px' }}>
                <button
                  type="button"
                  onClick={() => { setIsRegistering(!isRegistering); setAuthError(''); setShowPasswordReset(false); setResetConfirmation(''); setResetError(''); setResetEmail(''); }}
                  style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', fontSize: '13px', textDecoration: 'underline' }}
                >
                  {isRegistering ? 'Already have an account? Login' : 'Need an account? Register'}
                </button>
              </div>
                </form>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

