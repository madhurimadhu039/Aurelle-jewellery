import { 
  collection, 
  doc, 
  getDocs, 
  getDoc, 
  setDoc,
  query,
  where,
} from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { authService } from './authService';
import { PayDueRecord, UserProfile } from '../types';
import { MOCK_PAY_DUES } from '../data/mockData';
import { ledgerService } from './ledgerService';

const PAY_DUES_KEY = 'aurelle_pay_dues';

function maskName(name: string): string {
  if (!name) return 'Valued Patron';
  const parts = name.split(' ');
  return parts.map((p) => (p.length > 2 ? `${p[0]}${'*'.repeat(p.length - 2)}${p[p.length - 1]}` : p)).join(' ');
}

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return phone;
  return `******${digits.slice(-4)}`;
}

export function maskPayDueRecord(record: PayDueRecord): Partial<PayDueRecord> {
  return {
    id: record.id,
    billNumber: record.billNumber,
    status: record.status,
    customerName: maskName(record.customerName),
    customerPhone: maskPhone(record.customerPhone),
    customerEmail: record.customerEmail
      ? record.customerEmail.replace(/(.{1,2})(.*)(@.*)/, '$1***$3')
      : '',
  };
}

export interface VerificationResult {
  success: boolean;
  verified: boolean;
  requiresContact?: boolean;
  record?: PayDueRecord;
  maskedRecord?: Partial<PayDueRecord>;
  error?: string;
  message?: string;
}

