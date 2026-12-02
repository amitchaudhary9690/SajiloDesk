import type {
  AIProvider,
  AIProviderName,
  AIProviderRequest,
} from './ai-provider';
import {
  AIProviderConfigurationError,
  AIProviderRequestError,
} from './ai-provider';

export interface AIProviderRoutingEvent {
  provider: AIProviderName;
  event: 'attempt' | 'success' | 'failure';
  category?: string;
  status?: number | null;
  code?: string | null;
  type?: string | null;
  requestId?: string | null;
}

type AIProviderRoutingLogger = (event: AIProviderRoutingEvent) => void;

function logProviderRoutingEvent(event: AIProviderRoutingEvent): void {
  if (event.event === 'failure') {
    console.error('[AI] Provider routing:', event);
    return;
  }
  console.info('[AI] Provider routing:', event);
}

export class FallbackAIProvider implements AIProvider {
  constructor(
    private readonly primary: AIProvider,
    private readonly fallback: AIProvider,
    private readonly logEvent: AIProviderRoutingLogger = logProviderRoutingEvent,
  ) {}

  assertConfigured(): void {
    this.primary.assertConfigured();
  }

  async generateResponse(request: AIProviderRequest): Promise<string> {
    this.logEvent({ provider: 'openai', event: 'attempt' });
    try {
      const response = await this.primary.generateResponse(request);
      this.logEvent({ provider: 'openai', event: 'success' });
      return response;
    } catch (error: unknown) {
      if (!(error instanceof AIProviderRequestError) || !error.details.fallbackEligible) {
        throw error;
      }
    }

    this.logEvent({ provider: 'gemini', event: 'attempt' });
    try {
      this.fallback.assertConfigured();
    } catch (error: unknown) {
      if (!(error instanceof AIProviderConfigurationError)) {
        throw error;
      }
      this.logEvent({
        provider: 'gemini',
        event: 'failure',
        category: 'configuration_error',
        status: null,
        code: null,
        type: null,
        requestId: null,
      });
      throw new AIProviderRequestError({
        provider: 'fallback',
        category: 'fallback_not_configured',
      });
    }

    try {
      const response = await this.fallback.generateResponse(request);
      this.logEvent({ provider: 'gemini', event: 'success' });
      return response;
    } catch {
      throw new AIProviderRequestError({
        provider: 'fallback',
        category: 'providers_exhausted',
      });
    }
  }
}
