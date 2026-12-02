import assert from 'node:assert/strict';
import { ApiError } from '@google/genai';
import test from 'node:test';
import { AIProviderRequestError, type AIProviderRequest } from './ai-provider';
import { GeminiProvider } from './gemini-provider';

const request: AIProviderRequest = {
  instructions: 'Use only verified business information.',
  messages: [{ role: 'user', content: 'Do you have this item?' }],
};

const googleApiErrors = [
  [400, 'INVALID_ARGUMENT', 'invalid_argument'],
  [403, 'PERMISSION_DENIED', 'permission_denied'],
  [404, 'NOT_FOUND', 'not_found'],
  [429, 'RESOURCE_EXHAUSTED', 'resource_exhausted'],
  [500, 'INTERNAL', 'internal'],
] as const;

function createGoogleApiError(status: number, apiStatus: string): ApiError {
  return new ApiError({
    status,
    message: JSON.stringify({
      error: {
        code: status,
        message: 'Sensitive customer message must not be logged.',
        status: apiStatus,
      },
    }),
  });
}

test('Gemini extracts safe diagnostics from Google API errors', async (t) => {
  for (const [status, apiStatus, safeCode] of googleApiErrors) {
    await t.test(`HTTP ${status} ${apiStatus}`, async () => {
      const diagnostics: unknown[] = [];
      const provider = new GeminiProvider(
        'gemini-test-secret',
        'gemini-3.8-flash',
        async () => {
          throw createGoogleApiError(status, apiStatus);
        },
        (diagnostic) => diagnostics.push(diagnostic),
        15_000,
        'gemini-3.5-flash-lite',
        async () => undefined,
        () => 0,
      );

      await assert.rejects(
        provider.generateResponse(request),
        (error: unknown) =>
          error instanceof AIProviderRequestError &&
          error.details.provider === 'gemini' &&
          error.details.status === status &&
          error.details.code === safeCode,
      );
      const isResourceExhausted = status === 429 && safeCode === 'resource_exhausted';
      assert.deepEqual(diagnostics, [
        {
          model: 'gemini-3.8-flash',
          event: 'attempt',
          attempt: 1,
        },
        {
          category: 'gemini_api_error',
          errorClass: 'ApiError',
          status,
          code: safeCode,
          type: null,
          requestId: null,
          message: `Gemini API returned HTTP ${status} (${safeCode}).`,
          model: 'gemini-3.8-flash',
          event: 'failure',
          attempt: 1,
        },
        ...(isResourceExhausted
          ? [
            {
              model: 'gemini-3.5-flash-lite',
              event: 'attempt',
              attempt: 1,
            },
            {
              category: 'gemini_api_error',
              errorClass: 'ApiError',
              status,
              code: safeCode,
              type: null,
              requestId: null,
              message: `Gemini API returned HTTP ${status} (${safeCode}).`,
              model: 'gemini-3.5-flash-lite',
              event: 'failure',
              attempt: 1,
            },
          ]
          : []),
      ]);
      assert.doesNotMatch(
        JSON.stringify(diagnostics),
        /gemini-test-secret|Sensitive customer message|Do you have this item/,
      );
    });
  }
});

test('Gemini returns a successful response without logging diagnostics', async () => {
  const diagnostics: unknown[] = [];
  let observedModel = '';
  let observedRequest: AIProviderRequest | null = null;
  let observedTimeout = 0;
  const provider = new GeminiProvider(
    'gemini-test-secret',
    'gemini-3.8-flash',
    async (_apiKey, model, input, timeoutMs) => {
      observedModel = model;
      observedRequest = input;
      observedTimeout = timeoutMs;
      return 'Verified Gemini response';
    },
    (diagnostic) => diagnostics.push(diagnostic),
    15_000,
    'gemini-3.5-flash-lite',
    async () => undefined,
  );

  assert.equal(await provider.generateResponse(request), 'Verified Gemini response');
  assert.equal(observedModel, 'gemini-3.8-flash');
  assert.deepEqual(observedRequest, request);
  assert.equal(observedTimeout, 15_000);
  assert.deepEqual(diagnostics, [
    { model: 'gemini-3.8-flash', event: 'attempt', attempt: 1 },
    { model: 'gemini-3.8-flash', event: 'success', attempt: 1 },
  ]);
});

