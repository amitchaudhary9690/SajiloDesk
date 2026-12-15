import net from 'node:net';
import type { RequestHandler } from 'express';
import { rateLimit, type Options } from 'express-rate-limit';

export class RateLimitConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitConfigError';
  }
}

export type TrustProxyValue = boolean | number | string;

const PROXY_KEYWORDS = ['loopback', 'linklocal', 'uniquelocal'] as const;

export function parseTrustProxy(rawValue: string | undefined): TrustProxyValue {
  const value = rawValue?.trim();
  if (!value || value === 'false' || value === '0') return false;
  if (value === 'true') {
    throw new RateLimitConfigError(
      "TRUST_PROXY cannot be set to 'true'. Permissive proxy trust would let any client spoof X-Forwarded-For and bypass IP-based rate limiting. Use a hop count (e.g. '1'), 'loopback', or a specific IP/CIDR instead.",
    );
  }
  if ((PROXY_KEYWORDS as readonly string[]).includes(value)) return value;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops <= 0 || !Number.isSafeInteger(hops)) {
      throw new RateLimitConfigError(`TRUST_PROXY hop count must be a positive safe integer, got '${value}'.`);
    }
    return hops;
  }
  if (value.includes('/')) {
    const parts = value.split('/');
    if (parts.length !== 2) {
      throw new RateLimitConfigError(`TRUST_PROXY CIDR must contain exactly one '/': '${value}'.`);
    }
    const [ipPart, prefixPart] = parts;
    if (!ipPart || !prefixPart || !/^\d+$/.test(prefixPart)) {
      throw new RateLimitConfigError(`TRUST_PROXY CIDR prefix must be non-empty digits: '${value}'.`);
    }
    const ipVersion = net.isIP(ipPart);
    const prefix = Number(prefixPart);
    const valid =
      (ipVersion === 4 && prefix >= 0 && prefix <= 32) ||
      (ipVersion === 6 && prefix >= 0 && prefix <= 128);
    if (!valid) {
      throw new RateLimitConfigError(`Invalid TRUST_PROXY CIDR range or address: '${value}'.`);
    }
    return value;
  }
  if (net.isIP(value) !== 0) return value;
  throw new RateLimitConfigError(
    `Invalid TRUST_PROXY value '${value}'. Expected 'false', '0', a positive hop count, 'loopback' | 'linklocal' | 'uniquelocal', an IP address, or an IP CIDR range.`,
  );
}

export function parsePositiveInteger(
  name: string,
  rawValue: string | undefined,
  defaultValue: number,
): number {
  if (rawValue === undefined || rawValue.trim() === '') return defaultValue;
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RateLimitConfigError(`${name} must be a positive integer, got: '${rawValue}'.`);
  }
  const parsed = Number(trimmed);
  if (parsed <= 0 || !Number.isSafeInteger(parsed)) {
    throw new RateLimitConfigError(`${name} must be a positive safe integer, got: '${rawValue}'.`);
  }
  return parsed;
}

export interface RateLimitConfig {
  trustProxy: TrustProxyValue;
  globalWindowMs: number;
  globalMax: number;
  authWindowMs: number;
  authMax: number;
}

export function loadRateLimitConfig(
  env: Record<string, string | undefined> = process.env,
): RateLimitConfig {
  return {
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    globalWindowMs: parsePositiveInteger('RATE_LIMIT_WINDOW_MS', env.RATE_LIMIT_WINDOW_MS, 60_000),
    globalMax: parsePositiveInteger('RATE_LIMIT_MAX', env.RATE_LIMIT_MAX, 120),
    authWindowMs: parsePositiveInteger('AUTH_RATE_LIMIT_WINDOW_MS', env.AUTH_RATE_LIMIT_WINDOW_MS, 60_000),
    authMax: parsePositiveInteger('AUTH_RATE_LIMIT_MAX', env.AUTH_RATE_LIMIT_MAX, 200),
  };
}

export function createGlobalIpLimiter(windowMs: number, limit: number): RequestHandler {
  const options: Partial<Options> = {
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ success: false, message: 'Too many requests. Please slow down.' });
    },
  };
  return rateLimit(options);
}

export function createAuthenticatedUidLimiter(windowMs: number, limit: number): RequestHandler {
  const options: Partial<Options> = {
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => !req.user?.uid,
    keyGenerator: (req) => req.user?.uid as string,
    handler: (_req, res) => {
      res.status(429).json({ success: false, message: 'Too many requests for this account. Please slow down.' });
    },
  };
  return rateLimit(options);
}

export function composeAuthenticatedMiddleware(
  authenticate: RequestHandler,
  uidLimiter: RequestHandler,
): RequestHandler {
  return (req, res, next) => {
    authenticate(req, res, (authError) => {
      if (authError) {
        next(authError);
        return;
      }
      uidLimiter(req, res, next);
    });
  };
}
