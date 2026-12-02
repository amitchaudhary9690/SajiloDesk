import { z } from 'zod';
import {
  BUSINESS_ROLES,
  BUSINESS_TYPES,
  INVITATION_ROLES,
  PREFERRED_LANGUAGES,
} from '../types/business';

export const businessRoleSchema = z.enum(BUSINESS_ROLES);

export const createBusinessSchema = z.object({
  name: z.string().trim().min(1).max(120),
  businessType: z.enum(BUSINESS_TYPES),
  country: z.string().trim().min(1).max(100).default('Nepal'),
  preferredLanguage: z.enum(PREFERRED_LANGUAGES).default('ne-en'),
}).strict();

export const businessIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const businessMemberUidSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const businessInvitationIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const createBusinessInvitationSchema = z.object({
  email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
  role: z.enum(INVITATION_ROLES),
}).strict();

export const acceptBusinessInvitationSchema = z.object({
  token: z.string().regex(/^[A-Fa-f0-9]{64}$/),
}).strict();

export const updateBusinessMemberRoleSchema = z.object({
  role: businessRoleSchema,
}).strict();

export const emptyBusinessMembershipRequestSchema = z.object({}).strict();

export const businessRecordSchema = z.object({
  businessId: businessIdSchema,
  name: z.string().trim().min(1).max(120),
  businessType: z.enum(BUSINESS_TYPES),
  country: z.string().trim().min(1).max(100),
  preferredLanguage: z.enum(PREFERRED_LANGUAGES),
});
