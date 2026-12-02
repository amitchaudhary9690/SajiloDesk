import type { User } from 'firebase/auth';
import type { BusinessRole } from './business-api';

export type InvitationRole = 'staff' | 'viewer';

export interface BusinessMember {
  uid: string;
  role: BusinessRole;
  createdAt?: string;
  updatedAt?: string;
}

export interface BusinessInvitation {
  invitationId: string;
  email: string;
  role: InvitationRole;
  createdAt: string;
  expiresAt: string;
}

export interface CreatedBusinessInvitation extends BusinessInvitation {
  token: string;
}

export interface TeamApiValidationIssue {
  field: string;
  message: string;
}

export class TeamApiError extends Error {
  readonly status: number;
  readonly errors: TeamApiValidationIssue[];

  constructor(
    message: string,
    status: number,
    errors: TeamApiValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'TeamApiError';
    this.status = status;
    this.errors = errors;
  }
}

const BUSINESS_ROLES: readonly BusinessRole[] = ['owner', 'admin', 'staff', 'viewer'];
const INVITATION_ROLES: readonly InvitationRole[] = ['staff', 'viewer'];
const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function isBusinessRole(value: unknown): value is BusinessRole {
  return typeof value === 'string' && BUSINESS_ROLES.some((role) => role === value);
}

function isInvitationRole(value: unknown): value is InvitationRole {
  return typeof value === 'string' && INVITATION_ROLES.some((role) => role === value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function parseValidationIssues(value: unknown): TeamApiValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((issue) => {
    if (
      !isRecord(issue) ||
      typeof issue.field !== 'string' ||
      typeof issue.message !== 'string'
    ) {
      return [];
    }
    return [{ field: issue.field, message: issue.message }];
  });
}

async function request(
  user: User,
  businessId: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}${path}`,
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
    throw new TeamApiError('The server returned an invalid response.', response.status);
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The team request failed.';
    throw new TeamApiError(
      message,
      response.status,
      isRecord(payload) ? parseValidationIssues(payload.errors) : [],
    );
  }

  return payload;
}

function requireSuccess(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload) || payload.success !== true) {
    throw new Error('The server returned invalid team data.');
  }
  return payload;
}

function parseMember(value: unknown): BusinessMember {
  if (
    !isRecord(value) ||
    typeof value.uid !== 'string' ||
    !isBusinessRole(value.role) ||
    !(value.createdAt === undefined || isIsoDate(value.createdAt)) ||
    !(value.updatedAt === undefined || isIsoDate(value.updatedAt))
  ) {
    throw new Error('The server returned invalid member data.');
  }

  return {
    uid: value.uid,
    role: value.role,
    ...(typeof value.createdAt === 'string' ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
  };
}

function parseInvitation(value: unknown): BusinessInvitation {
  if (
    !isRecord(value) ||
    typeof value.invitationId !== 'string' ||
    typeof value.email !== 'string' ||
    !isInvitationRole(value.role) ||
    !isIsoDate(value.createdAt) ||
    !isIsoDate(value.expiresAt)
  ) {
    throw new Error('The server returned invalid invitation data.');
  }

  return {
    invitationId: value.invitationId,
    email: value.email,
    role: value.role,
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
  };
}

function parseCreatedInvitation(value: unknown): CreatedBusinessInvitation {
  const invitation = parseInvitation(value);
  if (typeof value !== 'object' || value === null) {
    throw new Error('The server returned invalid invitation data.');
  }
  const token = Reflect.get(value, 'token');
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('The server returned invalid invitation data.');
  }
  return { ...invitation, token };
}

export async function listBusinessMembers(
  user: User,
  businessId: string,
): Promise<BusinessMember[]> {
  const payload = requireSuccess(await request(user, businessId, '/members'));
  if (!Array.isArray(payload.members)) {
    throw new Error('The server returned invalid member data.');
  }
  return payload.members.map(parseMember);
}

export async function listInvitations(
  user: User,
  businessId: string,
): Promise<BusinessInvitation[]> {
  const payload = requireSuccess(await request(user, businessId, '/invitations'));
  if (!Array.isArray(payload.invitations)) {
    throw new Error('The server returned invalid invitation data.');
  }
  return payload.invitations.map(parseInvitation);
}

export async function createInvitation(
  user: User,
  businessId: string,
  input: { email: string; role: InvitationRole },
): Promise<CreatedBusinessInvitation> {
  const payload = requireSuccess(await request(user, businessId, '/invitations', {
    method: 'POST',
    body: JSON.stringify(input),
  }));
  return parseCreatedInvitation(payload.invitation);
}

export async function acceptInvitation(
  user: User,
  businessId: string,
  invitationId: string,
  token: string,
): Promise<BusinessMember> {
  const payload = requireSuccess(await request(
    user,
    businessId,
    `/invitations/${encodeURIComponent(invitationId)}/accept`,
    {
      method: 'POST',
      body: JSON.stringify({ token }),
    },
  ));
  return parseMember(payload.member);
}

export async function revokeInvitation(
  user: User,
  businessId: string,
  invitationId: string,
): Promise<void> {
  requireSuccess(await request(
    user,
    businessId,
    `/invitations/${encodeURIComponent(invitationId)}/revoke`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  ));
}

export async function changeMemberRole(
  user: User,
  businessId: string,
  memberUid: string,
  role: BusinessRole,
): Promise<BusinessMember> {
  const payload = requireSuccess(await request(
    user,
    businessId,
    `/members/${encodeURIComponent(memberUid)}/role`,
    {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    },
  ));
  return parseMember(payload.member);
}

export async function removeBusinessMember(
  user: User,
  businessId: string,
  memberUid: string,
): Promise<void> {
  requireSuccess(await request(
    user,
    businessId,
    `/members/${encodeURIComponent(memberUid)}`,
    { method: 'DELETE' },
  ));
}
