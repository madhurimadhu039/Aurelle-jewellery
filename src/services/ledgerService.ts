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

const LEDGER_KEY = 'aurelle_customer_ledger';

function getCustomerLedgerKey(uid: string): string {
  return `${LEDGER_KEY}_${uid}`;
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

    const currentUid = auth?.currentUser?.uid;
    const isAdminSession = authService.getCurrentUser()?.role === 'admin';

    // When a customer filter is supplied (or caller is not an admin session), strictly scope to authenticated UID
    if (filterCustomerId !== undefined || !isAdminSession) {
      return currentUid ? readCustomerEntries(currentUid) : [];
    }

    return readCachedEntries(LEDGER_KEY, false);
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
          localStorage.setItem(LEDGER_KEY, JSON.stringify(remote));
          return remote;
        }

        // Customers query Firestore strictly by their authenticated Firebase UID
        if (!currentUid) {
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
        localStorage.setItem(getCustomerLedgerKey(currentUid), JSON.stringify(remote));
        return remote;
      } catch (e) {
        console.warn('Could not read ledgers from Firestore:', e);
      }
    }

    // Offline / error fallback applies the exact same UID restriction for non-admins
    if (isAdminUser) {
      return readCachedEntries(LEDGER_KEY, false);
    }
    return currentUid ? readCustomerEntries(currentUid) : [];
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

      const entries = readCachedEntries(LEDGER_KEY, false);
      if (entry.refNumber) {
        const existing = entries.find((e) => e.refNumber === entry.refNumber);
        if (existing) {
          return existing;
        }
      }

      // Retain the target customer's UID when provided; never stamp the admin's UID onto customer records
      const targetCustomerId = entry.customerId?.trim() || undefined;
      const customerEntries = targetCustomerId
        ? entries.filter((e) => e.customerId === targetCustomerId)
        : normalizedCustomerEmail
        ? entries.filter((e) => e.customerEmail?.trim().toLowerCase() === normalizedCustomerEmail)
        : [];
      const lastBalance = customerEntries.length > 0 ? customerEntries[0].balance : 0;
      const computedBalance = entry.balance ?? (lastBalance + (entry.debit || 0) - (entry.credit || 0));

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
    const totalDebit = entries.reduce((sum, item) => sum + item.debit, 0);
    const totalCredit = entries.reduce((sum, item) => sum + item.credit, 0);
    return {
      totalDebit,
      totalCredit,
      netBalance: totalDebit - totalCredit,
    };
  },
};

