import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import express from 'express';
import test from 'node:test';
import { APIError } from 'openai';
import { createFirebaseTokenMiddleware } from '../middleware/verify-firebase-token';
import type { BusinessStore } from '../services/business-store';
import type {
  AssistantConversationStore,
} from '../services/assistant-conversation-store';
import {
  AIProviderConfigurationError,
  AIProviderRequestError,
  type AIProvider,
  type AIProviderRequest,
} from '../services/ai-provider';
import { AssistantService } from '../services/assistant-service';
import { OpenAIProvider } from '../services/openai-provider';
import type { ProductStore } from '../services/product-store';
import { detectAssistantLanguage } from '../services/assistant-knowledge';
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
import { createAssistantRouter } from './assistant';

class InMemoryBusinessStore implements BusinessStore {
  private readonly memberships = new Map<string, BusinessRole>();
  private readonly businesses = new Map<string, BusinessRecord>([
    ['business-one', {
      businessId: 'business-one',
      name: 'Sajilo Retail Store',
      businessType: 'retail',
      country: 'Nepal',
      preferredLanguage: 'ne-en',
    }],
    ['business-two', {
      businessId: 'business-two',
      name: 'Second Business',
      businessType: 'retail',
      country: 'Nepal',
      preferredLanguage: 'en',
    }],
  ]);

  addMembership(businessId: string, uid: string, role: BusinessRole): void {
    this.memberships.set(`${businessId}:${uid}`, role);
  }

