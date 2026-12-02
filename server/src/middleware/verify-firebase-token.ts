import type { RequestHandler } from 'express';
import type { AuthenticatedUser } from '../types/express';

interface FirebaseIdTokenClaims {
  uid: string;
  email?: string;
  email_verified?: boolean;
}

export type FirebaseIdTokenVerifier = (token: string) => Promise<FirebaseIdTokenClaims>;

export const createFirebaseTokenMiddleware = (
  verifyIdToken: FirebaseIdTokenVerifier,
): RequestHandler => async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    console.warn('[Auth] Missing or invalid Authorization header');
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }

  const token = authHeader.slice('Bearer '.length);
  if (token.split('.').length !== 3) {
    console.warn('[Auth] Token format invalid: not a JWT (expected 3 parts)');
    res.status(401).json({ success: false, message: 'Invalid token format' });
    return;
  }

  try {
    const decodedToken = await verifyIdToken(token);
    const user: AuthenticatedUser = {
      uid: decodedToken.uid,
      emailVerified: decodedToken.email_verified === true,
    };
    if (decodedToken.email !== undefined) user.email = decodedToken.email;
    req.user = user;
    next();
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
    const safeCode = typeof code === 'string' && /^auth\/[a-z-]+$/.test(code)
      ? code
      : 'unknown';

    console.warn('[Auth] Firebase ID token verification failed:', { code: safeCode });
    res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};
