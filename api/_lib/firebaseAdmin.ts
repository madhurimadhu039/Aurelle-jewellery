/**
 * Aurelle Jewellery — Firebase Admin SDK Initialization
 * Trusted server-side singleton for Vercel Serverless Functions (/api/*).
 *
 * SECURITY NOTICE:
 * - This file runs strictly on the backend (Node.js runtime).
 * - NEVER import this file into frontend React/Vite code under src/.
 * - Private keys and service account credentials must never be exposed or logged.
 * - Production fails closed if valid service-account credentials are missing or invalid.
 */

import { initializeApp, getApps, getApp, cert, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';

interface ValidatedServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

let appInstance: App | undefined;
let dbInstance: Firestore | undefined;
let authInstance: Auth | undefined;
let initializedByHelper = false;
let initializedWithEmulator = false;

function isProductionEnvironment(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production'
  );
}

function isEmulatorConfigured(): boolean {
  return Boolean(
    process.env.FIRESTORE_EMULATOR_HOST?.trim() ||
    process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()
  );
}

function isValidClientEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidPrivateKey(key: string): boolean {
  return (
    key.includes('-----BEGIN ') &&
    key.includes('PRIVATE KEY-----') &&
    key.includes('-----END ')
  );
}

function validateCredentialFields(
  projectId: unknown,
  clientEmail: unknown,
  privateKey: unknown,
  sourceLabel: string
): ValidatedServiceAccount {
  const normalizedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  const normalizedClientEmail = typeof clientEmail === 'string' ? clientEmail.trim() : '';
  const normalizedPrivateKey =
    typeof privateKey === 'string' ? privateKey.replace(/\\n/g, '\n').trim() : '';

  if (!normalizedProjectId) {
    throw new Error(
      `[FirebaseAdmin] Invalid configuration in ${sourceLabel}: missing valid project ID.`
    );
  }
  if (!isValidClientEmail(normalizedClientEmail)) {
    throw new Error(
      `[FirebaseAdmin] Invalid configuration in ${sourceLabel}: missing or malformed client email.`
    );
  }
  if (!isValidPrivateKey(normalizedPrivateKey)) {
    throw new Error(
      `[FirebaseAdmin] Invalid configuration in ${sourceLabel}: missing or malformed private key.`
    );
  }

  return {
    projectId: normalizedProjectId,
    clientEmail: normalizedClientEmail,
    privateKey: normalizedPrivateKey,
  };
}

/**
 * Parses and validates Firebase Service Account credentials from environment variables.
 * Throws a clear configuration error without exposing secret values if credentials are malformed/incomplete.
 * Returns null only when no service-account credential variables are present.
 */
function resolveServiceAccountCredentials(): ValidatedServiceAccount | null {
  const rawServiceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();

  // Option 1: Full JSON string stored in FIREBASE_SERVICE_ACCOUNT_KEY
  if (rawServiceAccountJson) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawServiceAccountJson);
    } catch {
      throw new Error(
        '[FirebaseAdmin] Invalid configuration: FIREBASE_SERVICE_ACCOUNT_KEY must be valid JSON.'
      );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        '[FirebaseAdmin] Invalid configuration: FIREBASE_SERVICE_ACCOUNT_KEY must be a JSON object.'
      );
    }

    return validateCredentialFields(
      parsed.project_id ?? process.env.FIREBASE_PROJECT_ID,
      parsed.client_email,
      parsed.private_key,
      'FIREBASE_SERVICE_ACCOUNT_KEY'
    );
  }

  // Option 2: Discrete environment variables (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY)
  const rawProjectId = process.env.FIREBASE_PROJECT_ID?.trim() || '';
  const rawClientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || '';
  const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY || '';

  const hasAnyDiscreteCredential = Boolean(rawClientEmail || rawPrivateKey.trim());
  if (!hasAnyDiscreteCredential) {
    return null;
  }

  return validateCredentialFields(
    rawProjectId,
    rawClientEmail,
    rawPrivateKey,
    'FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY'
  );
}

