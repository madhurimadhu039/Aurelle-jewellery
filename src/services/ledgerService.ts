import { 
  collection, 
  doc, 
  getDocs, 
  setDoc,
  query,
  where,
} from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { authService } from './authService';
import { LedgerEntry } from '../types';
import { MOCK_LEDGER_ENTRIES } from '../data/mockData';
import {
  calculateLedgerSummary,
  clearSchemeAndLedgerCaches,
  computeNetLedgerBalance,
  getUserLedgerCacheKey,
  isValidAuthenticatedUid,
  LEDGER_STORAGE_KEY,
} from './schemeLedgerSync';

const LEDGER_KEY = LEDGER_STORAGE_KEY;

function getCustomerLedgerKey(uid: string): string {
  return getUserLedgerCacheKey(uid);
}

function sortLedgerEntriesNewestFirst(entries: LedgerEntry[]): LedgerEntry[] {
  return [...entries].sort((a, b) => {
    const dateCompare = (b.date || '').localeCompare(a.date || '');
    if (dateCompare !== 0) return dateCompare;
    return (b.id || '').localeCompare(a.id || '');
  });
}

function readCachedEntries(storageKey: string, seedDemoIfEmpty = false): LedgerEntry[] {
  const data = localStorage.getItem(storageKey);
  if (data) {
    try {
      const parsed = JSON.parse(data);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      console.error(e);
      return seedDemoIfEmpty ? MOCK_LEDGER_ENTRIES : [];
    }
  }
  if (seedDemoIfEmpty) {
    localStorage.setItem(storageKey, JSON.stringify(MOCK_LEDGER_ENTRIES));
    return MOCK_LEDGER_ENTRIES;
  }
  return [];
}

function readCustomerEntries(uid: string): LedgerEntry[] {
  return readCachedEntries(getCustomerLedgerKey(uid), false).filter(
    (e) => e.customerId === uid
  );
}

function stripUndefinedFields<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