test('Gemini retries HTTP 503 at most twice on the same model with backoff', async () => {
  const diagnostics: unknown[] = [];
  const calls: Array<{ model: string; input: AIProviderRequest }> = [];
  const delays: number[] = [];
  const provider = new GeminiProvider(
    'gemini-test-secret',
    'gemini-3.8-flash',
    async (_apiKey, model, input) => {
      calls.push({ model, input });
      if (calls.length < 3) {
        throw createGoogleApiError(503, 'UNAVAILABLE');
      }
      return 'Verified response after retry';
    },
    (diagnostic) => diagnostics.push(diagnostic),
    15_000,
    'gemini-3.5-flash-lite',
    async (delayMs) => { delays.push(delayMs); },
    () => 0.5,
  );

  assert.equal(await provider.generateResponse(request), 'Verified response after retry');
  assert.deepEqual(calls.map(({ model }) => model), [
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-3.8-flash',
  ]);
  assert.deepEqual(calls.map(({ input }) => input), [request, request, request]);
  assert.deepEqual(delays, [300, 550]);
  assert.equal(diagnostics.filter((entry) =>
    typeof entry === 'object' && entry !== null && 'event' in entry && entry.event === 'failure',
  ).length, 2);
});

test('Gemini tries the secondary model after exhausting primary 503 retries', async () => {
  const diagnostics: unknown[] = [];
  const models: string[] = [];
  const delays: number[] = [];
  const provider = new GeminiProvider(
    'gemini-test-secret',
    'gemini-3.8-flash',
    async (_apiKey, model, input) => {
      models.push(model);
      assert.deepEqual(input, request);
      if (model === 'gemini-3.8-flash') {
        throw createGoogleApiError(503, 'UNAVAILABLE');
      }
      return 'Secondary model response';
    },
    (diagnostic) => diagnostics.push(diagnostic),
    15_000,
    'gemini-3.5-flash-lite',
    async (delayMs) => { delays.push(delayMs); },
    () => 0.5,
  );

  assert.equal(await provider.generateResponse(request), 'Secondary model response');
  assert.deepEqual(models, [
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
  ]);
  assert.deepEqual(delays, [300, 550]);
  assert.ok(diagnostics.some((entry) =>
    typeof entry === 'object'
    && entry !== null
    && 'model' in entry
    && entry.model === 'gemini-3.5-flash-lite'
    && 'event' in entry
    && entry.event === 'success',
  ));
});

test('Gemini reports a safe failure when both models fail', async () => {
  const diagnostics: unknown[] = [];
  const models: string[] = [];
  const provider = new GeminiProvider(
    'gemini-test-secret',
    'gemini-3.8-flash',
    async (_apiKey, model) => {
      models.push(model);
      throw createGoogleApiError(503, 'UNAVAILABLE');
    },
    (diagnostic) => diagnostics.push(diagnostic),
    15_000,
    'gemini-3.5-flash-lite',
    async () => undefined,
    () => 0,
  );

  await assert.rejects(
    provider.generateResponse(request),
    (error: unknown) =>
      error instanceof AIProviderRequestError
      && error.details.provider === 'gemini'
      && error.details.status === 503,
  );
  assert.deepEqual(models, [
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-3.5-flash-lite',
  ]);
  assert.doesNotMatch(JSON.stringify(diagnostics), /gemini-test-secret|Sensitive customer message/);
});

test('Gemini does not retry or switch models for non-retryable errors', async (t) => {
  for (const [status, code] of [[400, 'INVALID_ARGUMENT'], [403, 'PERMISSION_DENIED']] as const) {
    await t.test(`${status} ${code}`, async () => {
      const diagnostics: unknown[] = [];
      const models: string[] = [];
      const provider = new GeminiProvider(
        'gemini-test-secret',
        'gemini-3.8-flash',
        async (_apiKey, model) => {
          models.push(model);
          throw createGoogleApiError(status, code);
        },
        (diagnostic) => diagnostics.push(diagnostic),
        15_000,
        'gemini-3.5-flash-lite',
        async () => assert.fail('Non-retryable error must not sleep'),
        () => 0,
      );

      await assert.rejects(provider.generateResponse(request), AIProviderRequestError);
      assert.deepEqual(models, ['gemini-3.8-flash']);
      assert.equal(diagnostics.filter((entry) =>
        typeof entry === 'object' && entry !== null && 'event' in entry && entry.event === 'failure',
      ).length, 1);
    });
  }
});

test('Gemini tries the secondary model immediately on 429 resource_exhausted', async () => {
  const diagnostics = [];
  const models: string[] = [];
  const provider = new GeminiProvider(
    'gemini-test-secret',
    'gemini-3.8-flash',
    async (_apiKey, model, input) => {
      models.push(model);
      if (model === 'gemini-3.8-flash') {
        throw createGoogleApiError(429, 'RESOURCE_EXHAUSTED');
      }
      return 'Secondary model response';
    },
    (diagnostic) => diagnostics.push(diagnostic),
    15_000,
    'gemini-3.5-flash-lite',
    async () => undefined,
    () => 0,
  );

  assert.equal(await provider.generateResponse(request), 'Secondary model response');
  assert.deepEqual(models, ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
});


