import { z } from 'zod';
import { ASSISTANT_LANGUAGES } from '../types/assistant';
import { businessIdSchema } from './business';

export const createConversationSchema = z.object({}).strict();

export const sendAssistantMessageSchema = z.object({
  content: z.string().trim().min(1).max(4000),
}).strict();

export const conversationIdSchema = businessIdSchema;

export const assistantLanguageSchema = z.enum(ASSISTANT_LANGUAGES);
export const assistantMessageRoleSchema = z.enum(['user', 'assistant']);
export const assistantMessageStatusSchema = z.enum(['pending', 'complete', 'failed']);

export const assistantConversationSchema = z.object({
  conversationId: conversationIdSchema,
  title: z.string().min(1).max(120),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();

export const assistantMessageSchema = z.object({
  messageId: z.string().min(1).max(128),
  role: assistantMessageRoleSchema,
  content: z.string().max(4000),
  language: assistantLanguageSchema,
  createdAt: z.string().datetime(),
  status: assistantMessageStatusSchema,
}).strict();
