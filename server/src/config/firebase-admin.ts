import * as dotenv from 'dotenv';
dotenv.config();

import { initializeApp, getApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import * as fs from 'fs';
import * as path from 'path';

let credentialProjectId = 'unknown';

if (!getApps().length) {
  const credentialsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

  if (!credentialsPath) {
    throw new Error('GOOGLE_APPLICATION_CREDENTIALS is not set in environment variables.');
  }

  const resolvedPath = path.resolve(credentialsPath);

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Service account file not found at: ${resolvedPath}`);
  }

  let serviceAccount: object;
  try {
    const fileContent = fs.readFileSync(resolvedPath, 'utf8');
    serviceAccount = JSON.parse(fileContent);
  } catch (error) {
    throw new Error('Failed to parse service account JSON. Ensure the file is valid JSON.');
  }

  const projectId = (serviceAccount as { project_id?: unknown }).project_id;
  credentialProjectId = typeof projectId === 'string' ? projectId : 'unknown';

  initializeApp({
    credential: cert(serviceAccount),
    projectId: (serviceAccount as any).project_id,
  });
}

const defaultAdminApp = getApp();
export const adminAppName = defaultAdminApp.name;
export const adminProjectId = defaultAdminApp.options.projectId ?? 'unknown';
export const adminCredentialProjectId = credentialProjectId;
export const adminAuth = getAuth();
export const adminDb = getFirestore(defaultAdminApp, 'default');