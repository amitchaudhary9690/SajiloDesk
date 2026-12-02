import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  assistantConversationSchema,
  assistantMessageSchema,
} from '../schemas/assistant';
import type {
  AssistantConversation,
  AssistantLanguage,
  AssistantMessage,
} from '../types/assistant';
import { logSafeFirestoreError } from '../utils/safe-error-diagnostic';

export interface AssistantConversationStore {
  createConversation(businessId: string): Promise<AssistantConversation>;
  listConversations(businessId: string): Promise<AssistantConversation[]>;
  getConversation(businessId: string, conversationId: string): Promise<AssistantConversation | null>;
  listMessages(
    businessId: string,
    conversationId: string,
    limit: number,
  ): Promise<AssistantMessage[]>;
  createPendingUserMessage(
    businessId: string,
    conversationId: string,
    content: string,
    language: AssistantLanguage,
  ): Promise<AssistantMessage>;
  completeTurn(
    businessId: string,
    conversationId: string,
    userMessageId: string,
    userContent: string,
    assistantContent: string,
    assistantLanguage: AssistantLanguage,
  ): Promise<AssistantMessage>;
  markUserMessageFailed(
    businessId: string,
    conversationId: string,
    userMessageId: string,
  ): Promise<void>;
}

export class FirestoreAssistantConversationStore implements AssistantConversationStore {
  constructor(
    private readonly db: Firestore,
    private readonly projectId = 'unknown',
  ) {}

  private async runFirestoreOperation<T>(
    operation: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error: unknown) {
      logSafeFirestoreError({
        projectId: this.projectId,
        databaseId: this.db.databaseId,
        operation,
      }, error);
      throw error;
    }
  }

  private conversations(businessId: string) {
    return this.db.collection('businesses').doc(businessId).collection('conversations');
  }

  private messages(businessId: string, conversationId: string) {
    return this.conversations(businessId).doc(conversationId).collection('messages');
  }

  private timestampToIso(value: unknown): string {
    if (!(value instanceof Timestamp)) {
      throw new Error('Stored assistant timestamp is invalid.');
    }
    return value.toDate().toISOString();
  }

  private conversationFromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): AssistantConversation {
    const data = snapshot.data();
    if (!snapshot.exists || !data) {
      throw new Error('Conversation document was not found.');
    }
    return assistantConversationSchema.parse({
      conversationId: snapshot.id,
      title: data.title,
      createdAt: this.timestampToIso(data.createdAt),
      updatedAt: this.timestampToIso(data.updatedAt),
    });
  }

  private messageFromSnapshot(
    snapshot: FirebaseFirestore.DocumentSnapshot,
  ): AssistantMessage {
    const data = snapshot.data();
    if (!snapshot.exists || !data) {
      throw new Error('Conversation message was not found.');
    }
    return assistantMessageSchema.parse({
      messageId: snapshot.id,
      role: data.role,
      content: data.content,
      language: data.language,
      createdAt: this.timestampToIso(data.createdAt),
      status: data.status,
    });
  }

  async createConversation(businessId: string): Promise<AssistantConversation> {
    const conversationRef = this.conversations(businessId).doc();
    await this.runFirestoreOperation(
      'assistant.conversation.create',
      () => conversationRef.create({
        title: 'New conversation',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }),
    );
    const snapshot = await this.runFirestoreOperation(
      'assistant.conversation.get-after-create',
      () => conversationRef.get(),
    );
    return this.conversationFromSnapshot(snapshot);
  }

  async listConversations(businessId: string): Promise<AssistantConversation[]> {
    const snapshot = await this.runFirestoreOperation(
      'assistant.conversation.list',
      () => this.conversations(businessId).orderBy('updatedAt', 'desc').limit(50).get(),
    );
    return snapshot.docs.map((conversation) => this.conversationFromSnapshot(conversation));
  }

  async getConversation(
    businessId: string,
    conversationId: string,
  ): Promise<AssistantConversation | null> {
    const snapshot = await this.runFirestoreOperation(
      'assistant.conversation.get',
      () => this.conversations(businessId).doc(conversationId).get(),
    );
    return snapshot.exists ? this.conversationFromSnapshot(snapshot) : null;
  }

  async listMessages(
    businessId: string,
    conversationId: string,
    limit: number,
  ): Promise<AssistantMessage[]> {
    const boundedLimit = Math.min(Math.max(Math.floor(limit), 1), 100);
    const snapshot = await this.runFirestoreOperation(
      'assistant.message.list',
      () => this.messages(businessId, conversationId)
        .orderBy('createdAt', 'desc')
        .limit(boundedLimit)
        .get(),
    );
    return snapshot.docs
      .reverse()
      .map((message) => this.messageFromSnapshot(message));
  }

  async createPendingUserMessage(
    businessId: string,
    conversationId: string,
    content: string,
    language: AssistantLanguage,
  ): Promise<AssistantMessage> {
    const messageRef = this.messages(businessId, conversationId).doc();
    await this.runFirestoreOperation(
      'assistant.message.create-user',
      () => messageRef.create({
        role: 'user',
        content,
        language,
        createdAt: FieldValue.serverTimestamp(),
        status: 'pending',
      }),
    );
    const snapshot = await this.runFirestoreOperation(
      'assistant.message.get-user',
      () => messageRef.get(),
    );
    return this.messageFromSnapshot(snapshot);
  }

  async completeTurn(
    businessId: string,
    conversationId: string,
    userMessageId: string,
    userContent: string,
    assistantContent: string,
    assistantLanguage: AssistantLanguage,
  ): Promise<AssistantMessage> {
    const conversationRef = this.conversations(businessId).doc(conversationId);
    const userMessageRef = this.messages(businessId, conversationId).doc(userMessageId);
    const assistantMessageRef = this.messages(businessId, conversationId).doc();
    const title = userContent.replace(/\s+/g, ' ').trim().slice(0, 80) || 'New conversation';

    await this.runFirestoreOperation(
      'assistant.message.complete-turn',
      () => this.db.runTransaction(async (transaction) => {
        const [conversationSnapshot, userMessageSnapshot] = await Promise.all([
          transaction.get(conversationRef),
          transaction.get(userMessageRef),
        ]);
        if (!conversationSnapshot.exists || !userMessageSnapshot.exists) {
          throw new Error('Conversation or user message no longer exists.');
        }

        const currentTitle = conversationSnapshot.get('title');
        transaction.update(userMessageRef, { status: 'complete' });
        transaction.update(conversationRef, {
          updatedAt: FieldValue.serverTimestamp(),
          ...(currentTitle === 'New conversation' ? { title } : {}),
        });
        transaction.create(assistantMessageRef, {
          role: 'assistant',
          content: assistantContent,
          language: assistantLanguage,
          createdAt: FieldValue.serverTimestamp(),
          status: 'complete',
        });
      }),
    );

    const snapshot = await this.runFirestoreOperation(
      'assistant.message.get-assistant',
      () => assistantMessageRef.get(),
    );
    return this.messageFromSnapshot(snapshot);
  }

  async markUserMessageFailed(
    businessId: string,
    conversationId: string,
    userMessageId: string,
  ): Promise<void> {
    const messageRef = this.messages(businessId, conversationId).doc(userMessageId);
    await this.runFirestoreOperation(
      'assistant.message.mark-failed',
      () => messageRef.update({ status: 'failed' }),
    );
  }
}
