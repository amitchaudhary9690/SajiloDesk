import type { Firestore } from 'firebase-admin/firestore';
import { getSafeErrorDiagnostic } from '../utils/safe-error-diagnostic';

type DiagnosticStatus = 'success' | 'failure' | 'skipped';

function report(
  operation: string,
  status: DiagnosticStatus,
  projectId: string,
  databaseId: string,
  code: string,
  message: string,
): void {
  console.log(JSON.stringify({
    operation,
    status,
    projectId,
    databaseId,
    code,
    message,
  }));
}

function isDocumentId(value: string): boolean {
  return value.length > 0 && !value.includes('/');
}

function getStringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) {
    return undefined;
  }
  const property = Reflect.get(value, key);
  return typeof property === 'string' ? property : undefined;
}

function getFirestoreEndpoint(db: Firestore): string {
  try {
    const settings = Reflect.get(db, '_settings') as unknown;
    const host = getStringProperty(settings, 'servicePath') ?? getStringProperty(settings, 'host');
    const portValue = typeof settings === 'object' && settings !== null
      ? Reflect.get(settings, 'port')
      : undefined;
    const port = typeof portValue === 'number' ? portValue : undefined;

    if (host) {
      const url = new URL(host.includes('://') ? host : `http://${host}`);
      return `${url.hostname}${port ? `:${port}` : ''}`;
    }
  } catch {
    return 'unavailable';
  }

  return process.env.FIRESTORE_EMULATOR_HOST
    ? 'emulator host configured (value unavailable)'
    : 'firestore.googleapis.com (SDK default)';
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    report(
      'Verify development environment',
      'failure',
      'unknown',
      'unknown',
      'ENVIRONMENT',
      'The Firestore diagnostic is disabled in production.',
    );
    process.exitCode = 1;
    return;
  }

  let adminProjectId = 'unknown';
  let adminAppName = 'unknown';
  let credentialProjectId = 'unknown';
  let adminDb: Firestore;

  try {
    const firebaseAdmin = await import('../config/firebase-admin');
    adminProjectId = firebaseAdmin.adminProjectId;
    adminAppName = firebaseAdmin.adminAppName;
    credentialProjectId = firebaseAdmin.adminCredentialProjectId;
    adminDb = firebaseAdmin.adminDb;
  } catch (error: unknown) {
    const diagnostic = getSafeErrorDiagnostic(error);
    report(
      'Initialize Firebase Admin',
      'failure',
      adminProjectId,
      'unknown',
      diagnostic.code,
      diagnostic.message,
    );
    process.exitCode = 1;
    return;
  }

  const databaseId = adminDb.databaseId;
  const environmentOverrides = {
    GCLOUD_PROJECT: Boolean(process.env.GCLOUD_PROJECT),
    GOOGLE_CLOUD_PROJECT: Boolean(process.env.GOOGLE_CLOUD_PROJECT),
    FIREBASE_CONFIG: Boolean(process.env.FIREBASE_CONFIG),
    FIRESTORE_EMULATOR_HOST: Boolean(process.env.FIRESTORE_EMULATOR_HOST),
    FIREBASE_AUTH_EMULATOR_HOST: Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST),
    FIRESTORE_PREFER_REST: Boolean(process.env.FIRESTORE_PREFER_REST),
    GOOGLE_APPLICATION_CREDENTIALS: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS),
    FIRESTORE_DIAGNOSTIC_TEST_UID: Boolean(process.env.FIRESTORE_DIAGNOSTIC_TEST_UID),
    FIRESTORE_DIAGNOSTIC_BUSINESS_ID: Boolean(process.env.FIRESTORE_DIAGNOSTIC_BUSINESS_ID),
  };
  console.log(JSON.stringify({
    operation: 'Admin SDK connection metadata',
    status: 'success',
    adminAppName,
    adminProjectId,
    credentialProjectId,
    databaseId,
    firestoreEndpoint: getFirestoreEndpoint(adminDb),
    environmentOverrides,
  }));

  let hasFailures = false;
  const targetMatches = adminProjectId === 'sajilodeskai' && databaseId === 'default';
  report(
    'Verify Admin SDK project and database IDs',
    targetMatches ? 'success' : 'failure',
    adminProjectId,
    databaseId,
    targetMatches ? 'none' : 'CONFIGURATION',
    targetMatches ? 'Configured target matches expected project/database.' : 'Configured target does not match expected project/database.',
  );
  hasFailures = !targetMatches;

  const runCheck = async (operation: string, check: () => Promise<unknown>): Promise<void> => {
    try {
      await check();
      report(operation, 'success', adminProjectId, databaseId, 'none', 'Operation completed.');
    } catch (error: unknown) {
      const diagnostic = getSafeErrorDiagnostic(error);
      report(operation, 'failure', adminProjectId, databaseId, diagnostic.code, diagnostic.message);
      hasFailures = true;
    }
  };

  await runCheck(
    "collection('businesses').limit(1).get",
    () => adminDb.collection('businesses').limit(1).get(),
  );

  await runCheck(
    "collectionGroup('members').limit(1).get",
    () => adminDb.collectionGroup('members').limit(1).get(),
  );

  const testUid = process.env.FIRESTORE_DIAGNOSTIC_TEST_UID?.trim();
  if (!testUid || !isDocumentId(testUid)) {
    report(
      "collectionGroup('members').where('uid', '==', testUid).limit(1).get",
      'skipped',
      adminProjectId,
      databaseId,
      'CONFIGURATION',
      'Set FIRESTORE_DIAGNOSTIC_TEST_UID to a valid Firebase Auth UID to run this check.',
    );
    hasFailures = true;
  } else {
    await runCheck(
      "collectionGroup('members').where('uid', '==', authenticatedUid).limit(1).get",
      () => adminDb.collectionGroup('members')
        .where('uid', '==', testUid)
        .limit(1)
        .get(),
    );
  }

  const businessId = process.env.FIRESTORE_DIAGNOSTIC_BUSINESS_ID?.trim();
  if (!businessId) {
    report(
      'businesses/{businessId}/members/{testUid}.get',
      'skipped',
      adminProjectId,
      databaseId,
      'NOT_RUN',
      'Set FIRESTORE_DIAGNOSTIC_BUSINESS_ID to run the optional direct membership lookup.',
    );
  } else if (!isDocumentId(businessId)) {
    report(
      'businesses/{businessId}/members/{testUid}.get',
      'failure',
      adminProjectId,
      databaseId,
      'CONFIGURATION',
      'FIRESTORE_DIAGNOSTIC_BUSINESS_ID must be a valid Firestore document ID.',
    );
    hasFailures = true;
  } else if (!testUid || !isDocumentId(testUid)) {
    report(
      'businesses/{businessId}/members/{testUid}.get',
      'skipped',
      adminProjectId,
      databaseId,
      'CONFIGURATION',
      'Set FIRESTORE_DIAGNOSTIC_TEST_UID before running the direct membership lookup.',
    );
    hasFailures = true;
  } else {
    await runCheck(
      'businesses/{businessId}/members/{testUid}.get',
      () => adminDb.collection('businesses')
        .doc(businessId)
        .collection('members')
        .doc(testUid)
        .get(),
    );
  }

  if (hasFailures) {
    process.exitCode = 1;
  }
}

void main();