export const payDueService = {
  getAll(filterCustomerEmail?: string): PayDueRecord[] {
    const data = localStorage.getItem(PAY_DUES_KEY);
    let records: PayDueRecord[] = [];
    if (data) {
      try {
        records = JSON.parse(data);
      } catch (e) {
        console.error('Error reading pay dues', e);
        records = MOCK_PAY_DUES;
      }
    } else {
      records = MOCK_PAY_DUES;
      localStorage.setItem(PAY_DUES_KEY, JSON.stringify(MOCK_PAY_DUES));
    }

    if (filterCustomerEmail) {
      const emailLower = filterCustomerEmail.trim().toLowerCase();
      return records.filter((r) => r.customerEmail?.trim().toLowerCase() === emailLower);
    }

    return records;
  },

  findByQuery(query: string): PayDueRecord | undefined {
    if (!query || typeof query !== 'string') return undefined;
    const cleaned = query.trim().toLowerCase();
    if (!cleaned) return undefined;

    const queryDigits = cleaned.replace(/\D/g, '');
    const records = payDueService.getAll();

    return records.find((r) => {
      const bill = r.billNumber.toLowerCase();
      if (bill === cleaned || bill.includes(cleaned)) return true;
      if (r.id.toLowerCase() === cleaned) return true;
      if (r.orderSummary && r.orderSummary.toLowerCase().includes(cleaned)) return true;
      const recordDigits = r.customerPhone.replace(/\D/g, '');
      if (queryDigits.length >= 4 && (recordDigits.endsWith(queryDigits) || queryDigits.endsWith(recordDigits))) {
        return true;
      }
      if (r.customerEmail && r.customerEmail.toLowerCase() === cleaned) return true;
      return false;
    });
  },

  findMaskedByQuery(query: string): Partial<PayDueRecord> | undefined {
    const found = payDueService.findByQuery(query);
    return found ? maskPayDueRecord(found) : undefined;
  },

  /**
   * Sync from Firestore.
   * Administrators fetch all pay due records.
   * Customers only fetch their own records matching their verified email address.
   */
  async fetchFromFirestore(filterCustomerEmail?: string, isAdmin = false): Promise<PayDueRecord[]> {
    if (isFirebaseConfigured && db) {
      try {
        const isAdminUser = isAdmin || (await authService.checkIsAdmin(auth?.currentUser));

        let snap;
        if (isAdminUser) {
          // Administrators retain full access to all pay dues records
          snap = await getDocs(collection(db, 'pay_dues'));
        } else {
          // Customers only retrieve their own outstanding dues matching their email
          const targetEmail = (filterCustomerEmail || auth?.currentUser?.email)?.trim().toLowerCase();
          if (!targetEmail) {
            return [];
          }
          const q = query(
            collection(db, 'pay_dues'),
            where('customerEmail', '==', targetEmail)
          );
          snap = await getDocs(q);
        }

        if (snap) {
          const remoteDues: PayDueRecord[] = [];
          snap.forEach((d) => remoteDues.push({ id: d.id, ...(d.data() as any) }));

          if (isAdminUser) {
            localStorage.setItem(PAY_DUES_KEY, JSON.stringify(remoteDues));
          } else {
            const localDues = payDueService.getAll();
            const emailLower = (filterCustomerEmail || auth?.currentUser?.email)?.trim().toLowerCase();
            const otherDues = localDues.filter(
              (r) => r.customerEmail?.trim().toLowerCase() !== emailLower
            );
            localStorage.setItem(PAY_DUES_KEY, JSON.stringify([...remoteDues, ...otherDues]));
          }
          return remoteDues;
        }
      } catch (e) {
        console.warn('Could not read pay_dues from Firestore:', e);
      }
    }
    return payDueService.getAll(isAdmin ? undefined : filterCustomerEmail);
  },

  /**
   * Securely verify and fetch a single record.
   * Matches by invoice number, order id, or registered phone number.
   * If customer is logged-in owner or admin, grants instant verified access.
   * If unauthenticated, validates contact credentials (phone last 4 digits or email)
   * to protect sensitive financial records.
   */
  async verifyRecord(
    searchRef: string, 
    contactVerification?: string, 
    currentUser?: UserProfile | null, 
    isAdmin = false
  ): Promise<VerificationResult> {
    if (!searchRef || !searchRef.trim()) {
      return { 
        success: false, 
        verified: false, 
        error: 'Please enter a valid Invoice ID (e.g. AUR-INV-2026-8941) or registered mobile number.' 
      };
    }

    let found = payDueService.findByQuery(searchRef);

    // If not found locally, attempt secure targeted lookup in Firestore
    if (!found && isFirebaseConfigured && db) {
      try {
        const isAdminUser = isAdmin || (await authService.checkIsAdmin(auth?.currentUser));
        const cleaned = searchRef.trim();

        if (isAdminUser) {
          const qBill = query(collection(db, 'pay_dues'), where('billNumber', '==', cleaned));
          const snapBill = await getDocs(qBill);
          if (!snapBill.empty) {
            found = { id: snapBill.docs[0].id, ...(snapBill.docs[0].data() as any) };
          }
        } else if (currentUser?.email || auth?.currentUser?.email) {
          const targetEmail = (currentUser?.email || auth?.currentUser?.email)?.trim().toLowerCase();
          const qCust = query(collection(db, 'pay_dues'), where('customerEmail', '==', targetEmail));
          const snapCust = await getDocs(qCust);
          if (!snapCust.empty) {
            const list: PayDueRecord[] = [];
            snapCust.forEach((d) => list.push({ id: d.id, ...(d.data() as any) }));
            found = list.find((r) => {
              const bill = r.billNumber.toLowerCase();
              return bill === cleaned.toLowerCase() || bill.includes(cleaned.toLowerCase()) || r.id === cleaned;
            });
          }
        }
      } catch (e) {
        console.warn('Firestore targeted pay_due query note:', e);
      }
    }

    if (!found) {
      return {
        success: false,
        verified: false,
        error: `No purchase record found for reference "${searchRef}". Please verify the invoice number on your bill or physical patron card.`,
      };
    }

    // Admins have instant verified permission
    if (isAdmin) {
      return { 
        success: true, 
        verified: true, 
        record: found,
        message: 'Aurelle Guild Admin Access: Record verified directly against registry.'
      };
    }

    // Check logged-in user credentials
    const userPhoneDigits = currentUser?.phone?.replace(/\D/g, '') || '';
    const userEmail = currentUser?.email?.toLowerCase().trim() || '';
    const recordPhoneDigits = found.customerPhone.replace(/\D/g, '');
    const recordEmail = found.customerEmail.toLowerCase().trim();

    const isOwner = (userPhoneDigits.length >= 4 && recordPhoneDigits.endsWith(userPhoneDigits)) ||
                    (userEmail && userEmail === recordEmail);

    if (isOwner) {
      return {
        success: true,
        verified: true,
        record: found,
        message: `Verified patron session for ${currentUser?.name || found.customerName}.`,
      };
    }

    // If contact verification input was supplied
    if (contactVerification && contactVerification.trim()) {
      const contactInput = contactVerification.trim();
      const contactInputDigits = contactInput.replace(/\D/g, '');
      const contactInputEmail = contactInput.toLowerCase();

      const matchesPhone = contactInputDigits.length >= 4 && (
        recordPhoneDigits.endsWith(contactInputDigits) || 
        contactInputDigits.endsWith(recordPhoneDigits)
      );
      const matchesEmail = contactInputEmail === recordEmail;

      if (matchesPhone || matchesEmail) {
        return {
          success: true,
          verified: true,
          record: found,
          message: 'Security challenge passed. Invoice verified successfully.',
        };
      } else {
        return {
          success: false,
          verified: false,
          requiresContact: true,
          maskedRecord: maskPayDueRecord(found),
          error: 'The mobile number or email entered does not match our records for this invoice. Please re-enter the registered contact details.',
        };
      }
    }

    // If searchRef itself was a matching 10-digit phone number, allow verification
    const searchDigits = searchRef.replace(/\D/g, '');
    if (searchDigits.length >= 10 && recordPhoneDigits.endsWith(searchDigits)) {
      return {
        success: true,
        verified: true,
        record: found,
        message: `Invoice verified for registered mobile ${found.customerPhone}.`,
      };
    }

    // Otherwise, invoice was found by bill number but needs contact verification to reveal full private data
    return {
      success: true,
      verified: false,
      requiresContact: true,
      maskedRecord: maskPayDueRecord(found),
      message: 'Invoice identified. Please confirm registered mobile or email to unlock full payment details.',
    };
  },

  /**
   * Record a payment against an invoice
   */
  async recordPayment(
    recordId: string, 
    amount: number, 
    paymentMode: string, 
    isGatewayConfigured = false,
    notes?: string
  ): Promise<PayDueRecord> {
    const records = payDueService.getAll();
    const target = records.find((r) => r.id === recordId);

    if (isFirebaseConfigured) {
      if (!auth?.currentUser) {
        throw new Error(
          'Authentication required: Please sign in before submitting a Pay Due settlement.'
        );
      }
      if (target && (amount <= 0 || amount > target.balanceDue)) {
        throw new Error(`Invalid amount. Amount must be between ₹1 and ₹${target.balanceDue}`);
      }

      const idToken = await auth.currentUser.getIdToken();
      const response = await fetch('/api/pay-dues/record-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        cache: 'no-store',
        body: JSON.stringify({
          recordId,
          amount,
          paymentMode,
          notes,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.success || !data?.record) {
        throw new Error(
          data?.error || 'Payment could not be recorded on the server. Please try again later.'
        );
      }

      const serverRecord: PayDueRecord = data.record as PayDueRecord;
      const updatedRecords = target
        ? records.map((r) => (r.id === serverRecord.id ? serverRecord : r))
        : [serverRecord, ...records];
      localStorage.setItem(PAY_DUES_KEY, JSON.stringify(updatedRecords));
      return serverRecord;
    }

    if (!target) throw new Error('Invoice record not found');

    if (amount <= 0 || amount > target.balanceDue) {
      throw new Error(`Invalid amount. Amount must be between ₹1 and ₹${target.balanceDue}`);
    }

    const newAmountPaid = target.amountPaid + amount;
    const newBalance = Math.max(0, target.totalAmount - newAmountPaid);
    const newStatus = newBalance === 0 ? 'PAID' : 'PARTIALLY_PAID';

    const receiptNum = `AUR-RCP-${Math.floor(100000 + Math.random() * 900000)}`;
    const todayStr = new Date().toISOString().split('T')[0];

    const newPaymentReceipt = {
      id: 'pay-' + Date.now(),
      amount,
      date: todayStr,
      paymentMode: isGatewayConfigured 
        ? `${paymentMode} (Gateway Verified)` 
        : `${paymentMode} (Verified Digital Remittance)`,
      receiptNumber: receiptNum,
    };

    const updatedRecord: PayDueRecord = {
      ...target,
      amountPaid: newAmountPaid,
      balanceDue: newBalance,
      status: newStatus,
      paymentsHistory: [newPaymentReceipt, ...(target.paymentsHistory || [])],
    };

    const updatedRecords = records.map((r) => (r.id === target.id ? updatedRecord : r));
    localStorage.setItem(PAY_DUES_KEY, JSON.stringify(updatedRecords));

    // Reconcile into Customer Ledger automatically (demo mode)
    try {
      await ledgerService.addEntry({
        date: todayStr,
        refNumber: receiptNum,
        type: 'PAYMENT',
        description: `Payment against Invoice ${updatedRecord.billNumber} (${paymentMode})`,
        debit: 0,
        credit: amount,
        customerName: updatedRecord.customerName,
        customerPhone: updatedRecord.customerPhone,
        customerEmail: updatedRecord.customerEmail?.trim().toLowerCase(),
        customerId: undefined,
        notes: notes || `Settled via ${paymentMode}`,
      });
    } catch (ledgerErr) {
      console.warn('Auto-ledger reconciliation note:', ledgerErr);
    }

    return updatedRecord;
  },

  /**
   * Admin creates a new Pay Due record
   */
  async createRecord(newRecord: Omit<PayDueRecord, 'id' | 'paymentsHistory'>): Promise<PayDueRecord> {
    const records = payDueService.getAll();
    const created: PayDueRecord = {
      ...newRecord,
      customerEmail: newRecord.customerEmail?.trim().toLowerCase(),
      id: 'pd-' + Date.now(),
      paymentsHistory: [],
    };

    if (isFirebaseConfigured && db) {
      try {
        await setDoc(doc(db, 'pay_dues', created.id), created);
      } catch (e) {
        console.warn('Could not save new pay_due to Firestore:', e);
      }
    }

    records.unshift(created);
    localStorage.setItem(PAY_DUES_KEY, JSON.stringify(records));

    // Also register invoice debit in Ledger
    try {
      await ledgerService.addEntry({
        date: new Date().toISOString().split('T')[0],
        refNumber: created.billNumber,
        type: 'PURCHASE',
        description: `Bespoke jewellery purchase invoice: ${created.orderSummary}`,
        debit: created.totalAmount,
        credit: 0,
        customerName: created.customerName,
        customerPhone: created.customerPhone,
        customerEmail: created.customerEmail?.trim().toLowerCase(),
        customerId: undefined,
        notes: `Due Date: ${created.dueDate}`,
      });
    } catch {}

    return created;
  },
};
