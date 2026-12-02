import { ApiError, GoogleGenAI } from '@google/genai';
import type {
  AIProvider,
  AIProviderFailureDetails,
  AIProviderRequest,
  ProviderErrorDiagnostic,
} from './ai-provider';
import {
  AIProviderConfigurationError,
  AIProviderRequestError,
  safeProviderErrorField,
  safeProviderRequestId,
  safeProviderStatus,
} from './ai-provider';

type GeminiResponseExecutor = (
  apiKey: string,
  model: string,
  request: AIProviderRequest,
  timeoutMs: number,
) => Promise<string>;

export interface SafeGeminiErrorDiagnostic extends ProviderErrorDiagnostic {
  errorClass: string;
  message: string;
}

export type SafeGeminiProviderDiagnostic =
  | {
    model: string;
    event: 'attempt' | 'success';
    attempt: number;
  }
  | (SafeGeminiErrorDiagnostic & {
  model: string;
  event: 'failure';
  attempt: number;
  retryDelayMs?: number;
});

type GeminiDiagnosticLogger = (diagnostic: SafeGeminiProviderDiagnostic) => void;
type RetrySleep = (delayMs: number) => Promise<void>;

interface ErrorRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): ErrorRecord | null {
  return typeof value === 'object' && value !== null
    ? value as ErrorRecord
    : null;
}

function parseRecord(value: unknown): ErrorRecord | null {
  const record = asRecord(value);
  if (record) {
    return record;
  }
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return asRecord(JSON.parse(value) as unknown);
  } catch {
    return null;
  }
}

function getGoogleErrorPayload(errorRecord: ErrorRecord | null): ErrorRecord | null {
  for (const value of [errorRecord?.error, errorRecord?.body, errorRecord?.message]) {
    const parsed = parseRecord(value);
    if (!parsed) {
      continue;
    }
    return asRecord(parsed.error) ?? parsed;
  }
  return null;
}

function getSafeErrorClass(error: unknown, errorRecord: ErrorRecord | null): string {
  const constructor = errorRecord?.constructor;
  const constructorName = typeof constructor === 'function' ? constructor.name : null;
  const name = typeof constructorName === 'string'
    ? constructorName
    : typeof errorRecord?.name === 'string'
      ? errorRecord.name
      : error instanceof Error
        ? error.name
        : 'UnknownError';
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) ? name : 'UnknownError';
}

function getSafeGoogleErrorCode(payload: ErrorRecord | null): string | null {
  const value = payload?.status ?? payload?.reason ?? payload?.code;
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

function createSafeDiagnosticMessage(
  errorClass: string,
  status: number | null,
  code: string | null,
): string {
  if (status !== null) {
    return `Gemini API returned HTTP ${status}${code ? ` (${code})` : ''}.`;
  }
  return `Gemini SDK request failed (${errorClass}).`;
}

async function executeGeminiResponse(
  apiKey: string,
  model: string,
  request: AIProviderRequest,
  timeoutMs: number,
): Promise<string> {
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: timeoutMs,
      retryOptions: { attempts: 1 },
    },
  });
  const response = await client.models.generateContent({
    model,
    contents: request.messages.map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    })),
    config: {
      systemInstruction: request.instructions,
      maxOutputTokens: 500,
      automaticContinuation: false,
    },
  });
  return response.text ?? '';
}

function getHeaderRequestId(errorRecord: ErrorRecord | null): string | null {
  const headers = errorRecord?.headers;
  if (headers instanceof Headers) {
    return headers.get('x-goog-request-id') ?? headers.get('x-request-id');
  }

  const rawResponse = errorRecord?.rawResponse;
  if (rawResponse instanceof Response) {
    return rawResponse.headers.get('x-goog-request-id') ?? rawResponse.headers.get('x-request-id');
  }
  return null;
}

export function getSafeGeminiProviderDiagnostic(error: unknown): SafeGeminiErrorDiagnostic {
  const errorRecord = asRecord(error);
  const errorPayload = getGoogleErrorPayload(errorRecord);
  const errorClass = getSafeErrorClass(error, errorRecord);
  const status = safeProviderStatus(
    errorRecord?.status ?? errorRecord?.statusCode ?? errorPayload?.code,
  );
  const code = getSafeGoogleErrorCode(errorPayload)
    ?? getSafeGoogleErrorCode(errorRecord);
  const category = error instanceof AIProviderRequestError
    ? 'gemini_response_error'
    : error instanceof ApiError || status !== null
      ? 'gemini_api_error'
      : /timeout|connection/i.test(errorClass)
        ? 'gemini_connection_error'
        : 'gemini_provider_error';

  return {
    category,
    errorClass,
    status,
    code,
    type: safeProviderErrorField(errorRecord?.type ?? errorPayload?.type),
    requestId: safeProviderRequestId(
      errorRecord?.requestId ?? errorRecord?.requestID ?? getHeaderRequestId(errorRecord),
    ),
    message: createSafeDiagnosticMessage(errorClass, status, code),
  };
}

