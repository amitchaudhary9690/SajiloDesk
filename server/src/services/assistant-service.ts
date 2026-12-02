import type { BusinessStore } from './business-store';
import type { ProductStore } from './product-store';
import type {
  AssistantConversationStore,
} from './assistant-conversation-store';
import type {
  AssistantConversation,
  AssistantLanguage,
  AssistantMessage,
} from '../types/assistant';
import {
  createAssistantInstructions,
  detectAssistantLanguage,
  enforceVerifiedFacts,
} from './assistant-knowledge';
import {
  AIProviderRequestError,
  type AIProvider,
  type AIProviderMessage,
} from './ai-provider';

export class AssistantConversationNotFoundError extends Error {
  constructor() {
    super('Conversation not found.');
    this.name = 'AssistantConversationNotFoundError';
  }
}

export class AssistantBusinessNotFoundError extends Error {
  constructor() {
    super('Business not found.');
    this.name = 'AssistantBusinessNotFoundError';
  }
}

export class AssistantPersistenceError extends Error {
  constructor() {
    super('Unable to persist the assistant conversation.');
    this.name = 'AssistantPersistenceError';
  }
}

export interface AssistantTurn {
  userMessage: AssistantMessage;
  assistantMessage: AssistantMessage;
}

export class AssistantService {
  constructor(
    private readonly conversationStore: AssistantConversationStore,
    private readonly businessStore: BusinessStore,
    private readonly productStore: ProductStore,
    private readonly provider: AIProvider,
  ) {}

  createConversation(businessId: string): Promise<AssistantConversation> {
    return this.conversationStore.createConversation(businessId);
  }

  listConversations(businessId: string): Promise<AssistantConversation[]> {
    return this.conversationStore.listConversations(businessId);
  }

  async listMessages(
    businessId: string,
    conversationId: string,
  ): Promise<AssistantMessage[] | null> {
    const conversation = await this.conversationStore.getConversation(
      businessId,
      conversationId,
    );
    if (!conversation) {
      return null;
    }
    return this.conversationStore.listMessages(businessId, conversationId, 100);
  }

  async sendMessage(
    businessId: string,
    conversationId: string,
    content: string,
  ): Promise<AssistantTurn> {
    this.provider.assertConfigured();

    const conversation = await this.conversationStore.getConversation(
      businessId,
      conversationId,
    );
    if (!conversation) {
      throw new AssistantConversationNotFoundError();
    }

    const business = await this.businessStore.getBusiness(businessId);
    if (!business) {
      throw new AssistantBusinessNotFoundError();
    }

    const products = (await this.productStore.listProducts(businessId))
      .filter((product) => product.isActive)
      .map((product) => ({
        name: product.name,
        ...(product.description === undefined ? {} : { description: product.description }),
        ...(product.category === undefined ? {} : { category: product.category }),
        price: product.price,
        stockQuantity: product.stockQuantity,
        unit: product.unit,
      }));
    const knowledge = {
      business: {
        name: business.name,
        businessType: business.businessType,
        country: business.country,
        preferredLanguage: business.preferredLanguage,
      },
      products,
    };
    const language = detectAssistantLanguage(content);
    const previousMessages = await this.conversationStore.listMessages(
      businessId,
      conversationId,
      20,
    );
    const providerMessages: AIProviderMessage[] = previousMessages
      .filter((message) => message.status === 'complete')
      .map(({ role, content: messageContent }) => ({ role, content: messageContent }));

    const userMessage = await this.conversationStore.createPendingUserMessage(
      businessId,
      conversationId,
      content,
      language,
    );

    try {
      const generatedResponse = await this.provider.generateResponse({
        instructions: createAssistantInstructions(knowledge),
        messages: [...providerMessages, { role: 'user', content }],
      });
      if (!generatedResponse.trim() || generatedResponse.length > 4000) {
        throw new AIProviderRequestError();
      }

      const assistantContent = enforceVerifiedFacts(
        generatedResponse.trim(),
        knowledge,
        language,
        [...providerMessages, { role: 'user', content }],
      );
      const assistantLanguage: AssistantLanguage = detectAssistantLanguage(assistantContent);
      const assistantMessage = await this.conversationStore.completeTurn(
        businessId,
        conversationId,
        userMessage.messageId,
        content,
        assistantContent,
        assistantLanguage,
      );
      return {
        userMessage: { ...userMessage, status: 'complete' },
        assistantMessage,
      };
    } catch (error: unknown) {
      try {
        await this.conversationStore.markUserMessageFailed(
          businessId,
          conversationId,
          userMessage.messageId,
        );
      } catch {
        throw new AssistantPersistenceError();
      }
      throw error;
    }
  }
}
