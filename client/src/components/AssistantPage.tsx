import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import type { BusinessWithRole } from '../lib/business-api';
import {
  createAssistantConversation,
  listAssistantConversations,
  listAssistantMessages,
  sendAssistantMessage,
  type AssistantConversation,
  type AssistantMessage,
} from '../lib/assistant-api';
import './AssistantPage.css';

interface AssistantPageProps {
  user: User;
  business: BusinessWithRole;
  onBack: () => void;
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(value));
}

export default function AssistantPage({ user, business, onBack }: AssistantPageProps) {
  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const [selectedConversation, setSelectedConversation] = useState<AssistantConversation | null>(null);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [retryMessage, setRetryMessage] = useState('');
  const [loadingConversations, setLoadingConversations] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [sending, setSending] = useState(false);
  const [pageError, setPageError] = useState('');
  const [messageError, setMessageError] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messageLoadId = useRef(0);
  const selectedConversationId = useRef<string | null>(null);

  const refreshConversations = useCallback(async () => {
    setPageError('');
    setLoadingConversations(true);
    try {
      setConversations(await listAssistantConversations(user, business.businessId));
    } catch (error: unknown) {
      setPageError(getErrorMessage(error, 'Unable to load conversations.'));
    } finally {
      setLoadingConversations(false);
    }
  }, [business.businessId, user]);

  useEffect(() => {
    let active = true;
    listAssistantConversations(user, business.businessId)
      .then((loadedConversations) => {
        if (active) {
          setConversations(loadedConversations);
          setPageError('');
        }
      })
      .catch((error: unknown) => {
        if (active) setPageError(getErrorMessage(error, 'Unable to load conversations.'));
      })
      .finally(() => {
        if (active) setLoadingConversations(false);
      });
    return () => {
      active = false;
    };
  }, [business.businessId, user]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, sending]);

  const openConversation = async (conversation: AssistantConversation) => {
    const requestId = ++messageLoadId.current;
    selectedConversationId.current = conversation.conversationId;
    setSelectedConversation(conversation);
    setMessages([]);
    setMessageError('');
    setLoadingMessages(true);
    try {
      const loadedMessages = await listAssistantMessages(
        user,
        business.businessId,
        conversation.conversationId,
      );
      if (messageLoadId.current === requestId) setMessages(loadedMessages);
    } catch (error: unknown) {
      if (messageLoadId.current === requestId) {
        setMessageError(getErrorMessage(error, 'Unable to load this conversation.'));
      }
    } finally {
      if (messageLoadId.current === requestId) setLoadingMessages(false);
    }
  };

  const startConversation = async () => {
    setCreatingConversation(true);
    setPageError('');
    setMessageError('');
    try {
      const conversation = await createAssistantConversation(user, business.businessId);
      messageLoadId.current += 1;
      selectedConversationId.current = conversation.conversationId;
      setConversations((current) => [conversation, ...current]);
      setSelectedConversation(conversation);
      setMessages([]);
      setDraft('');
      setRetryMessage('');
    } catch (error: unknown) {
      setPageError(getErrorMessage(error, 'Unable to create a conversation.'));
    } finally {
      setCreatingConversation(false);
    }
  };

  const submitMessage = async (content: string) => {
    if (!selectedConversation || !content.trim() || sending) return;
    const conversationId = selectedConversation.conversationId;
    setSending(true);
    setMessageError('');
    try {
      const turn = await sendAssistantMessage(
        user,
        business.businessId,
        conversationId,
        content.trim(),
      );
      if (selectedConversationId.current === conversationId) {
        setMessages((current) => [...current, turn.userMessage, turn.assistantMessage]);
      }
      setDraft((current) => current === content ? '' : current);
      setRetryMessage('');
      await refreshConversations();
    } catch (error: unknown) {
      const sendErrorMessage = getErrorMessage(error, 'Unable to send your message.');
      setRetryMessage(content);
      setMessageError(sendErrorMessage);
      try {
        const latestMessages = await listAssistantMessages(
          user,
          business.businessId,
          conversationId,
        );
        if (selectedConversationId.current === conversationId) setMessages(latestMessages);
      } catch (refreshError: unknown) {
        if (selectedConversationId.current === conversationId) {
          setMessageError(
            `${sendErrorMessage} Conversation history could not be refreshed: ${getErrorMessage(refreshError, 'please retry.')}`,
          );
        }
      }
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitMessage(draft);
  };

  return (
    <section className="assistant-page" aria-labelledby="assistant-heading">
      <header className="assistant-header">
        <div>
          <button className="assistant-back-button" onClick={onBack} type="button">
            ← Businesses
          </button>
          <p className="assistant-business-name">{business.name}</p>
          <h2 id="assistant-heading">AI Customer Assistant</h2>
        </div>
        <button
          className="assistant-button assistant-button-primary"
          disabled={creatingConversation}
          onClick={() => void startConversation()}
          type="button"
        >
          {creatingConversation ? 'Creating…' : 'New conversation'}
        </button>
      </header>

      {pageError && (
        <div className="assistant-alert" role="alert">
          <span>{pageError}</span>
          <button className="assistant-button" onClick={() => void refreshConversations()} type="button">
            Retry
          </button>
        </div>
      )}

      <div className="assistant-layout">
        <aside className="assistant-sidebar" aria-label="Conversation history">
          <div className="assistant-sidebar-heading">
            <h3>Conversations</h3>
            <span>{loadingConversations ? 'Loading…' : conversations.length}</span>
          </div>
          {loadingConversations ? (
            <div className="assistant-sidebar-state" role="status">Loading conversations…</div>
          ) : conversations.length === 0 ? (
            <div className="assistant-sidebar-state">No conversations yet.</div>
          ) : (
            <ul className="assistant-conversation-list">
              {conversations.map((conversation) => (
                <li key={conversation.conversationId}>
                  <button
                    className={`assistant-conversation-item${selectedConversation?.conversationId === conversation.conversationId ? ' is-selected' : ''}`}
                    onClick={() => void openConversation(conversation)}
                    type="button"
                  >
                    <span className="assistant-conversation-title">{conversation.title}</span>
                    <span className="assistant-conversation-date">{formatTime(conversation.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <div className="assistant-chat">
          {!selectedConversation ? (
            <div className="assistant-chat-empty">
              <h3>Ask about the business</h3>
              <p>Start a conversation to get answers based on current business and product information.</p>
              <button
                className="assistant-button assistant-button-primary"
                disabled={creatingConversation}
                onClick={() => void startConversation()}
                type="button"
              >
                Start a conversation
              </button>
            </div>
          ) : (
            <>
              <div className="assistant-chat-title">
                <h3>{selectedConversation.title}</h3>
                <span>{business.name}</span>
              </div>
              <div className="assistant-messages" aria-live="polite">
                {loadingMessages ? (
                  <div className="assistant-chat-empty" role="status">Loading messages…</div>
                ) : messages.length === 0 ? (
                  <div className="assistant-chat-empty">
                    <p>Send a message in Nepali, English, or a mix of both.</p>
                  </div>
                ) : (
                  messages.map((message) => (
                    <article
                      className={`assistant-message assistant-message-${message.role}`}
                      key={message.messageId}
                    >
                      <div className="assistant-message-content" dir="auto">{message.content}</div>
                      <div className="assistant-message-meta">
                        {formatTime(message.createdAt)}
                        {message.status === 'pending' && ' · Sending'}
                        {message.status === 'failed' && ' · Not sent'}
                      </div>
                    </article>
                  ))
                )}
                {sending && (
                  <div className="assistant-thinking" role="status">
                    <span className="assistant-spinner" aria-hidden="true" />
                    SajiloDesk AI is responding…
                  </div>
                )}
                <div ref={messagesEndRef} />
              </div>

              {messageError && (
                <div className="assistant-alert assistant-message-alert" role="alert">
                  <span>{messageError}</span>
                  {retryMessage && (
                    <button
                      className="assistant-button"
                      disabled={sending}
                      onClick={() => void submitMessage(retryMessage)}
                      type="button"
                    >
                      Retry
                    </button>
                  )}
                </div>
              )}

              <form className="assistant-composer" onSubmit={handleSubmit}>
                <label className="assistant-sr-only" htmlFor="assistant-message-input">
                  Your message
                </label>
                <textarea
                  id="assistant-message-input"
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setRetryMessage('');
                    setMessageError('');
                  }}
                  maxLength={4000}
                  placeholder="Type in Nepali or English…"
                  rows={3}
                  disabled={sending}
                />
                <div className="assistant-composer-footer">
                  <span>{draft.length}/4000</span>
                  <button
                    className="assistant-button assistant-button-primary"
                    disabled={sending || !draft.trim()}
                    type="submit"
                  >
                    {sending ? 'Sending…' : 'Send'}
                  </button>
                </div>
              </form>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
