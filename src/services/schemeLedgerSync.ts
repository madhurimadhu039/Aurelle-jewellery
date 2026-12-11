import type { LedgerEntry, SchemeEnrollment, UserProfile } from '../types';

export const SCHEMES_STORAGE_KEY = 'aurelle_schemes';
export const ENROLLMENTS_DEMO_STORAGE_KEY = 'aurelle_scheme_enrollments';
export const ENROLLMENTS_ADMIN_CACHE_KEY = 'aurelle_scheme_enrollments_admin';
export const LEDGER_STORAGE_KEY = 'aurelle_customer_ledger';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export function isValidAuthenticatedUid(uid?: string | null): uid is string {
  return typeof uid === 'string' && uid.trim().length > 0 && uid.trim() !== 'patron-guest-demo';
}

export function getUserEnrollmentsCacheKey(uid: string): string {
  return `${ENROLLMENTS_DEMO_STORAGE_KEY}_${uid}`;
}

export function getUserLedgerCacheKey(uid: string): string {
  return `${LEDGER_STORAGE_KEY}_${uid}`;
}

export function getRecordOwnerUid(
  record?: { customerId?: string | null; customerUid?: string | null; uid?: string | null } | null
): string {
  if (!record) return '';
  if (typeof record.customerId === 'string' && record.customerId.trim()) {
    return record.customerId.trim();
  }
  if (typeof record.customerUid === 'string' && record.customerUid.trim()) {
    return record.customerUid.trim();
  }
  if (typeof record.uid === 'string' && record.uid.trim()) {
    return record.uid.trim();
  }
  return '';
}

export function isEnrollmentOwnedByUid(
  enrollment: Pick<SchemeEnrollment, 'customerId' | 'customerUid' | 'isSampleData'> | null | undefined,
  authUid?: string | null
): boolean {
  if (!enrollment || enrollment.isSampleData === true) return false;
  if (!isValidAuthenticatedUid(authUid)) return false;
  return getRecordOwnerUid(enrollment) === authUid.trim();
}

export function sortEnrollmentsNewestFirst(records: SchemeEnrollment[]): SchemeEnrollment[] {
  return [...records].sort((a, b) => {
    const aTime = Date.parse((a as any).createdAt || a.startDate || '') || 0;
    const bTime = Date.parse((b as any).createdAt || b.startDate || '') || 0;
    if (bTime !== aTime) return bTime - aTime;
    return (b.id || '').localeCompare(a.id || '');
  });
}

/**
 * Applies strict principal isolation for scheme enrollments.
 * - Firebase production mode: rejects sample records and filters customer records strictly by authenticated UID.
 * - Offline/demo mode: preserves specimen demo records and demo matching.
 */
export function filterEnrollmentsForPrincipal(
  records: SchemeEnrollment[],
  options: {
    isFirebaseConfigured: boolean;
    isAdmin: boolean;
    authUid?: string | null;
    demoUser?: UserProfile | null;
  }
): SchemeEnrollment[] {
  const { isFirebaseConfigured, isAdmin, authUid, demoUser } = options;

  if (isFirebaseConfigured) {
    const nonSample = records.filter((e) => e && e.isSampleData !== true);
    if (isAdmin) {
      return sortEnrollmentsNewestFirst(nonSample);
    }
    if (!isValidAuthenticatedUid(authUid)) {
      return [];
    }
    const cleanUid = authUid.trim();
    return sortEnrollmentsNewestFirst(
      nonSample.filter((e) => getRecordOwnerUid(e) === cleanUid)
    );
  }

  // Offline / demo mode fallback
  if (isAdmin) {
    return sortEnrollmentsNewestFirst(records);
  }

  if (demoUser && demoUser.email) {
    const userEmail = demoUser.email.trim().toLowerCase();
    const userPhoneDigits = (demoUser.phone || '').replace(/\D/g, '');
    const userUid = demoUser.uid;

    return records.filter((e) => {
      if (e.customerEmail && e.customerEmail.toLowerCase() === userEmail) return true;
      if (userPhoneDigits.length >= 4 && e.customerPhone) {
        const recPhoneDigits = e.customerPhone.replace(/\D/g, '');
        if (recPhoneDigits.endsWith(userPhoneDigits) || userPhoneDigits.endsWith(recPhoneDigits)) {
          return true;
        }
      }
      if (userUid && (e.customerId === userUid || e.customerUid === userUid)) return true;
      return false;
    });
  }

  return records.filter((e) => e.isSampleData === true);
}

