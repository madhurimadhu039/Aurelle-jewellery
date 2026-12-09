import type { PayDueRecord } from '../types';

export const PAY_DUES_STORAGE_KEY = 'aurelle_pay_dues';
export const LAST_AUTH_UID_STORAGE_KEY = 'aurelle_last_auth_uid';

export interface VerificationResult {
  success: boolean;
  verified: boolean;
  requiresAuth?: boolean;
  requiresContact?: boolean;
  record?: PayDueRecord;
  maskedRecord?: Partial<PayDueRecord>;
  error?: string;
  message?: string;
}

export interface ServerVerifyOptions {
  searchRef: string;
  hasAuthenticatedUser: boolean;
  getIdToken: () => Promise<string>;
  fetchFn?: typeof fetch;
}

/**
 * Verifies a Pay Due invoice exclusively via the authenticated backend API
 * (/api/pay-dues/lookup). Never reads localStorage, mock data, or client caches.
 */
export async function verifyPayDueWithServer({
  searchRef,
  hasAuthenticatedUser,
  getIdToken,
  fetchFn = fetch,
}: ServerVerifyOptions): Promise<VerificationResult> {
  const cleaned = typeof searchRef === 'string' ? searchRef.trim() : '';
  if (!cleaned) {
    return {
      success: false,
      verified: false,
      error: 'Please enter your exact Invoice / Bill ID (e.g. AUR-INV-2026-8941).',
    };
  }

  if (!hasAuthenticatedUser) {
    return {
      success: false,
      verified: false,
      requiresAuth: true,
      error: 'Authentication required: Please sign in to verify your Pay Due invoice.',
    };
  }

  let idToken = '';
  try {
    idToken = (await getIdToken()) || '';
  } catch {
    idToken = '';
  }

  if (!idToken.trim()) {
    return {
      success: false,
      verified: false,
      requiresAuth: true,
      error: 'Session expired: Please sign in again to verify your Pay Due invoice.',
    };
  }

  const response = await fetchFn('/api/pay-dues/lookup', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${idToken.trim()}`,
    },
    cache: 'no-store',
    body: JSON.stringify({ billNumber: cleaned }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data?.success || !data?.record) {
    return {
      success: false,
      verified: false,
      requiresAuth: response.status === 401,
      error:
        data?.error ||
        'No verified Pay Due invoice was found for your account with this invoice ID.',
    };
  }

  const record = data.record as PayDueRecord;
  return {
    success: true,
    verified: true,
    record,
    message: `Record verified securely with Aurelle Guild Registry for ${record.billNumber}.`,
  };
}
