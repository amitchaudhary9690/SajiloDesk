import assert from 'node:assert/strict';
import { ApiError } from '@google/genai';
import { APIConnectionError, APIError } from 'openai';
import test from 'node:test';
import {
  AIProviderConfigurationError,
  AIProviderRequestError,
  type AIProvider,
  type AIProviderRequest,
} from './ai-provider';
import { FallbackAIProvider, type AIProviderRoutingEvent } from './fallback-ai-provider';
import { GeminiProvider } from './gemini-provider';
import { OpenAIProvider } from './openai-provider';
import { createAssistantInstructions } from './assistant-knowledge';
import type { AssistantBusinessKnowledge } from '../types/assistant';

class MockGeminiProvider implements AIProvider {
  callCount = 0;
  configured = true;
  response = 'Gemini response';
  lastRequest: AIProviderRequest | null = null;
  failure: Error | null = null;

  assertConfigured(): void {
    if (!this.configured) {
      throw new AIProviderConfigurationError('gemini');
    }
  }

  async generateResponse(request: AIProviderRequest): Promise<string> {
    this.callCount += 1;
    this.lastRequest = request;
    if (this.failure) {
      throw this.failure;
    }
    return this.response;
  }
}

function createFailingOpenAIProvider(
  status: number,
  code: string,
  type: string,
): { provider: OpenAIProvider; calls: () => number } {
  let callCount = 0;
  const error = APIError.generate(
    status,
    {
      error: {
        message: 'Sensitive provider message and customer input',
        code,
        type,
      },
    },
    'Sensitive provider message and customer input',
    new Headers({ 'x-request-id': 'req_mock_123' }),
  );
  return {
    provider: new OpenAIProvider(
      'sk-mock-secret',
      'gpt-5.5',
      async () => {
        callCount += 1;
        throw error;
      },
      () => undefined,
    ),
    calls: () => callCount,
  };
}

const request: AIProviderRequest = {
  instructions: 'Use only the current verified business facts.',
  messages: [{ role: 'user', content: 'Is Himalayan Tea in stock?' }],
};

test('OpenAI success does not call Gemini and logs the primary success', async () => {
  let openAICalls = 0;
  let timeout = 0;
  const events: AIProviderRoutingEvent[] = [];
  const primary = new OpenAIProvider(
    'sk-mock-secret',
    'gpt-5.5',
    async (_apiKey, _model, _request, timeoutMs) => {
      openAICalls += 1;
      timeout = timeoutMs;
      return 'OpenAI response';
    },
    () => undefined,
  );
  const gemini = new MockGeminiProvider();
  const provider = new FallbackAIProvider(primary, gemini, (event) => events.push(event));

  assert.equal(await provider.generateResponse(request), 'OpenAI response');
  assert.equal(openAICalls, 1);
  assert.equal(timeout, 15_000);
  assert.equal(gemini.callCount, 0);
  assert.deepEqual(events, [
    { provider: 'openai', event: 'attempt' },
    { provider: 'openai', event: 'success' },
  ]);
});

test('OpenAI quota exhaustion triggers one Gemini attempt', async (t) => {
  for (const code of ['insufficient_quota', 'credit_balance_exhausted']) {
    await t.test(code, async () => {
      const { provider: primary, calls } = createFailingOpenAIProvider(
        429,
        code,
        'insufficient_quota',
      );
      const gemini = new MockGeminiProvider();
      const provider = new FallbackAIProvider(primary, gemini, () => undefined);

      assert.equal(await provider.generateResponse(request), 'Gemini response');
      assert.equal(calls(), 1);
      assert.equal(gemini.callCount, 1);
    });
  }
});

test('OpenAI 5xx errors trigger Gemini fallback', async () => {
  const { provider: primary } = createFailingOpenAIProvider(503, 'server_error', 'server_error');
  const gemini = new MockGeminiProvider();
  const provider = new FallbackAIProvider(primary, gemini, () => undefined);

  assert.equal(await provider.generateResponse(request), 'Gemini response');
  assert.equal(gemini.callCount, 1);
});

test('OpenAI connection outages trigger Gemini fallback', async () => {
  const connectionError = new APIConnectionError({
    message: 'Sensitive connection detail',
  });
  const primary = new OpenAIProvider(
    'sk-mock-secret',
    'gpt-5.5',
    async () => {
      throw connectionError;
    },
    () => undefined,
  );
  const gemini = new MockGeminiProvider();
  const provider = new FallbackAIProvider(primary, gemini, () => undefined);

  assert.equal(await provider.generateResponse(request), 'Gemini response');
  assert.equal(gemini.callCount, 1);
});

