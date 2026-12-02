import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole, BusinessRole } from '../lib/business-api';
import {
  changeMemberRole,
  createInvitation,
  listBusinessMembers,
  listInvitations,
  removeBusinessMember,
  revokeInvitation,
  TeamApiError,
  type BusinessInvitation,
  type BusinessMember,
  type CreatedBusinessInvitation,
  type InvitationRole,
} from '../lib/team-api';
import './TeamPage.css';

interface TeamPageProps {
  user: User;
  business: BusinessWithRole;
  onBack: () => void;
}

const BUSINESS_ROLES: readonly BusinessRole[] = ['owner', 'admin', 'staff', 'viewer'];

function isBusinessRole(value: string): value is BusinessRole {
  return BUSINESS_ROLES.some((role) => role === value);
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TeamApiError && error.errors.length > 0) {
    return `${error.message} ${error.errors.map((issue) => issue.message).join(' ')}`;
  }
  return error instanceof Error ? error.message : fallback;
}

function formatRole(role: BusinessRole | InvitationRole): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function formatDate(value: string, language: BusinessWithRole['preferredLanguage']): string {
  const locale = language === 'ne' ? 'ne-NP' : 'en-NP';
  return new Date(value).toLocaleString(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function getInvitationLink(
  businessId: string,
  invitation: CreatedBusinessInvitation,
): string {
  const params = new URLSearchParams({
    businessId,
    invitationId: invitation.invitationId,
    email: invitation.email,
    token: invitation.token,
  });
  return `${window.location.origin}${window.location.pathname}#/invite?${params.toString()}`;
}

export default function TeamPage({ user, business, onBack }: TeamPageProps) {
  const canManageInvitations = business.role === 'owner' || business.role === 'admin';
  const canManageMembers = business.role === 'owner';
  const [members, setMembers] = useState<BusinessMember[]>([]);
  const [invitations, setInvitations] = useState<BusinessInvitation[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [email, setEmail] = useState('');
  const [invitationRole, setInvitationRole] = useState<InvitationRole>('staff');
  const [creating, setCreating] = useState(false);
  const [createdInvitation, setCreatedInvitation] =
    useState<CreatedBusinessInvitation | null>(null);
  const [roleDrafts, setRoleDrafts] = useState<Record<string, BusinessRole>>({});
  const [busyMemberUid, setBusyMemberUid] = useState<string | null>(null);
  const [busyInvitationId, setBusyInvitationId] = useState<string | null>(null);
  const [copyError, setCopyError] = useState('');

  const fetchTeamData = useCallback(async () => {
    const [loadedMembers, loadedInvitations] = await Promise.all([
      listBusinessMembers(user, business.businessId),
      canManageInvitations
        ? listInvitations(user, business.businessId)
        : Promise.resolve([]),
    ]);
    return { members: loadedMembers, invitations: loadedInvitations };
  }, [business.businessId, canManageInvitations, user]);

  const loadTeam = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const { members: loadedMembers, invitations: loadedInvitations } =
        await fetchTeamData();
      setMembers(loadedMembers);
      setInvitations(loadedInvitations);
      setRoleDrafts(
        Object.fromEntries(loadedMembers.map((member) => [member.uid, member.role])),
      );
    } catch (loadError: unknown) {
      setError(getErrorMessage(loadError, 'Unable to load team information.'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [fetchTeamData]);

  useEffect(() => {
    let active = true;
    fetchTeamData()
      .then(({ members: loadedMembers, invitations: loadedInvitations }) => {
        if (!active) return;
        setMembers(loadedMembers);
        setInvitations(loadedInvitations);
        setRoleDrafts(
          Object.fromEntries(loadedMembers.map((member) => [member.uid, member.role])),
        );
      })
      .catch((loadError: unknown) => {
        if (active) {
          setError(getErrorMessage(loadError, 'Unable to load team information.'));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [fetchTeamData]);

  const handleCreateInvitation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      setError('Enter an email address to invite.');
      return;
    }

    setCreating(true);
    setError('');
    setSuccess('');
    setCopyError('');
    try {
      const invitation = await createInvitation(user, business.businessId, {
        email: normalizedEmail,
        role: invitationRole,
      });
      setCreatedInvitation(invitation);
      setEmail('');
      setSuccess('Invitation created. Copy the link or token and deliver it securely.');
      await loadTeam(true);
    } catch (createError: unknown) {
      setError(getErrorMessage(createError, 'Unable to create the invitation.'));
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async (value: string, successMessage: string) => {
    setCopyError('');
    setError('');
    try {
      await navigator.clipboard.writeText(value);
      setSuccess(successMessage);
    } catch {
      setCopyError('Clipboard access failed. Check browser permissions and try again.');
    }
  };

  const handleRoleChange = async (member: BusinessMember) => {
    const role = roleDrafts[member.uid];
    if (!role || role === member.role) return;
    const action = role === 'owner'
      ? `Grant Owner privileges to ${member.uid}?`
      : `Change ${member.uid}'s role from ${formatRole(member.role)} to ${formatRole(role)}?`;
    if (!window.confirm(action)) return;

    setBusyMemberUid(member.uid);
    setError('');
    setSuccess('');
    try {
      const updatedMember = await changeMemberRole(
        user,
        business.businessId,
        member.uid,
        role,
      );
      setMembers((current) =>
        current.map((item) => item.uid === updatedMember.uid ? updatedMember : item),
      );
      setRoleDrafts((current) => ({ ...current, [updatedMember.uid]: updatedMember.role }));
      setSuccess(`Role updated for ${updatedMember.uid}.`);
    } catch (changeError: unknown) {
      setError(getErrorMessage(changeError, 'Unable to change the member role.'));
    } finally {
      setBusyMemberUid(null);
    }
  };

  const handleRemoveMember = async (member: BusinessMember) => {
    if (!window.confirm(`Remove ${member.uid} from ${business.name}?`)) return;

    setBusyMemberUid(member.uid);
    setError('');
    setSuccess('');
    try {
      await removeBusinessMember(user, business.businessId, member.uid);
      setMembers((current) => current.filter((item) => item.uid !== member.uid));
      setSuccess(`${member.uid} was removed from the business.`);
    } catch (removeError: unknown) {
      setError(getErrorMessage(removeError, 'Unable to remove the member.'));
    } finally {
      setBusyMemberUid(null);
    }
  };

  const handleRevokeInvitation = async (invitation: BusinessInvitation) => {
    if (!window.confirm(`Revoke the invitation for ${invitation.email}?`)) return;

    setBusyInvitationId(invitation.invitationId);
    setError('');
    setSuccess('');
    try {
      await revokeInvitation(user, business.businessId, invitation.invitationId);
      setInvitations((current) =>
        current.filter((item) => item.invitationId !== invitation.invitationId),
      );
      setSuccess(`Invitation for ${invitation.email} was revoked.`);
    } catch (revokeError: unknown) {
      setError(getErrorMessage(revokeError, 'Unable to revoke the invitation.'));
    } finally {
      setBusyInvitationId(null);
    }
  };

  return (
    <section className="team-page" aria-labelledby="team-page-title">
      <header className="team-header">
        <div>
          <button className="team-back-button" onClick={onBack} type="button">
            Back to businesses
          </button>
          <h2 id="team-page-title">Team management</h2>
          <p className="team-business-name" dir="auto">{business.name}</p>
          <p className="team-role">Your role: <strong>{formatRole(business.role)}</strong></p>
        </div>
        <button
          className="team-button"
          disabled={refreshing || loading}
          onClick={() => void loadTeam(true)}
          type="button"
        >
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {success && (
        <div className="team-alert team-alert-success" role="status" aria-live="polite">
          {success}
        </div>
      )}
      {error && <div className="team-alert team-alert-error" role="alert">{error}</div>}
      {copyError && (
        <div className="team-alert team-alert-error" role="alert">{copyError}</div>
      )}

      {loading ? (
        <div className="team-state" role="status" aria-live="polite">Loading team…</div>
      ) : (
        <div className="team-grid">
          <section className="team-panel" aria-labelledby="team-members-title">
            <div className="team-panel-heading">
              <div>
                <h3 id="team-members-title">Members</h3>
                <p>Member names and email addresses are not provided by the API.</p>
              </div>
              <span className="team-count" aria-live="polite">{members.length}</span>
            </div>

            {members.length === 0 ? (
              <div className="team-state">No members found.</div>
            ) : (
              <ul className="team-member-list">
                {members.map((member) => {
                  const selectedRole = roleDrafts[member.uid] ?? member.role;
                  const isBusy = busyMemberUid === member.uid;
                  return (
                    <li className="team-member" key={member.uid}>
                      <div className="team-member-details">
                        <strong dir="auto">{member.uid}</strong>
                        <span className={`team-role-badge team-role-${member.role}`}>
                          {formatRole(member.role)}
                        </span>
                      </div>
                      {canManageMembers && (
                        <div className="team-member-actions">
                          <label className="team-field">
                            <span>Role</span>
                            <select
                              aria-label={`Role for ${member.uid}`}
                              disabled={isBusy}
                              onChange={(event) => {
                                const nextRole = event.target.value;
                                if (isBusinessRole(nextRole)) {
                                  setRoleDrafts((current) => ({
                                    ...current,
                                    [member.uid]: nextRole,
                                  }));
                                }
                              }}
                              value={selectedRole}
                            >
                              {BUSINESS_ROLES.map((role) => (
                                <option key={role} value={role}>{formatRole(role)}</option>
                              ))}
                            </select>
                          </label>
                          <button
                            className="team-button"
                            disabled={isBusy || selectedRole === member.role}
                            onClick={() => void handleRoleChange(member)}
                            type="button"
                          >
                            {isBusy ? 'Saving…' : 'Change role'}
                          </button>
                          <button
                            className="team-button team-button-danger"
                            disabled={isBusy}
                            onClick={() => void handleRemoveMember(member)}
                            type="button"
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {canManageInvitations && (
            <section className="team-panel" aria-labelledby="team-invitations-title">
              <div className="team-panel-heading">
                <div>
                  <h3 id="team-invitations-title">Invitations</h3>
                  <p>Pending invitations expire after seven days.</p>
                </div>
                <span className="team-count" aria-live="polite">{invitations.length}</span>
              </div>

              {createdInvitation ? (
                <div className="team-invitation-result">
                  <h4>Invitation created</h4>
                  <p>
                    <span>Invited email: </span>
                    <strong dir="auto">{createdInvitation.email}</strong>
                  </p>
                  <p>
                    Expires: {formatDate(createdInvitation.expiresAt, business.preferredLanguage)}
                  </p>
                  <p className="team-token-notice">
                    The token is available only in this result. Copy the link or token now; it
                    cannot be retrieved from the pending invitation list.
                  </p>
                  <div className="team-actions">
                    <button
                      className="team-button team-button-primary"
                      onClick={() => void handleCopy(
                        getInvitationLink(business.businessId, createdInvitation),
                        'Invitation link copied.',
                      )}
                      type="button"
                    >
                      Copy invitation link
                    </button>
                    <button
                      className="team-button"
                      onClick={() => void handleCopy(
                        createdInvitation.token,
                        'Invitation token copied.',
                      )}
                      type="button"
                    >
                      Copy token
                    </button>
                    <button
                      className="team-button"
                      onClick={() => {
                        setCreatedInvitation(null);
                        setSuccess('');
                        setCopyError('');
                      }}
                      type="button"
                    >
                      Done
                    </button>
                  </div>
                </div>
              ) : (
                <form className="team-invite-form" onSubmit={handleCreateInvitation}>
                  <h4>Invite a member</h4>
                  <label className="team-field">
                    <span>Email address</span>
                    <input
                      autoComplete="email"
                      dir="auto"
                      maxLength={254}
                      onChange={(event) => setEmail(event.target.value)}
                      required
                      type="email"
                      value={email}
                    />
                  </label>
                  <label className="team-field">
                    <span>Role</span>
                    <select
                      onChange={(event) => {
                        if (event.target.value === 'staff' || event.target.value === 'viewer') {
                          setInvitationRole(event.target.value);
                        }
                      }}
                      value={invitationRole}
                    >
                      <option value="staff">Staff</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  </label>
                  <button
                    className="team-button team-button-primary"
                    disabled={creating}
                    type="submit"
                  >
                    {creating ? 'Creating…' : 'Create invitation'}
                  </button>
                </form>
              )}

              <div className="team-pending-list">
                <h4>Pending invitations</h4>
                {invitations.length === 0 ? (
                  <div className="team-state">No pending invitations.</div>
                ) : (
                  <ul>
                    {invitations.map((invitation) => (
                      <li className="team-invitation" key={invitation.invitationId}>
                        <div className="team-invitation-details">
                          <strong dir="auto">{invitation.email}</strong>
                          <span>{formatRole(invitation.role)}</span>
                          <small>
                            Expires {formatDate(invitation.expiresAt, business.preferredLanguage)}
                          </small>
                        </div>
                        <button
                          className="team-button team-button-danger"
                          disabled={busyInvitationId === invitation.invitationId}
                          onClick={() => void handleRevokeInvitation(invitation)}
                          type="button"
                        >
                          {busyInvitationId === invitation.invitationId ? 'Revoking…' : 'Revoke'}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </section>
  );
}