function verifyExistingCredentialedApp(existingApp: App, expectedProjectId: string): void {
  const existingProjectId =
    typeof existingApp.options?.projectId === 'string'
      ? existingApp.options.projectId.trim()
      : '';
  if (!existingApp.options?.credential || existingProjectId !== expectedProjectId) {
    throw new Error(
      '[FirebaseAdmin] Existing Firebase Admin app configuration cannot be safely verified.'
    );
  }
}

/**
 * Initializes and returns the Firebase Admin SDK singleton instances.
 * Fails closed in production if valid service-account credentials are missing or invalid.
 */
export function getFirebaseAdmin(): { app: App; db: Firestore; auth: Auth } {
  const isProd = isProductionEnvironment();
  const creds = resolveServiceAccountCredentials();

  if (isProd && !creds) {
    throw new Error(
      '[FirebaseAdmin] Production initialization failed: valid service-account credentials are required ' +
      '(set FIREBASE_SERVICE_ACCOUNT_KEY or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY).'
    );
  }

  if (creds) {
    if (appInstance && dbInstance && authInstance && initializedByHelper) {
      if (initializedWithEmulator) {
        throw new Error(
          '[FirebaseAdmin] Existing Firebase Admin app configuration cannot be safely verified.'
        );
      }
      verifyExistingCredentialedApp(appInstance, creds.projectId);
      return { app: appInstance, db: dbInstance, auth: authInstance };
    }

    const existingApps = getApps();
    if (existingApps.length > 0) {
      const existingApp = getApp();
      verifyExistingCredentialedApp(existingApp, creds.projectId);
      appInstance = existingApp;
    } else {
      appInstance = initializeApp({
        credential: cert({
          projectId: creds.projectId,
          clientEmail: creds.clientEmail,
          privateKey: creds.privateKey,
        }),
        projectId: creds.projectId,
      });
    }

    initializedByHelper = true;
    initializedWithEmulator = false;
    dbInstance = getFirestore(appInstance);
    authInstance = getAuth(appInstance);
    return { app: appInstance, db: dbInstance, auth: authInstance };
  }

  // Non-production local Firebase Emulator path (requires explicit emulator environment variables)
  if (!isProd && isEmulatorConfigured()) {
    const emulatorProjectId =
      process.env.FIREBASE_PROJECT_ID?.trim() || 'aurelle-jewellery';

    if (appInstance && dbInstance && authInstance && initializedByHelper && initializedWithEmulator) {
      return { app: appInstance, db: dbInstance, auth: authInstance };
    }

    const existingApps = getApps();
    if (existingApps.length > 0) {
      const existingApp = getApp();
      const existingProjectId =
        typeof existingApp.options?.projectId === 'string'
          ? existingApp.options.projectId.trim()
          : '';
      if (existingProjectId !== emulatorProjectId) {
        throw new Error(
          '[FirebaseAdmin] Existing Firebase Admin app configuration cannot be safely verified.'
        );
      }
      appInstance = existingApp;
    } else {
      appInstance = initializeApp({
        projectId: emulatorProjectId,
      });
    }

    initializedByHelper = true;
    initializedWithEmulator = true;
    dbInstance = getFirestore(appInstance);
    authInstance = getAuth(appInstance);
    return { app: appInstance, db: dbInstance, auth: authInstance };
  }

  throw new Error(
    '[FirebaseAdmin] Missing Firebase Admin credentials. Configure FIREBASE_SERVICE_ACCOUNT_KEY or ' +
    'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY ' +
    '(or explicitly set FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST for local emulator use).'
  );
}

/**
 * Check if valid Firebase Admin service-account credentials are configured.
 * Returns false when credentials are missing, invalid, or emulator-only.
 */
export function isFirebaseAdminConfigured(): boolean {
  try {
    const creds = resolveServiceAccountCredentials();
    if (!creds) {
      return false;
    }
    if (isProductionEnvironment() && !creds.projectId) {
      return false;
    }
    return Boolean(creds.projectId && creds.clientEmail && creds.privateKey);
  } catch {
    return false;
  }
}

// Convenience accessors that initialize on first call
export const adminDb = {
  get instance(): Firestore {
    return getFirebaseAdmin().db;
  },
};

export const adminAuth = {
  get instance(): Auth {
    return getFirebaseAdmin().auth;
  },
};
