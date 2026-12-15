import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import express from 'express';
import cors from 'cors';
import test from 'node:test';
import { createFirebaseTokenMiddleware } from '../middleware/verify-firebase-token';
import {
  RateLimitConfigError,
  composeAuthenticatedMiddleware,
  createAuthenticatedUidLimiter,
  createGlobalIpLimiter,
  loadRateLimitConfig,
  parsePositiveInteger,
  parseTrustProxy,
} from '../config/rate-limit-config';
import { createAssistantRouter } from './assistant';
import { AssistantService } from '../services/assistant-service';
import type { AssistantConversationStore } from '../services/assistant-conversation-store';
import type { BusinessStore } from '../services/business-store';
import type { ProductStore } from '../services/product-store';
import type { AIProvider, AIProviderRequest } from '../services/ai-provider';
import type {
  AssistantConversation,
  AssistantLanguage,
  AssistantMessage,
} from '../types/assistant';
import type {
  BusinessRecord,
  BusinessRole,
  BusinessWithRole,
  CreateBusinessInput,
} from '../types/business';
import type {
  CreateProductInput,
  ProductRecord,
  UpdateProductInput,
} from '../types/product';
import type { RequestHandler } from 'express';

const identities: Record<string, { uid: string; email: string; email_verified: boolean }> = {
  owner: { uid: 'owner-uid', email: 'owner@example.test', email_verified: true },
  staff: { uid: 'staff-uid', email: 'staff@example.test', email_verified: true },
};

function makeAuthenticate(): RequestHandler {
  return createFirebaseTokenMiddleware(async (token) => {
    const name = token.split('.').at(-1) ?? '';
    const identity = identities[name];
    if (!identity) throw new Error('Invalid test token.');
    return identity;
  });
}

function tokenFor(name: string): string {
  return `header.payload.${name}`;
}

interface WiredServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

async function startWiredServer(options: {
  globalLimit: number;
  authLimit: number;
  windowMs?: number;
}): Promise<WiredServer> {
  const windowMs = options.windowMs ?? 60_000;
  const authenticate = makeAuthenticate();
  const globalIpLimiter = createGlobalIpLimiter(windowMs, options.globalLimit);
  const authUidLimiter = createAuthenticatedUidLimiter(windowMs, options.authLimit);
  const authenticateWithRateLimit = composeAuthenticatedMiddleware(authenticate, authUidLimiter);

  const app = express();
  app.use(cors({ origin: 'http://localhost:5173' }));
  app.use('/api', globalIpLimiter);
  app.use(express.json({ limit: '32kb' }));
  app.get('/api/health', (_req, res) => {
    res.json({ success: true, message: 'SajiloDesk AI backend is running' });
  });
  app.get('/api/auth/me', authenticateWithRateLimit, (req, res) => {
    const user = req.user;
    if (!user) {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }
    res.json({ success: true, uid: user.uid, email: user.email });
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function get(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { headers });
}

test('global IP limiter enforces quota and returns sanitized 429 JSON', async () => {
  const fixture = await startWiredServer({ globalLimit: 2, authLimit: 100 });
  try {
    const first = await get(fixture.baseUrl, '/api/health');
    assert.equal(first.status, 200);
    const second = await get(fixture.baseUrl, '/api/health');
    assert.equal(second.status, 200);
    const third = await get(fixture.baseUrl, '/api/health');
    assert.equal(third.status, 429);
    const body = (await third.json()) as { success: boolean; message: string };
    assert.equal(body.success, false);
    assert.equal(typeof body.message, 'string');
    assert.ok(!('stack' in body));
  } finally {
    await fixture.close();
  }
});

test('authenticated UID limiter enforces per-user quota', async () => {
  const fixture = await startWiredServer({ globalLimit: 100, authLimit: 2 });
  try {
    const headers = { Authorization: `Bearer ${tokenFor('owner')}` };
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', headers)).status, 200);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', headers)).status, 200);
    const limited = await get(fixture.baseUrl, '/api/auth/me', headers);
    assert.equal(limited.status, 429);
    const body = (await limited.json()) as { success: boolean; message: string };
    assert.equal(body.success, false);
    assert.match(body.message, /account/i);
  } finally {
    await fixture.close();
  }
});

