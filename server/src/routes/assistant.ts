import { Router, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  conversationIdSchema,
  createConversationSchema,
  sendAssistantMessageSchema,
} from '../schemas/assistant';
import type { BusinessStore } from '../services/business-store';
import {
  AIProviderConfigurationError,
  AIProviderRequestError,
} from '../services/ai-provider';
import {
  AssistantBusinessNotFoundError,
  AssistantConversationNotFoundError,
  AssistantPersistenceError,
  type AssistantService,
} from '../services/assistant-service';
import { requireBusinessMembership } from '../middleware/require-business-membership';

export interface AssistantRateLimitOptions {
  windowMs?: number;
  limit?: number;
}

function respondWithAssistantError(res: Response, error: unknown): void {
  if (error instanceof AIProviderConfigurationError) {
    res.status(503).json({
      success: false,
      message: 'The AI assistant is not configured. Set OPENAI_API_KEY on the backend.',
    });
    return;
  }
  if (error instanceof AIProviderRequestError) {
    res.status(502).json({
      success: false,
      message: 'The AI assistant could not respond. Please retry.',
    });
    return;
  }
  if (
    error instanceof AssistantConversationNotFoundError ||
    error instanceof AssistantBusinessNotFoundError
  ) {
    res.status(404).json({ success: false, message: error.message });
    return;
  }
  if (error instanceof AssistantPersistenceError) {
    res.status(500).json({
      success: false,
      message: 'Unable to save the assistant response. Please retry.',
    });
    return;
  }

  console.error('[Assistant] Request failed');
  res.status(500).json({ success: false, message: 'Unable to process the assistant request.' });
}

export const createAssistantRouter = (
  service: AssistantService,
  businessStore: BusinessStore,
  authenticate: RequestHandler,
  rateLimitOptions: AssistantRateLimitOptions = {},
) => {
  const router = Router({ mergeParams: true });
  router.use(authenticate);
  router.use(requireBusinessMembership(businessStore));

  const messageRateLimit = rateLimit({
    windowMs: rateLimitOptions.windowMs ?? 60_000,
    limit: rateLimitOptions.limit ?? 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => req.user?.uid ?? 'unauthenticated',
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        message: 'Too many assistant messages. Please wait before sending another.',
      });
    },
  });

  router.post('/conversations', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }

    const input = createConversationSchema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ success: false, message: 'Invalid conversation request' });
      return;
    }

    try {
      const conversation = await service.createConversation(businessId);
      res.status(201).json({ success: true, conversation });
    } catch (error: unknown) {
      respondWithAssistantError(res, error);
    }
  });

  router.get('/conversations', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }

    try {
      const conversations = await service.listConversations(businessId);
      res.json({ success: true, conversations });
    } catch (error: unknown) {
      respondWithAssistantError(res, error);
    }
  });

  router.get('/conversations/:conversationId/messages', async (req, res) => {
    const businessId = req.businessMembership?.businessId;
    const conversationId = conversationIdSchema.safeParse(req.params.conversationId);
    if (!businessId) {
      res.status(403).json({ success: false, message: 'Business membership required' });
      return;
    }
    if (!conversationId.success) {
      res.status(400).json({ success: false, message: 'Invalid conversation ID' });
      return;
    }

    try {
      const messages = await service.listMessages(businessId, conversationId.data);
      if (!messages) {
        res.status(404).json({ success: false, message: 'Conversation not found' });
        return;
      }
      res.json({ success: true, messages });
    } catch (error: unknown) {
      respondWithAssistantError(res, error);
    }
  });

  router.post(
    '/conversations/:conversationId/messages',
    messageRateLimit,
    async (req, res) => {
      const businessId = req.businessMembership?.businessId;
      const conversationId = conversationIdSchema.safeParse(req.params.conversationId);
      if (!businessId) {
        res.status(403).json({ success: false, message: 'Business membership required' });
        return;
      }
      if (!conversationId.success) {
        res.status(400).json({ success: false, message: 'Invalid conversation ID' });
        return;
      }

      const input = sendAssistantMessageSchema.safeParse(req.body);
      if (!input.success) {
        res.status(400).json({
          success: false,
          message: 'Invalid message',
          errors: input.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            message: issue.message,
          })),
        });
        return;
      }

      try {
        const turn = await service.sendMessage(
          businessId,
          conversationId.data,
          input.data.content,
        );
        res.status(201).json({ success: true, ...turn });
      } catch (error: unknown) {
        respondWithAssistantError(res, error);
      }
    },
  );

  return router;
};