function logGeminiProviderDiagnostic(diagnostic: SafeGeminiProviderDiagnostic): void {
  if (diagnostic.event === 'failure') {
    console.error('[AI] Gemini provider request failed:', diagnostic);
    return;
  }
  console.info('[AI] Gemini model routing:', diagnostic);
}

function sleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

export class GeminiProvider implements AIProvider {
  constructor(
    private readonly apiKey: string | undefined = process.env.GEMINI_API_KEY,
    private readonly model: string = process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash',
    private readonly execute: GeminiResponseExecutor = executeGeminiResponse,
    private readonly logDiagnostic: GeminiDiagnosticLogger = logGeminiProviderDiagnostic,
    private readonly timeoutMs = 15_000,
    private readonly fallbackModel: string = process.env.GEMINI_FALLBACK_MODEL?.trim()
      || 'gemini-3.5-flash-lite',
    private readonly wait: RetrySleep = sleep,
    private readonly random: () => number = Math.random,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey?.trim());
  }

  assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new AIProviderConfigurationError('gemini');
    }
  }

  async generateResponse(request: AIProviderRequest): Promise<string> {
    this.assertConfigured();
    const apiKey = this.apiKey?.trim();
    if (!apiKey) {
      throw new AIProviderConfigurationError('gemini');
    }

    let primaryFailure: unknown;
    try {
      return await this.generateWithRetries(apiKey, this.model, request);
    } catch (error: unknown) {
      primaryFailure = error;
    }

    const primaryDiagnostic = getSafeGeminiProviderDiagnostic(primaryFailure);
    const fallbackEligible = primaryDiagnostic.status === 503 || (primaryDiagnostic.status === 429 && primaryDiagnostic.code === "resource_exhausted");
    if (
      !fallbackEligible
      || this.fallbackModel === this.model
    ) {
      throw this.toProviderRequestError(primaryDiagnostic);
    }

    try {
      return await this.requestModel(apiKey, this.fallbackModel, request, 1);
    } catch (error: unknown) {
      const diagnostic = getSafeGeminiProviderDiagnostic(error);
      this.logDiagnostic({
        ...diagnostic,
        model: this.fallbackModel,
        event: 'failure',
        attempt: 1,
      });
      throw this.toProviderRequestError(diagnostic);
    }
  }

  private async generateWithRetries(
    apiKey: string,
    model: string,
    request: AIProviderRequest,
  ): Promise<string> {
    const maxRetries = 2;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      try {
        return await this.requestModel(apiKey, model, request, attempt);
      } catch (error: unknown) {
        const diagnostic = getSafeGeminiProviderDiagnostic(error);
        const shouldRetry = diagnostic.status === 503 && attempt <= maxRetries;
        const retryDelayMs = shouldRetry
          ? this.getRetryDelayMs(attempt)
          : undefined;
        this.logDiagnostic({
          ...diagnostic,
          model,
          event: 'failure',
          attempt,
          ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
        });
        if (!shouldRetry || retryDelayMs === undefined) {
          throw error;
        }
        await this.wait(retryDelayMs);
      }
    }
    throw new AIProviderRequestError({
      provider: 'gemini',
      category: 'gemini_provider_error',
    });
  }

  private async requestModel(
    apiKey: string,
    model: string,
    request: AIProviderRequest,
    attempt: number,
  ): Promise<string> {
    this.logDiagnostic({ model, event: 'attempt', attempt });
    const content = (await this.execute(apiKey, model, request, this.timeoutMs)).trim();
    if (!content || content.length > 4000) {
      throw new AIProviderRequestError({
        provider: 'gemini',
        category: 'gemini_response_error',
      });
    }
    this.logDiagnostic({ model, event: 'success', attempt });
    return content;
  }

  private getRetryDelayMs(retryNumber: number): number {
    const exponentialDelayMs = Math.min(250 * 2 ** (retryNumber - 1), 1_000);
    const randomValue = this.random();
    const boundedRandom = Number.isFinite(randomValue)
      ? Math.min(Math.max(randomValue, 0), 0.999_999)
      : 0;
    const jitterMs = Math.floor(boundedRandom * 100);
    return Math.min(exponentialDelayMs + jitterMs, 1_000);
  }

  private toProviderRequestError(
    diagnostic: SafeGeminiErrorDiagnostic,
  ): AIProviderRequestError {
    const failureDetails: Partial<AIProviderFailureDetails> = {
      provider: 'gemini',
      category: diagnostic.category,
      status: diagnostic.status,
      code: diagnostic.code,
      type: diagnostic.type,
      requestId: diagnostic.requestId,
      fallbackEligible: diagnostic.status === 503 || (diagnostic.status === 429 && diagnostic.code === "resource_exhausted"),
    };
    return new AIProviderRequestError(failureDetails);
  }
}