test('different UIDs on same IP have independent quotas', async () => {
  const fixture = await startWiredServer({ globalLimit: 100, authLimit: 2 });
  try {
    const ownerHeaders = { Authorization: `Bearer ${tokenFor('owner')}` };
    const staffHeaders = { Authorization: `Bearer ${tokenFor('staff')}` };
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', ownerHeaders)).status, 200);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', ownerHeaders)).status, 200);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', ownerHeaders)).status, 429);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', staffHeaders)).status, 200);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', staffHeaders)).status, 200);
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', staffHeaders)).status, 429);
  } finally {
    await fixture.close();
  }
});

test('unauthenticated requests skip UID limiter and still return 401 from auth', async () => {
  const fixture = await startWiredServer({ globalLimit: 100, authLimit: 1 });
  try {
    for (let i = 0; i < 3; i += 1) {
      const response = await get(fixture.baseUrl, '/api/auth/me');
      assert.equal(response.status, 401);
    }
    const ownerHeaders = { Authorization: `Bearer ${tokenFor('owner')}` };
    assert.equal((await get(fixture.baseUrl, '/api/auth/me', ownerHeaders)).status, 200);
  } finally {
    await fixture.close();
  }
});

test('public health endpoint requires no authentication', async () => {
  const fixture = await startWiredServer({ globalLimit: 100, authLimit: 100 });
  try {
    const response = await get(fixture.baseUrl, '/api/health');
    assert.equal(response.status, 200);
    const body = (await response.json()) as { success: boolean };
    assert.equal(body.success, true);
  } finally {
    await fixture.close();
  }
});

