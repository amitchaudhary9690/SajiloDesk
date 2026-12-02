import type { BusinessRecord } from './business';

export const ASSISTANT_LANGUAGES = ['ne', 'en', 'ne-en'] as const;
export type AssistantLanguage = (typeof ASSISTANT_LANGUAGES)[number];
export type AssistantMessageRole = 'user' | 'assistant';
export type AssistantMessageStatus = 'pending' | 'complete' | 'failed';

export interface AssistantConversation {
  conversationId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantMessage {
  messageId: string;
  role: AssistantMessageRole;
  content: string;
  language: AssistantLanguage;
  createdAt: string;
  status: AssistantMessageStatus;
}

export interface AssistantBusinessKnowledge {
  business: Pick<BusinessRecord, 'name' | 'businessType' | 'country' | 'preferredLanguage'>;
  products: Array<{
    name: string;
    description?: string;
    category?: string;
    price: number;
    stockQuantity: number;
    unit: string;
  }>;
}
