import type { User } from 'firebase/auth';

export type AssistantLanguage = 'ne' | 'en' | 'ne-en';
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

export interface AssistantTurn {
  userMessage: AssistantMessage;
  assistantMessage: AssistantMessage;
}

const API_BASE_URL = 'http://localhost:5000/api';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

async function request(
  user: User,
  businessId: string,
  path: string,
  init?: RequestInit,
): Promise<unknown> {
  const token = await user.getIdToken();
  const response = await fetch(
    `${API_BASE_URL}/businesses/${encodeURIComponent(businessId)}/assistant${path}`,
    {
      ...init,
      headers: {
        ...init?.headers,
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error('The server returned an invalid response.');
  }

  if (!response.ok) {
    const message = isRecord(payload) && typeof payload.message === 'string'
      ? payload.message
      : 'The assistant request failed.';
    throw new Error(message);
  }
  return payload;
}

function isAssistantLanguage(value: unknown): value is AssistantLanguage {
  return value === 'ne' || value === 'en' || value === 'ne-en';
}

function isMessageRole(value: unknown): value is AssistantMessageRole {
  return value === 'user' || value === 'assistant';
}

function isMessageStatus(value: unknown): value is AssistantMessageStatus {
  return value === 'pending' || value === 'complete' || value === 'failed';
}

function parseConversation(value: unknown): AssistantConversation {
  if (
    !isRecord(value) ||
    typeof value.conversationId !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new Error('The server returned invalid conversation data.');
  }
  return {
    conversationId: value.conversationId,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parseMessage(value: unknown): AssistantMessage {
  if (
    !isRecord(value) ||
    typeof value.messageId !== 'string' ||
    !isMessageRole(value.role) ||
    typeof value.content !== 'string' ||
    !isAssistantLanguage(value.language) ||
    typeof value.createdAt !== 'string' ||
    !isMessageStatus(value.status)
  ) {
    throw new Error('The server returned invalid message data.');
  }
  return {
    messageId: value.messageId,
    role: value.role,
    content: value.content,
    language: value.language,
    createdAt: value.createdAt,
    status: value.status,
  };
}

export async function listAssistantConversations(
  user: User,
  businessId: string,
): Promise<AssistantConversation[]> {
  const payload = await request(user, businessId, '/conversations');
  if (!isRecord(payload) || !Array.isArray(payload.conversations)) {
    throw new Error('The server returned invalid conversation data.');
  }
  return payload.conversations.map(parseConversation);
}

export async function createAssistantConversation(
  user: User,
  businessId: string,
): Promise<AssistantConversation> {
  const payload = await request(user, businessId, '/conversations', {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if (!isRecord(payload)) {
    throw new Error('The server returned invalid conversation data.');
  }
  return parseConversation(payload.conversation);
}

export async function listAssistantMessages(
  user: User,
  businessId: string,
  conversationId: string,
): Promise<AssistantMessage[]> {
  const payload = await request(
    user,
    businessId,
    `/conversations/${encodeURIComponent(conversationId)}/messages`,
  );
  if (!isRecord(payload) || !Array.isArray(payload.messages)) {
    throw new Error('The server returned invalid message data.');
  }
  return payload.messages.map(parseMessage);
}

export async function sendAssistantMessage(
  user: User,
  businessId: string,
  conversationId: string,
  content: string,
): Promise<AssistantTurn> {
  const payload = await request(
    user,
    businessId,
    `/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: 'POST',
      body: JSON.stringify({ content }),
    },
  );
  if (!isRecord(payload)) {
    throw new Error('The server returned invalid message data.');
  }
  return {
    userMessage: parseMessage(payload.userMessage),
    assistantMessage: parseMessage(payload.assistantMessage),
  };
}