test('non-retryable OpenAI errors do not call Gemini', async (t) => {
  for (const [status, code, type] of [
    [401, 'invalid_api_key', 'authentication_error'],
    [429, 'rate_limit_exceeded', 'rate_limit_error'],
  ] as const) {
    await t.test(`${status} ${code}`, async () => {
      const { provider: primary } = createFailingOpenAIProvider(status, code, type);
      const gemini = new MockGeminiProvider();
      const provider = new FallbackAIProvider(primary, gemini, () => undefined);

      await assert.rejects(provider.generateResponse(request), AIProviderRequestError);
      assert.equal(gemini.callCount, 0);
    });
  }
});

test('missing Gemini configuration is reported safely only when fallback is needed', async () => {
  const { provider: primary } = createFailingOpenAIProvider(
    429,
    'insufficient_quota',
    'insufficient_quota',
  );
  const events: AIProviderRoutingEvent[] = [];
  const gemini = new GeminiProvider('', 'gemini-3.8-flash');
  const provider = new FallbackAIProvider(primary, gemini, (event) => events.push(event));

  await assert.rejects(
    provider.generateResponse(request),
    (error: unknown) =>
      error instanceof AIProviderRequestError &&
      error.details.category === 'fallback_not_configured' &&
      !error.message.includes('API key'),
  );
  assert.deepEqual(events, [
    { provider: 'openai', event: 'attempt' },
    { provider: 'gemini', event: 'attempt' },
    {
      provider: 'gemini',
      event: 'failure',
      category: 'configuration_error',
      status: null,
      code: null,
      type: null,
      requestId: null,
    },
  ]);
});

test('both provider failures return a safe error and do not expose provider details', async () => {
  const { provider: primary } = createFailingOpenAIProvider(503, 'server_error', 'server_error');
  const geminiDiagnostics: unknown[] = [];
  const gemini = new GeminiProvider(
    'gemini-mock-secret',
    'gemini-3.8-flash',
    async () => {
      throw new ApiError({
        message: 'Sensitive Gemini message and customer input',
        status: 500,
      });
    },
    (diagnostic) => geminiDiagnostics.push(diagnostic),
  );
  const provider = new FallbackAIProvider(primary, gemini, () => undefined);

  await assert.rejects(
    provider.generateResponse(request),
    (error: unknown) =>
      error instanceof AIProviderRequestError &&
      error.details.category === 'providers_exhausted' &&
      error.message === 'The AI provider request failed.',
  );
  assert.deepEqual(geminiDiagnostics, [
    { model: 'gemini-3.8-flash', event: 'attempt', attempt: 1 },
    {
      category: 'gemini_api_error',
      errorClass: 'ApiError',
      status: 500,
      code: null,
      type: null,
      requestId: null,
      message: 'Gemini API returned HTTP 500.',
      model: 'gemini-3.8-flash',
      event: 'failure',
      attempt: 1,
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(geminiDiagnostics),
    /gemini-mock-secret|Sensitive Gemini message|customer input/,
  );
});

test('Gemini receives the identical business context and grounding instructions', async () => {
  const knowledge: AssistantBusinessKnowledge = {
    business: {
      name: 'Sajilo Retail Store',
      businessType: 'retail',
      country: 'Nepal',
      preferredLanguage: 'ne-en',
    },
    products: [{
      name: 'Himalayan Tea',
      description: 'Locally grown black tea',
      category: 'Tea',
      price: 250,
      stockQuantity: 12,
      unit: 'piece',
    }],
  };
  const groundedRequest: AIProviderRequest = {
    instructions: createAssistantInstructions(knowledge),
    messages: [
      { role: 'user', content: 'How much is Himalayan Tea?' },
      { role: 'assistant', content: 'I can check the current price.' },
      { role: 'user', content: 'नेपालीमा भन्नुहोस्।' },
    ],
  };
  const { provider: primary } = createFailingOpenAIProvider(
    429,
    'credit_balance_exhausted',
    'insufficient_quota',
  );
  const gemini = new MockGeminiProvider();
  const provider = new FallbackAIProvider(primary, gemini, () => undefined);

  await provider.generateResponse(groundedRequest);
  assert.deepEqual(gemini.lastRequest, groundedRequest);
  assert.match(gemini.lastRequest?.instructions ?? '', /Never invent products, prices, stock quantities/);
  assert.match(gemini.lastRequest?.instructions ?? '', /Sajilo Retail Store/);
  assert.match(gemini.lastRequest?.instructions ?? '', /Himalayan Tea/);
});

