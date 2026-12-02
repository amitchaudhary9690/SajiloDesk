import type { User } from 'firebase/auth';

export const BUSINESS_TYPES = ['retail', 'education', 'restaurant', 'other'] as const;
export const PREFERRED_LANGUAGES = ['ne', 'en', 'ne-en'] as const;
export const BUSINESS_ROLES = ['owner', 'admin', 'staff', 'viewer'] as const;

export type BusinessType = (typeof BUSINESS_TYPES)[number];
export type PreferredLanguage = (typeof PREFERRED_LANGUAGES)[number];
export type BusinessRole = (typeof BUSINESS_ROLES)[number];

export interface BusinessWithRole {
  businessId: string;
  name: string;
  businessType: BusinessType;
  country: string;
  preferredLanguage: PreferredLanguage;
  role: BusinessRole;
}

export interface CreateBusinessInput {
  name: string;
  businessType: BusinessType;
  country: string;
  preferredLanguage: PreferredLanguage;
}

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function isBusinessType(value: unknown): value is BusinessType {
  return typeof value === 'string' && (BUSINESS_TYPES as readonly string[]).includes(value);
}

function isPreferredLanguage(value: unknown): value is PreferredLanguage {
  return typeof value === 'string' && (PREFERRED_LANGUAGES as readonly string[]).includes(value);
}

function isBusinessRole(value: unknown): value is BusinessRole {
  return typeof value === 'string' && (BUSINESS_ROLES as readonly string[]).includes(value);
}

async function request(user: User, path: string, init?: RequestInit): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      ...init?.headers,
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('The server returned an invalid response.');
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The business request failed.';
    throw new Error(message);
  }

  return payload;
}

function parseBusiness(value: unknown): BusinessWithRole {
  if (
    !isRecord(value) ||
    typeof value.businessId !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.country !== 'string' ||
    !isBusinessType(value.businessType) ||
    !isPreferredLanguage(value.preferredLanguage) ||
    !isBusinessRole(value.role)
  ) {
    throw new Error('The server returned invalid business data.');
  }

  return {
    businessId: value.businessId,
    name: value.name,
    businessType: value.businessType,
    country: value.country,
    preferredLanguage: value.preferredLanguage,
    role: value.role,
  };
}

export async function getUserBusinesses(user: User): Promise<BusinessWithRole[]> {
  const payload = await request(user, '/businesses');
  if (!isRecord(payload) || !Array.isArray(payload.businesses)) {
    throw new Error('The server returned invalid business data.');
  }
  return payload.businesses.map(parseBusiness);
}

export async function createBusiness(
  user: User,
  input: CreateBusinessInput,
): Promise<BusinessWithRole> {
  const payload = await request(user, '/businesses', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!isRecord(payload)) {
    throw new Error('The server returned invalid business data.');
  }
  return parseBusiness(payload.business);
}
