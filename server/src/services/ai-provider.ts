export interface AIProviderMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AIProviderRequest {
  instructions: string;
  messages: AIProviderMessage[];
}

export type AIProviderName = 'openai' | 'gemini' | 'fallback';

export interface AIProviderFailureDetails {
  provider: AIProviderName;
  category: string;
  status: number | null;
  code: string | null;
  type: string | null;
  requestId: string | null;
  fallbackEligible: boolean;
}

export interface ProviderErrorDiagnostic {
  category: string;
  status: number | null;
  code: string | null;
  type: string | null;
  requestId: string | null;
}

export function safeProviderErrorField(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)
    ? value
    : null;
}

export function safeProviderStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null;
}

export function safeProviderRequestId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  if (/^req_[A-Za-z0-9_-]{1,124}$/.test(value)) {
    return value;
  }
  if (/^[A-Fa-f0-9]{32}$/.test(value) || /^[A-Fa-f0-9-]{36}$/.test(value)) {
    return value;
  }
  return null;
}

export interface AIProvider {
  assertConfigured(): void;
  generateResponse(request: AIProviderRequest): Promise<string>;
}

export class AIProviderConfigurationError extends Error {
  constructor(readonly provider: AIProviderName = 'openai') {
    super('The AI provider is not configured.');
    this.name = 'AIProviderConfigurationError';
  }
}

export class AIProviderRequestError extends Error {
  constructor(details: Partial<AIProviderFailureDetails> = {}) {
    super('The AI provider request failed.');
    this.name = 'AIProviderRequestError';
    this.details = {
      provider: details.provider ?? 'fallback',
      category: details.category ?? 'provider_request_error',
      status: details.status ?? null,
      code: details.code ?? null,
      type: details.type ?? null,
      requestId: details.requestId ?? null,
      fallbackEligible: details.fallbackEligible ?? false,
    };
  }

  readonly details: AIProviderFailureDetails;
}
