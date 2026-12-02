import type { BusinessRole } from './business';

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  emailVerified?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      businessMembership?: {
        businessId: string;
        role: BusinessRole;
      };
    }
  }
}

export {};