export const ledgerService = {
  getEntries(filterCustomerId?: string): LedgerEntry[] {
    if (!isFirebaseConfigured) {
      const entries = readCachedEntries(LEDGER_KEY, true);
      if (filterCustomerId) {
        const cleaned = filterCustomerId.trim().toLowerCase();
        const digits = cleaned.replace(/\D/g, '');
        return entries.filter((e) => {
          if (e.customerId && e.customerId.toLowerCase() === cleaned) return true;
          if (e.customerEmail && e.customerEmail.toLowerCase() === cleaned) return true;
          if (e.customerPhone && digits.length >= 4 && e.customerPhone.replace(/\D/g, '').endsWith(digits)) return true;
          if (e.customerName && e.customerName.toLowerCase().includes(cleaned)) return true;
          return false;
        });
      }
      return entries;
    }

    const currentUid = auth?.currentUser?.uid || null;
    if (!isValidAuthenticatedUid(currentUid)) {
      return [];
    }
    const isAdminSession = authService.getCurrentUser()?.role === 'admin';

    // When a customer filter is supplied (or caller is not an admin session), strictly scope to authenticated UID
    if (filterCustomerId !== undefined || !isAdminSession) {
      return readCustomerEntries(currentUid);
    }

    return readCachedEntries(LEDGER_KEY, false);
  },

  clearCaches(uid?: string | null): void {
    clearSchemeAndLedgerCaches(localStorage, uid, { isFirebaseConfigured });
  },

  /**
   * Sync from Firestore.
   * Verified administrators fetch all ledger entries.
   * Authenticated customers query only their own ledger entries by customerId == auth.currentUser.uid.
   */
  async fetchFromFirestore(filterEmailOrUid?: string, _isAdmin = false): Promise<LedgerEntry[]> {
    if (!isFirebaseConfigured) {
      return ledgerService.getEntries(_isAdmin ? undefined : filterEmailOrUid);
    }

    const currentUid = auth?.currentUser?.uid;
    const isAdminUser = await authService.checkIsAdmin(auth?.currentUser);

    if (db) {
      try {
        if (isAdminUser) {
          // Administrators retain full access to all ledger records
          const snap = await getDocs(collection(db, 'ledgers'));
          const remote: LedgerEntry[] = [];
          snap.forEach((d) => remote.push({ id: d.id, ...(d.data() as any) }));
          const sorted = sortLedgerEntriesNewestFirst(remote);
          localStorage.setItem(LEDGER_KEY, JSON.stringify(sorted));
          return sorted;
        }

        // Customers query Firestore strictly by their authenticated Firebase UID
        if (!isValidAuthenticatedUid(currentUid)) {
          return [];
        }
        const q = query(
          collection(db, 'ledgers'),
          where('customerId', '==', currentUid)
        );
        const snap = await getDocs(q);
        const remote: LedgerEntry[] = [];
        snap.forEach((d) => {
          const item = { id: d.id, ...(d.data() as any) } as LedgerEntry;
          if (item.customerId === currentUid) {
            remote.push(item);
          }
        });
        const sorted = sortLedgerEntriesNewestFirst(remote);
        localStorage.setItem(getCustomerLedgerKey(currentUid), JSON.stringify(sorted));
        return sorted;
      } catch (e) {
        console.warn('Could not read ledgers from Firestore:', e);
      }
    }

    // Offline / error fallback applies the exact same UID restriction for non-admins
    if (isAdminUser) {
      return readCachedEntries(LEDGER_KEY, false);
    }
    return isValidAuthenticatedUid(currentUid) ? readCustomerEntries(currentUid) : [];
  },

  /**
   * Allows verified admins to look up a customer's UID from Firestore /users by email or phone.
   */
  async resolveCustomerUidFromUsers(hint: { email?: string; phone?: string }): Promise<string> {
    if (!isFirebaseConfigured || !db) return '';
    const isAdminUser = await authService.checkIsAdmin(auth?.currentUser);
    if (!isAdminUser) return '';

    const normalizedEmail = typeof hint.email === 'string' ? hint.email.trim().toLowerCase() : '';
    if (normalizedEmail) {
      try {
        const snap = await getDocs(
          query(collection(db, 'users'), where('email', '==', normalizedEmail))
        );
        if (snap.size === 1) {
          return snap.docs[0].id;
        }
      } catch {}
    }

    const cleanedPhone = typeof hint.phone === 'string' ? hint.phone.trim() : '';
    if (cleanedPhone) {
      try {
        const snap = await getDocs(
          query(collection(db, 'users'), where('phone', '==', cleanedPhone))
        );
        if (snap.size === 1) {
          return snap.docs[0].id;
        }
      } catch {}
    }

    return '';
  },

  async addEntry(entry: Omit<LedgerEntry, 'id' | 'balance'> & { balance?: number }): Promise<LedgerEntry> {
    const currentUid = auth?.currentUser?.uid;
    const currentEmail = auth?.currentUser?.email?.trim().toLowerCase();
    const normalizedCustomerEmail = entry.customerEmail?.trim().toLowerCase();

    if (isFirebaseConfigured) {
      const isAdminUser = await authService.checkIsAdmin(auth?.currentUser);
      if (!isAdminUser) {
        throw new Error(
          'Direct customer writes to the financial ledger are restricted. Ledger updates require administrator or server processing.'
        );
      }
      if (!db) {
        throw new Error('Firestore database is currently unavailable. Ledger entry could not be recorded.');
      }

      // Retain the target customer's UID when provided; never stamp the admin's UID onto customer records
      const targetCustomerId = entry.customerId?.trim() || undefined;
      if (!isValidAuthenticatedUid(targetCustomerId)) {
        throw new Error(
          'Customer Firebase UID (customerId) is required so the customer can securely view this ledger entry.'
        );
      }

      const entries = readCachedEntries(LEDGER_KEY, false);
      if (entry.refNumber) {
        const existingLocal = entries.find((e) => e.refNumber === entry.refNumber);
        if (existingLocal) {
          return existingLocal;
        }
        try {
          const existingRemote = await getDocs(
            query(collection(db, 'ledgers'), where('refNumber', '==', entry.refNumber))
          );
          if (!existingRemote.empty) {
            const firstDoc = existingRemote.docs[0];
            return { id: firstDoc.id, ...(firstDoc.data() as any) } as LedgerEntry;
          }
        } catch {}
      }

      // Compute customer running balance strictly from authoritative Firestore ledger entries
      let priorNetBalance = 0;
      if (entry.balance === undefined) {
        try {
          const customerSnap = await getDocs(
            query(collection(db, 'ledgers'), where('customerId', '==', targetCustomerId))
          );
          const remoteCustomerEntries: LedgerEntry[] = [];
          customerSnap.forEach((d) =>
            remoteCustomerEntries.push({ id: d.id, ...(d.data() as any) })
          );
          priorNetBalance = computeNetLedgerBalance(remoteCustomerEntries);
        } catch (e: any) {
          console.warn('Could not query authoritative Firestore ledger balance:', e);
          const code = typeof e?.code === 'string' ? e.code : '';
          if (code === 'permission-denied' || code.includes('permission')) {
            throw new Error(
              'Ledger balance verification denied: administrator privileges are required.'
            );
          }
          throw new Error(
            'Unable to verify the customer ledger balance from Firestore. Ledger entry was not recorded; please try again.'
          );
        }
      }

      const computedBalance =
        entry.balance ?? (priorNetBalance + (entry.debit || 0) - (entry.credit || 0));

      const newEntry: LedgerEntry = stripUndefinedFields({
        ...entry,
        customerId: targetCustomerId,
        customerEmail: normalizedCustomerEmail || undefined,
        id: 'led-' + Date.now(),
        balance: computedBalance,
      });

      try {
        await setDoc(doc(db, 'ledgers', newEntry.id), newEntry);
      } catch (e: any) {
        console.warn('Could not sync ledger entry to Firestore:', e);
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error('Ledger write denied: administrator privileges are required.');
        }
        throw new Error(
          e?.message || 'Unable to save ledger entry to the Aurelle database. Please try again later.'
        );
      }

      const updatedAdminEntries = [newEntry, ...entries];
      localStorage.setItem(LEDGER_KEY, JSON.stringify(updatedAdminEntries));
      if (targetCustomerId) {
        const existingCustomerEntries = readCustomerEntries(targetCustomerId);
        localStorage.setItem(
          getCustomerLedgerKey(targetCustomerId),
          JSON.stringify([newEntry, ...existingCustomerEntries])
        );
      }

      return newEntry;
    }

    // Demo / offline mode when Firebase is not configured
    const entries = readCachedEntries(LEDGER_KEY, true);
    if (entry.refNumber) {
      const existing = entries.find((e) => e.refNumber === entry.refNumber);
      if (existing) {
        return existing;
      }
    }

    const targetCustomerId = entry.customerId?.trim() || currentUid || undefined;
    const customerEntries = targetCustomerId
      ? entries.filter((e) => e.customerId === targetCustomerId)
      : normalizedCustomerEmail
      ? entries.filter((e) => e.customerEmail?.trim().toLowerCase() === normalizedCustomerEmail)
      : [];
    const lastBalance = customerEntries.length > 0 ? customerEntries[0].balance : 0;
    const computedBalance = entry.balance ?? (lastBalance + (entry.debit || 0) - (entry.credit || 0));

    const newEntry: LedgerEntry = {
      ...entry,
      customerId: targetCustomerId,
      customerEmail: normalizedCustomerEmail || currentEmail || undefined,
      id: 'led-' + Date.now(),
      balance: computedBalance,
    };

    entries.unshift(newEntry);
    localStorage.setItem(LEDGER_KEY, JSON.stringify(entries));
    return newEntry;
  },

  calculateBalance(filterCustomerId?: string): { totalDebit: number; totalCredit: number; netBalance: number } {
    const entries = ledgerService.getEntries(filterCustomerId);
    return calculateLedgerSummary(entries);
  },

  calculateBalanceFromEntries(
    entries: LedgerEntry[]
  ): { totalDebit: number; totalCredit: number; netBalance: number } {
    return calculateLedgerSummary(entries);
  },
};