export function readStoredEnrollments(
  storage: StorageLike | undefined,
  storageKey: string
): SchemeEnrollment[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeStoredEnrollments(
  storage: StorageLike | undefined,
  storageKey: string,
  entries: SchemeEnrollment[]
): void {
  if (!storage) return;
  try {
    storage.setItem(storageKey, JSON.stringify(entries));
  } catch {}
}

/**
 * Clears UID-scoped and admin Scheme & Ledger caches on logout or account switch.
 */
export function clearSchemeAndLedgerCaches(
  storage: StorageLike | undefined,
  uid?: string | null,
  options?: { isFirebaseConfigured?: boolean }
): void {
  if (!storage) return;
  try {
    storage.removeItem(ENROLLMENTS_ADMIN_CACHE_KEY);
    storage.removeItem(LEDGER_STORAGE_KEY);

    if (options?.isFirebaseConfigured !== false) {
      storage.removeItem(ENROLLMENTS_DEMO_STORAGE_KEY);
    }

    if (uid && uid.trim()) {
      const cleanUid = uid.trim();
      storage.removeItem(getUserEnrollmentsCacheKey(cleanUid));
      storage.removeItem(getUserLedgerCacheKey(cleanUid));
    }

    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (
          key &&
          (key.startsWith(`${ENROLLMENTS_DEMO_STORAGE_KEY}_`) ||
            key.startsWith(`${LEDGER_STORAGE_KEY}_`))
        ) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach((k) => storage.removeItem(k));
    }
  } catch {}
}

export function calculateLedgerSummary(
  entries: Array<Pick<LedgerEntry, 'debit' | 'credit'>>
): { totalDebit: number; totalCredit: number; netBalance: number } {
  let totalDebit = 0;
  let totalCredit = 0;

  for (const item of entries) {
    const debit = typeof item?.debit === 'number' && Number.isFinite(item.debit) ? item.debit : 0;
    const credit = typeof item?.credit === 'number' && Number.isFinite(item.credit) ? item.credit : 0;
    totalDebit += debit;
    totalCredit += credit;
  }

  return {
    totalDebit,
    totalCredit,
    netBalance: totalDebit - totalCredit,
  };
}

export function computeNetLedgerBalance(
  entries: Array<{ debit?: number; credit?: number }>
): number {
  return calculateLedgerSummary(
    entries.map((e) => ({
      debit: typeof e.debit === 'number' ? e.debit : 0,
      credit: typeof e.credit === 'number' ? e.credit : 0,
    }))
  ).netBalance;
}

/**
 * Resolves a customer's Firebase Auth UID safely from existing records when an administrator
 * specifies name/email/phone without pasting the UID manually.
 * Returns empty string if no unambiguous UID exists.
 */
export function resolveCustomerUidFromRecords(
  hint: { customerId?: string; email?: string; phone?: string },
  records: Array<{
    customerId?: string | null;
    customerUid?: string | null;
    uid?: string | null;
    customerEmail?: string | null;
    email?: string | null;
    customerPhone?: string | null;
    phone?: string | null;
  }>
): string {
  if (isValidAuthenticatedUid(hint.customerId)) {
    return hint.customerId.trim();
  }

  const normalizedEmail = typeof hint.email === 'string' ? hint.email.trim().toLowerCase() : '';
  const phoneDigits = typeof hint.phone === 'string' ? hint.phone.replace(/\D/g, '') : '';
  const phoneTail10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : '';

  const emailMatchedUids = new Set<string>();
  const phoneMatchedUids = new Set<string>();

  for (const rec of records) {
    const recUid = getRecordOwnerUid(rec);
    if (!isValidAuthenticatedUid(recUid)) continue;

    const recEmail =
      (typeof rec.customerEmail === 'string' ? rec.customerEmail : rec.email || '')
        .trim()
        .toLowerCase();
    if (normalizedEmail && recEmail && recEmail === normalizedEmail) {
      emailMatchedUids.add(recUid);
    }

    if (phoneTail10) {
      const recDigits = (
        typeof rec.customerPhone === 'string' ? rec.customerPhone : rec.phone || ''
      ).replace(/\D/g, '');
      if (recDigits.length >= 10 && recDigits.slice(-10) === phoneTail10) {
        phoneMatchedUids.add(recUid);
      }
    }
  }

  if (emailMatchedUids.size === 1) {
    return Array.from(emailMatchedUids)[0];
  }
  if (phoneMatchedUids.size === 1) {
    return Array.from(phoneMatchedUids)[0];
  }
  return '';
}