test('CORS preflight works and rate-limited responses carry CORS headers', async () => {
  const fixture = await startWiredServer({ globalLimit: 1, authLimit: 100 });
  try {
    const preflight = await fetch(`${fixture.baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
      },
    });
    assert.ok(preflight.status === 200 || preflight.status === 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');

    assert.equal((await get(fixture.baseUrl, '/api/health', { Origin: 'http://localhost:5173' })).status, 200);
    const limited = await get(fixture.baseUrl, '/api/health', { Origin: 'http://localhost:5173' });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.ok(limited.headers.get('ratelimit') || limited.headers.get('ratelimit-limit'));
  } finally {
    await fixture.close();
  }
});

test('parseTrustProxy accepts disabled, keywords, hops, IPs and CIDRs; rejects true and malformed values', () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy(''), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy('0'), false);
  assert.equal(parseTrustProxy('loopback'), 'loopback');
  assert.equal(parseTrustProxy('linklocal'), 'linklocal');
  assert.equal(parseTrustProxy('uniquelocal'), 'uniquelocal');
  assert.equal(parseTrustProxy('1'), 1);
  assert.equal(parseTrustProxy('2'), 2);
  assert.equal(parseTrustProxy('127.0.0.1'), '127.0.0.1');
  assert.equal(parseTrustProxy('2001:db8::1'), '2001:db8::1');
  assert.equal(parseTrustProxy('192.168.1.0/24'), '192.168.1.0/24');
  assert.equal(parseTrustProxy('2001:db8::/32'), '2001:db8::/32');

  assert.throws(() => parseTrustProxy('true'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('-1'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('1.5'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('999.999.999.999'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('192.168.1.0/33'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('2001:db8::/129'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('192.168.1.0/24/12'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('192.168.1.0/'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('/24'), RateLimitConfigError);
  assert.throws(() => parseTrustProxy('nonsense'), RateLimitConfigError);
});

test('parsePositiveInteger and loadRateLimitConfig validate env values with safe defaults', () => {
  assert.equal(parsePositiveInteger('X', undefined, 120), 120);
  assert.equal(parsePositiveInteger('X', '', 120), 120);
  assert.equal(parsePositiveInteger('X', '42', 120), 42);
  for (const bad of ['0', '-1', '1.5', 'abc', '9007199254740993']) {
    assert.throws(() => parsePositiveInteger('X', bad, 120), RateLimitConfigError, bad);
  }

  const defaults = loadRateLimitConfig({});
  assert.deepEqual(defaults, {
    trustProxy: false,
    globalWindowMs: 60_000,
    globalMax: 120,
    authWindowMs: 60_000,
    authMax: 200,
  });

  const custom = loadRateLimitConfig({
    TRUST_PROXY: 'loopback',
    RATE_LIMIT_WINDOW_MS: '30000',
    RATE_LIMIT_MAX: '50',
    AUTH_RATE_LIMIT_WINDOW_MS: '30000',
    AUTH_RATE_LIMIT_MAX: '75',
  });
  assert.equal(custom.trustProxy, 'loopback');
  assert.equal(custom.globalMax, 50);
  assert.equal(custom.authMax, 75);

  assert.throws(() => loadRateLimitConfig({ TRUST_PROXY: 'true' }), RateLimitConfigError);
  assert.throws(() => loadRateLimitConfig({ RATE_LIMIT_MAX: '0' }), RateLimitConfigError);
  assert.throws(() => loadRateLimitConfig({ AUTH_RATE_LIMIT_MAX: '-5' }), RateLimitConfigError);
});

test('startup config failure exits child process with code 1 on invalid TRUST_PROXY', () => {
  const here = __dirname;
  const serverRoot = join(here, '..', '..');
  const tsxCli = join(serverRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script =
    "import { loadRateLimitConfig } from './src/config/rate-limit-config.ts';" +
    'try { loadRateLimitConfig({ TRUST_PROXY: process.env.TRUST_PROXY }); }' +
    "catch (e) { console.error('[Config] ' + e.message); process.exit(1); }";
  const result = spawnSync(process.execPath, [tsxCli, '-e', script], {
    cwd: serverRoot,
    encoding: 'utf8',
    env: { ...process.env, TRUST_PROXY: 'true' },
    timeout: 30_000,
  });
  assert.equal(result.status, 1);
  assert.match(`${result.stderr}${result.stdout}`, /TRUST_PROXY/);
});

class InMemoryBusinessStore implements BusinessStore {
  private readonly memberships = new Map<string, BusinessRole>();
  private readonly businesses = new Map<string, BusinessRecord>([
    ['business-one', {
      businessId: 'business-one',
      name: 'Sajilo Retail Store',
      businessType: 'retail',
      country: 'Nepal',
      preferredLanguage: 'en',
    }],
  ]);

  addMembership(businessId: string, uid: string, role: BusinessRole): void {
    this.memberships.set(`${businessId}:${uid}`, role);
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error('Not used by rate-limit tests');
  }

  async listBusinessesForUser(_uid: string): Promise<BusinessWithRole[]> {
    return [];
  }

  async getBusiness(businessId: string): Promise<BusinessRecord | null> {
    return this.businesses.get(businessId) ?? null;
  }

  async getMembershipRole(businessId: string, uid: string): Promise<BusinessRole | null> {
    return this.memberships.get(`${businessId}:${uid}`) ?? null;
  }
}

class InMemoryProductStore implements ProductStore {
  async createProduct(_businessId: string, _input: CreateProductInput): Promise<ProductRecord> {
    throw new Error('Not used by rate-limit tests');
  }

  async listProducts(_businessId: string): Promise<ProductRecord[]> {
    return [];
  }

  async getProduct(_businessId: string, _productId: string): Promise<ProductRecord | null> {
    return null;
  }

  async updateProduct(
    _businessId: string,
    _productId: string,
    _input: UpdateProductInput,
  ): Promise<ProductRecord | null> {
    return null;
  }

  async deleteProduct(_businessId: string, _productId: string): Promise<boolean> {
    return false;
  }
}

class InMemoryConversationStore implements AssistantConversationStore {
  private readonly conversations = new Map<string, AssistantConversation>();
  private readonly messages = new Map<string, AssistantMessage[]>();
  private nextId = 0;
  private clock = Date.UTC(2026, 0, 1);

  private key(businessId: string, conversationId: string): string {
    return `${businessId}:${conversationId}`;
  }

  private timestamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  async createConversation(businessId: string): Promise<AssistantConversation> {
    const conversationId = `conversation-${++this.nextId}`;
    const conversation: AssistantConversation = {
      conversationId,
      title: 'New conversation',
      createdAt: this.timestamp(),
      updatedAt: this.timestamp(),
    };
    this.conversations.set(this.key(businessId, conversationId), conversation);
    this.messages.set(this.key(businessId, conversationId), []);
    return conversation;
  }

  async listConversations(businessId: string): Promise<AssistantConversation[]> {
    return [...this.conversations.values()].filter((c) => c.conversationId.startsWith('conversation') && businessId === 'business-one');
  }

  async getConversation(
    businessId: string,
    conversationId: string,
  ): Promise<AssistantConversation | null> {
    return this.conversations.get(this.key(businessId, conversationId)) ?? null;
  }

  async listMessages(
    businessId: string,
    conversationId: string,
    limit: number,
  ): Promise<AssistantMessage[]> {
    return (this.messages.get(this.key(businessId, conversationId)) ?? []).slice(-limit);
  }

  async createPendingUserMessage(
    businessId: string,
    conversationId: string,
    content: string,
    language: AssistantLanguage,
  ): Promise<AssistantMessage> {
    const message: AssistantMessage = {
      messageId: `message-${++this.nextId}`,
      role: 'user',
      content,
      language,
      createdAt: this.timestamp(),
      status: 'pending',
    };
    this.messages.get(this.key(businessId, conversationId))?.push(message);
    return message;
  }

  async completeTurn(
    businessId: string,
    conversationId: string,
    userMessageId: string,
    userContent: string,
    assistantContent: string,
    assistantLanguage: AssistantLanguage,
  ): Promise<AssistantMessage> {
    const key = this.key(businessId, conversationId);
    const messages = this.messages.get(key);
    const conversation = this.conversations.get(key);
    if (!messages || !conversation) throw new Error('Conversation not found');
    const userMessage = messages.find((m) => m.messageId === userMessageId);
    if (!userMessage) throw new Error('User message not found');
    userMessage.status = 'complete';
    conversation.title = conversation.title === 'New conversation' ? userContent.slice(0, 80) : conversation.title;
    conversation.updatedAt = this.timestamp();
    const reply: AssistantMessage = {
      messageId: `message-${++this.nextId}`,
      role: 'assistant',
      content: assistantContent,
      language: assistantLanguage,
      createdAt: this.timestamp(),
      status: 'complete',
    };
    messages.push(reply);
    return reply;
  }

  async markUserMessageFailed(
    businessId: string,
    conversationId: string,
    userMessageId: string,
  ): Promise<void> {
    const messages = this.messages.get(this.key(businessId, conversationId));
    if (!messages) return;
    const message = messages.find((m) => m.messageId === userMessageId);
    if (message) message.status = 'failed';
  }
}

class StubProvider implements AIProvider {
  assertConfigured(): void {}
  async generateResponse(_request: AIProviderRequest): Promise<string> {
    return 'Hello!';
  }
}

test('existing Assistant 10/min message limiter remains effective under global+UID layers', async () => {
  const businessStore = new InMemoryBusinessStore();
  businessStore.addMembership('business-one', 'owner-uid', 'owner');
  const service = new AssistantService(
    new InMemoryConversationStore(),
    businessStore,
    new InMemoryProductStore(),
    new StubProvider(),
  );
  const authenticate = makeAuthenticate();
  const authenticateWithRateLimit = composeAuthenticatedMiddleware(
    authenticate,
    createAuthenticatedUidLimiter(60_000, 200),
  );

  const app = express();
  app.use(cors({ origin: 'http://localhost:5173' }));
  app.use('/api', createGlobalIpLimiter(60_000, 120));
  app.use(express.json({ limit: '32kb' }));
  app.use(
    '/api/businesses/:businessId/assistant',
    createAssistantRouter(service, businessStore, authenticateWithRateLimit, { limit: 2, windowMs: 60_000 }),
  );

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/api/businesses/business-one/assistant`;
  const headers = {
    Authorization: `Bearer ${tokenFor('owner')}`,
    'Content-Type': 'application/json',
  };
  try {
    const created = await fetch(`${baseUrl}/conversations`, { method: 'POST', headers, body: '{}' });
    assert.equal(created.status, 201);
    const { conversation } = (await created.json()) as { conversation: AssistantConversation };

    for (let i = 0; i < 2; i += 1) {
      const sent = await fetch(`${baseUrl}/conversations/${conversation.conversationId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: `hello ${i}` }),
      });
      assert.equal(sent.status, 201);
    }

    const limited = await fetch(`${baseUrl}/conversations/${conversation.conversationId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: 'one too many' }),
    });
    assert.equal(limited.status, 429);
    const body = (await limited.json()) as { success: boolean; message: string };
    assert.equal(body.success, false);
    assert.match(body.message, /assistant messages/i);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
