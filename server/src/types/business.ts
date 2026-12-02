export const BUSINESS_TYPES = ['retail', 'education', 'restaurant', 'other'] as const;
export const PREFERRED_LANGUAGES = ['ne', 'en', 'ne-en'] as const;
export const BUSINESS_ROLES = ['owner', 'admin', 'staff', 'viewer'] as const;
export const INVITATION_ROLES = ['staff', 'viewer'] as const;

export type BusinessType = (typeof BUSINESS_TYPES)[number];
export type PreferredLanguage = (typeof PREFERRED_LANGUAGES)[number];
export type BusinessRole = (typeof BUSINESS_ROLES)[number];
export type InvitationRole = (typeof INVITATION_ROLES)[number];

export interface CreateBusinessInput {
  name: string;
  businessType: BusinessType;
  country: string;
  preferredLanguage: PreferredLanguage;
}

export interface BusinessRecord extends CreateBusinessInput {
  businessId: string;
}

export interface BusinessWithRole extends BusinessRecord {
  role: BusinessRole;
}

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
