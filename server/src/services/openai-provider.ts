import OpenAI from 'openai';
import { APIConnectionError, APIError, OpenAIError } from 'openai';
import type {
  AIProvider,
  AIProviderFailureDetails,
  AIProviderRequest,
  ProviderErrorDiagnostic,
} from './ai-provider';
import {
  safeProviderErrorField,
  safeProviderRequestId,
  safeProviderStatus,
} from './ai-provider';
import { AIProviderConfigurationError, AIProviderRequestError } from './ai-provider';

export type SafeOpenAIProviderDiagnostic = ProviderErrorDiagnostic;

type OpenAIResponseExecutor = (
  apiKey: string,
  model: string,
  request: AIProviderRequest,
  timeoutMs: number,
) => Promise<string>;

type ProviderDiagnosticLogger = (diagnostic: SafeOpenAIProviderDiagnostic) => void;

async function executeOpenAIResponse(
  apiKey: string,
  model: string,
  request: AIProviderRequest,
  timeoutMs: number,
): Promise<string> {
  const client = new OpenAI({ apiKey, timeout: timeoutMs, maxRetries: 0 });
  const response = await client.responses.create({
    model,
    instructions: request.instructions,
    input: request.messages,
    max_output_tokens: 500,
    store: false,
  });
  return response.output_text;
}

export function getSafeOpenAIProviderDiagnostic(error: unknown): SafeOpenAIProviderDiagnostic {
  const category = error instanceof APIConnectionError
    ? 'openai_connection_error'
    : error instanceof APIError
      ? 'openai_api_error'
      : error instanceof OpenAIError
        ? 'openai_sdk_error'
        : error instanceof AIProviderRequestError
          ? 'provider_response_error'
          : 'provider_unexpected_error';
  const apiError = error instanceof APIError ? error : null;
  const status = apiError?.status;

  return {
    category,
    status: safeProviderStatus(status),
    code: safeProviderErrorField(apiError?.code),
    type: safeProviderErrorField(apiError?.type),
    requestId: safeProviderRequestId(apiError?.requestID),
  };
}

function logOpenAIProviderDiagnostic(diagnostic: SafeOpenAIProviderDiagnostic): void {
  console.error('[AI] OpenAI provider request failed:', diagnostic);
}

function isFallbackEligible(
  error: unknown,
  diagnostic: SafeOpenAIProviderDiagnostic,
): boolean {
  if (error instanceof APIConnectionError) {
    return true;
  }

  if (diagnostic.status === 408 || (diagnostic.status !== null && diagnostic.status >= 500)) {
    return true;
  }

  if (diagnostic.status !== 429) {
    return false;
  }

  const quotaCodes = new Set(['insufficient_quota', 'credit_balance_exhausted']);
  return quotaCodes.has(diagnostic.code ?? '') || quotaCodes.has(diagnostic.type ?? '');
}

export class OpenAIProvider implements AIProvider {
  constructor(
    private readonly apiKey: string | undefined = process.env.OPENAI_API_KEY,
    private readonly model: string = process.env.OPENAI_MODEL?.trim() || 'gpt-5.5',
    private readonly execute: OpenAIResponseExecutor = executeOpenAIResponse,
    private readonly logDiagnostic: ProviderDiagnosticLogger = logOpenAIProviderDiagnostic,
    private readonly timeoutMs = 15_000,
  ) {}

  assertConfigured(): void {
    if (!this.apiKey?.trim()) {
      throw new AIProviderConfigurationError();
    }
  }

  async generateResponse(request: AIProviderRequest): Promise<string> {
    this.assertConfigured();
    const apiKey = this.apiKey?.trim();
    if (!apiKey) {
      throw new AIProviderConfigurationError();
    }

    try {
      const content = (await this.execute(apiKey, this.model, request, this.timeoutMs)).trim();
      if (!content || content.length > 4000) {
        throw new AIProviderRequestError();
      }
      return content;
    } catch (error: unknown) {
      const diagnostic = getSafeOpenAIProviderDiagnostic(error);
      this.logDiagnostic(diagnostic);
      const failureDetails: Partial<AIProviderFailureDetails> = {
        provider: 'openai',
        ...diagnostic,
        fallbackEligible: isFallbackEligible(error, diagnostic),
      };
      throw new AIProviderRequestError(failureDetails);
    }
  }
}
