export interface SafeErrorDiagnostic {
  code: string;
  message: string;
}

export interface FirestoreOperationContext {
  projectId: string;
  databaseId: string;
  operation: string;
}

function getErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return 'unknown';
  }

  const code = error.code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 16) {
    return String(code);
  }
  return typeof code === 'string' && /^[A-Za-z0-9_/-]{1,64}$/.test(code)
    ? code
    : 'unknown';
}

function sanitizeMessage(message: string): string {
  return message
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, '[private key redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[token redacted]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email redacted]')
    .replace(/["']?(?:private[_ -]?key|client[_ -]?email|client[_ -]?secret|access[_ -]?token|refresh[_ -]?token|api[_ -]?key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^,;}\]]+)/gi, '[credential redacted]')
    .replace(/projects\/[^/\s]+\/databases\/[^/\s]+\/documents\/[^\s,;]+/gi, '[Firestore document path redacted]')
    .replace(/(?:businesses|members)\/[^\s,;]+/gi, '[business path redacted]')
    .replace(/["']?(?:uid|user_?id|owner_?id|business_?id|email|name)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^,;}\]]+)/gi, '[customer field redacted]')
    .replace(/https?:\/\/\S+/gi, '[URL redacted]')
    .replace(/[A-Za-z]:\\[^\s,;]+/g, '[local path redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 500);
}

export function getSafeErrorDiagnostic(error: unknown): SafeErrorDiagnostic {
  const message = error instanceof Error ? error.message : 'Unknown error';
  return {
    code: getErrorCode(error),
    message: sanitizeMessage(message) || 'Unknown error',
  };
}

export function logSafeFirestoreError(
  context: FirestoreOperationContext,
  error: unknown,
): void {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  console.error('[Firestore] Operation failed:', {
    ...context,
    ...getSafeErrorDiagnostic(error),
  });
}