  async createBusiness(_uid: string, _input: CreateBusinessInput): Promise<BusinessRecord> {
    throw new Error('Not used by assistant tests');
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
  products = new Map<string, ProductRecord[]>();
  listCalls = 0;

  async createProduct(_businessId: string, _input: CreateProductInput): Promise<ProductRecord> {
    throw new Error('Not used by assistant tests');
  }

  async listProducts(businessId: string): Promise<ProductRecord[]> {
    this.listCalls += 1;
    return this.products.get(businessId) ?? [];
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

class InMemoryAssistantConversationStore implements AssistantConversationStore {
  private readonly conversations = new Map<string, AssistantConversation>();
  private readonly messages = new Map<string, AssistantMessage[]>();
  private nextId = 0;
  private clock = Date.UTC(2026, 0, 1);

  private nextTimestamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private key(businessId: string, conversationId: string): string {
    return `${businessId}:${conversationId}`;
  }

  async createConversation(businessId: string): Promise<AssistantConversation> {
    const conversationId = `conversation-${++this.nextId}`;
    const timestamp = this.nextTimestamp();
    const conversation: AssistantConversation = {
      conversationId,
      title: 'New conversation',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.conversations.set(this.key(businessId, conversationId), conversation);
    this.messages.set(this.key(businessId, conversationId), []);
    return conversation;
  }

  async listConversations(businessId: string): Promise<AssistantConversation[]> {
    return [...this.conversations.entries()]
      .filter(([key]) => key.startsWith(`${businessId}:`))
      .map(([, conversation]) => conversation)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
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
      createdAt: this.nextTimestamp(),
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
    const conversation = this.conversations.get(key);
    const messages = this.messages.get(key);
    if (!conversation || !messages) {
      throw new Error('Conversation not found');
    }

    const userMessageIndex = messages.findIndex((message) => message.messageId === userMessageId);
    if (userMessageIndex < 0) {
      throw new Error('User message not found');
    }
    messages[userMessageIndex] = { ...messages[userMessageIndex], status: 'complete' };
    const updatedAt = this.nextTimestamp();
    this.conversations.set(key, {
      ...conversation,
      title: conversation.title === 'New conversation'
        ? userContent.slice(0, 80)
        : conversation.title,
      updatedAt,
    });

    const assistantMessage: AssistantMessage = {
      messageId: `message-${++this.nextId}`,
      role: 'assistant',
      content: assistantContent,
      language: assistantLanguage,
      createdAt: this.nextTimestamp(),
      status: 'complete',
    };
    messages.push(assistantMessage);
    return assistantMessage;
  }

  async markUserMessageFailed(
    businessId: string,
    conversationId: string,
    userMessageId: string,
  ): Promise<void> {
    const messages = this.messages.get(this.key(businessId, conversationId));
    const index = messages?.findIndex((message) => message.messageId === userMessageId) ?? -1;
    if (messages && index >= 0) {
      messages[index] = { ...messages[index], status: 'failed' };
    }
  }
}

class MockAIProvider implements AIProvider {
  configured = true;
  response = 'Hello!';
  failure: Error | null = null;
  requests: AIProviderRequest[] = [];

  assertConfigured(): void {
    if (!this.configured) {
      throw new AIProviderConfigurationError();
    }
  }

  async generateResponse(request: AIProviderRequest): Promise<string> {
    this.requests.push(request);
    if (this.failure) {
      throw this.failure;
    }
    return this.response;
  }
}

interface TestServer {
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}

interface TestFixture extends TestServer {
  businessStore: InMemoryBusinessStore;
  productStore: InMemoryProductStore;
  conversationStore: InMemoryAssistantConversationStore;
  provider: MockAIProvider;
}

const tokens = new Map([
  ['owner-token', 'owner-uid'],
  ['staff-token', 'staff-uid'],
  ['viewer-token', 'viewer-uid'],
  ['other-token', 'other-uid'],
]);

async function startTestServer(
  rateLimitOptions: { limit?: number; windowMs?: number } = {},
): Promise<TestFixture> {
  const businessStore = new InMemoryBusinessStore();
  businessStore.addMembership('business-one', 'owner-uid', 'owner');
  businessStore.addMembership('business-one', 'staff-uid', 'staff');
  businessStore.addMembership('business-one', 'viewer-uid', 'viewer');
  businessStore.addMembership('business-two', 'other-uid', 'owner');
  const productStore = new InMemoryProductStore();
  productStore.products.set('business-one', [{
    productId: 'internal-product-id',
    name: 'Himalayan Tea',
    description: 'Locally grown black tea',
    category: 'Tea',
    price: 250,
    stockQuantity: 12,
    reservedQuantity: 0,
    unit: 'piece',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }, {
    productId: 'inactive-product-id',
    name: 'Hidden Product',
    price: 999,
    stockQuantity: 100,
    reservedQuantity: 0,
    unit: 'piece',
    isActive: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }]);
  const conversationStore = new InMemoryAssistantConversationStore();
  const provider = new MockAIProvider();
  const assistantService = new AssistantService(
    conversationStore,
    businessStore,
    productStore,
    provider,
  );
  const authenticate = createFirebaseTokenMiddleware(async (token) => {
    const uid = tokens.get(token.split('.')[2] ?? '');
    if (!uid) {
      throw Object.assign(new Error('invalid token'), { code: 'auth/invalid-id-token' });
    }
    return { uid };
  });
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use(
    '/api/businesses/:businessId/assistant',
    createAssistantRouter(assistantService, businessStore, authenticate, rateLimitOptions),
  );

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}/api/businesses`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
    businessStore,
    productStore,
    conversationStore,
    provider,
  };
}

async function request(
  baseUrl: string,
  businessId: string,
  path: string,
  method: string,
  token?: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer header.payload.${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  return fetch(
    `${baseUrl}/${businessId}/assistant${path}`,
    {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
}

async function createConversation(
  fixture: TestFixture,
  businessId = 'business-one',
  token = 'owner-token',
): Promise<AssistantConversation> {
  const response = await request(
    fixture.baseUrl,
    businessId,
    '/conversations',
    'POST',
    token,
    {},
  );
  assert.equal(response.status, 201);
  return (await response.json() as { conversation: AssistantConversation }).conversation;
}

test('detects Nepali, English, and mixed-language customer messages', () => {
  assert.equal(detectAssistantLanguage('यो सामान उपलब्ध छ?'), 'ne');
  assert.equal(detectAssistantLanguage('Is this item available?'), 'en');
  assert.equal(detectAssistantLanguage('यो item available छ?'), 'ne-en');
  assert.equal(detectAssistantLanguage('Tapai sanga tea chha?'), 'ne-en');
});

test('OpenAI adapter fails configuration validation when its key is missing', () => {
  assert.throws(
    () => new OpenAIProvider('').assertConfigured(),
    AIProviderConfigurationError,
  );
});

test('OpenAI provider logs safe failure metadata without secrets or customer content', async () => {
  const sensitiveValues = [
    'sk-test-secret',
    'private customer message',
    'Bearer private-token',
    'customer@example.com',
  ];
  const apiError = APIError.generate(
    401,
    {
      error: {
        message: sensitiveValues.join(' '),
        code: 'invalid_api_key',
        type: 'authentication_error',
        client_email: 'customer@example.com',
      },
    },
    sensitiveValues.join(' '),
    new Headers({ 'x-request-id': 'req_safe_123' }),
  );
  const diagnostics: unknown[] = [];
  const provider = new OpenAIProvider(
    'sk-test-secret',
    'gpt-5.5',
    async () => {
      throw apiError;
    },
    (diagnostic) => diagnostics.push(diagnostic),
  );

  await assert.rejects(
    provider.generateResponse({ instructions: 'private customer message', messages: [] }),
    AIProviderRequestError,
  );
  assert.deepEqual(diagnostics, [{
    category: 'openai_api_error',
    status: 401,
    code: 'invalid_api_key',
    type: 'authentication_error',
    requestId: 'req_safe_123',
  }]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /sk-test-secret|private customer message|Bearer|customer@example\.com/);
});

test('authenticated members can create conversations and persist grounded message turns', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  fixture.provider.response = 'Himalayan Tea costs NPR 250 and has 12 pieces in stock.';

  const conversation = await createConversation(fixture);
  const sendResponse = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'यो चियाको मूल्य कति हो?' },
  );
  assert.equal(sendResponse.status, 201);
  const turn = await sendResponse.json() as {
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
  };
  assert.equal(turn.userMessage.status, 'complete');
  assert.equal(turn.userMessage.language, 'ne');
  assert.equal(turn.assistantMessage.content, fixture.provider.response);
  assert.match(fixture.provider.requests[0].instructions, /Sajilo Retail Store/);
  assert.match(fixture.provider.requests[0].instructions, /Himalayan Tea/);
  assert.doesNotMatch(fixture.provider.requests[0].instructions, /Hidden Product/);
  assert.doesNotMatch(fixture.provider.requests[0].instructions, /internal-product-id/);
  assert.equal(fixture.productStore.listCalls, 1);

  const messagesResponse = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'GET',
    'owner-token',
  );
  assert.equal(messagesResponse.status, 200);
  const messages = (await messagesResponse.json() as { messages: AssistantMessage[] }).messages;
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant']);
  assert.ok(messages.every((message) => message.createdAt !== '2020-01-01T00:00:00.000Z'));

  const listResponse = await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'GET',
    'owner-token',
  );
  assert.equal(listResponse.status, 200);
  const listed = (await listResponse.json() as { conversations: AssistantConversation[] }).conversations;
  assert.equal(listed[0].title, 'यो चियाको मूल्य कति हो?');
});

test('refreshes current product facts for each question and rejects invented stock or prices', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  const conversation = await createConversation(fixture);

  fixture.provider.response = 'Himalayan Tea costs NPR 250 and has 12 pieces in stock.';
  const first = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'What is the price and stock?' },
  );
  assert.equal(first.status, 201);

  fixture.productStore.products.set('business-one', [{
    productId: 'internal-product-id',
    name: 'Himalayan Tea',
    price: 300,
    stockQuantity: 4,
    reservedQuantity: 0,
    unit: 'piece',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  }]);
  fixture.provider.response = 'Himalayan Tea costs NPR 250 and has 12 pieces in stock.';
  const second = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Is the old stock information still correct?' },
  );
  assert.equal(second.status, 201);
  const turn = await second.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /currently available/i);
  assert.match(fixture.provider.requests[1].instructions, /"price":300/);
  assert.match(fixture.provider.requests[1].instructions, /"stockQuantity":4/);
  assert.equal(fixture.productStore.listCalls, 2);
});

test('missing product facts produce an unavailable response instead of a guess', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  fixture.productStore.products.set('business-one', []);
  fixture.provider.response = 'Himalayan Tea costs NPR 250.';
  const conversation = await createConversation(fixture);

  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'What is the price of Himalayan Tea?' },
  );
  assert.equal(response.status, 201);
  const turn = await response.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /currently available/i);

  fixture.provider.response = 'We also sell imported coffee.';
  const inventedProductResponse = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Do you sell imported coffee?' },
  );
  assert.equal(inventedProductResponse.status, 201);
  const inventedProductTurn = await inventedProductResponse.json() as {
    assistantMessage: AssistantMessage;
  };
  assert.match(inventedProductTurn.assistantMessage.content, /currently available/i);

  fixture.provider.response = 'We offer discounts.';
  const inventedPolicyResponse = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Do you offer discounts?' },
  );
  assert.equal(inventedPolicyResponse.status, 201);
  const inventedPolicyTurn = await inventedPolicyResponse.json() as {
    assistantMessage: AssistantMessage;
  };
  assert.match(inventedPolicyTurn.assistantMessage.content, /currently available/i);
});

test('does not claim a zero-stock product is available', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  fixture.productStore.products.set('business-one', [{
    productId: 'internal-product-id',
    name: 'Himalayan Tea',
    price: 250,
    stockQuantity: 0,
    reservedQuantity: 0,
    unit: 'piece',
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  }]);
  fixture.provider.response = 'Himalayan Tea is available in stock.';
  const conversation = await createConversation(fixture);

  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Is Himalayan Tea available?' },
  );
  assert.equal(response.status, 201);
  const turn = await response.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /currently available/i);
});

test('returns a clear configuration error without storing a message when the key is missing', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  fixture.provider.configured = false;
  const conversation = await createConversation(fixture);

  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Hello' },
  );
  assert.equal(response.status, 503);
  assert.match((await response.json() as { message: string }).message, /OPENAI_API_KEY/);
  assert.deepEqual(
    await fixture.conversationStore.listMessages('business-one', conversation.conversationId, 20),
    [],
  );
});

test('provider failures are sanitized and the user message is marked failed', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  fixture.provider.failure = new AIProviderRequestError();
  const conversation = await createConversation(fixture);

  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'नमस्ते' },
  );
  assert.equal(response.status, 502);
  assert.doesNotMatch(JSON.stringify(await response.json()), /api.?key|secret|token/i);
  const messages = await fixture.conversationStore.listMessages(
    'business-one',
    conversation.conversationId,
    20,
  );
  assert.equal(messages[0].status, 'failed');
});

test('authentication, membership, and business-scoped conversation isolation are enforced', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  const conversation = await createConversation(fixture, 'business-two', 'other-token');

  assert.equal((await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'GET',
  )).status, 401);
  assert.equal((await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'GET',
    'other-token',
  )).status, 403);
  assert.equal((await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'GET',
    'owner-token',
  )).status, 404);
  assert.equal((await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'GET',
    'viewer-token',
  )).status, 200);
  assert.equal((await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'GET',
    'staff-token',
  )).status, 200);
});

test('rejects invalid input and client-supplied identity or timestamps', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);

  const invalidCreate = await request(
    fixture.baseUrl,
    'business-one',
    '/conversations',
    'POST',
    'owner-token',
    { ownerId: 'attacker', role: 'owner' },
  );
  assert.equal(invalidCreate.status, 400);
  const conversation = await createConversation(fixture);

  const invalidIdentity = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Hello', userId: 'attacker', createdAt: '2020-01-01T00:00:00.000Z' },
  );
  assert.equal(invalidIdentity.status, 400);

  const invalidLength = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'x'.repeat(4001) },
  );
  assert.equal(invalidLength.status, 400);
  assert.deepEqual(
    await fixture.conversationStore.listMessages('business-one', conversation.conversationId, 20),
    [],
  );
});

test('limits assistant messages per authenticated user', async (t) => {
  const fixture = await startTestServer({ limit: 1, windowMs: 60_000 });
  t.after(fixture.close);
  const conversation = await createConversation(fixture);

  const first = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Hello' },
  );
  assert.equal(first.status, 201);
  const second = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Another question' },
  );
  assert.equal(second.status, 429);
});

test('assistant retains customer-provided context across conversation turns', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  const conversation = await createConversation(fixture);

  // Turn 1: customer states name and interest
  fixture.provider.response = 'I noted your interest, Ram.';
  const first = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'My name is Ram. I am interested in buying 5 packets of Himalayan Green Tea.' },
  );
  assert.equal(first.status, 201);

  // Turn 2: customer asks about their stated interest
  fixture.provider.response = 'You want 5 packets of Himalayan Green Tea, Ram.';
  const second = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'What product and quantity was I interested in?' },
  );
  assert.equal(second.status, 201);

  const turn = await second.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /5 packets/);
  assert.match(turn.assistantMessage.content, /Himalayan Green Tea/);
  assert.match(turn.assistantMessage.content, /Ram/);

  // Verify conversation history was sent to the provider
  assert.equal(fixture.provider.requests.length, 2);
  const secondRequest = fixture.provider.requests[1];
  const userMessages = secondRequest.messages.filter((m: any) => m.role === 'user');
  assert.ok(userMessages.some((m: any) => m.content.includes('Ram')));
  assert.ok(userMessages.some((m: any) => m.content.includes('5 packets')));
});

test('assistant cannot claim stock based only on customer-requested quantity', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  const conversation = await createConversation(fixture);

  // Turn 1: customer requests 5 packets
  fixture.provider.response = 'I noted your request for 5 packets.';
  await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'I want 5 packets of Himalayan Green Tea.' },
  );

  // Turn 2: assistant incorrectly claims stock based on customer request
  fixture.provider.response = 'Yes, we have 5 packets of Himalayan Green Tea in stock.';
  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'Do you have 5 packets in stock?' },
  );
  assert.equal(response.status, 201);
  const turn = await response.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /currently available/i);
});

test('assistant cannot invent a product price', async (t) => {
  const fixture = await startTestServer();
  t.after(fixture.close);
  const conversation = await createConversation(fixture);

  fixture.provider.response = 'Himalayan Tea costs NPR 999.';
  const response = await request(
    fixture.baseUrl,
    'business-one',
    `/conversations/${conversation.conversationId}/messages`,
    'POST',
    'owner-token',
    { content: 'What is the price of Himalayan Tea?' },
  );
  assert.equal(response.status, 201);
  const turn = await response.json() as { assistantMessage: AssistantMessage };
  assert.match(turn.assistantMessage.content, /currently available/i);
});
