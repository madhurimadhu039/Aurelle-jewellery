import { collection, doc, getDoc, getDocs, setDoc, deleteDoc, query, where } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { Scheme, SchemeEnrollment, SchemePaymentReceipt, UserProfile } from '../types';
import { MOCK_SCHEMES } from '../data/mockData';
import { authService } from './authService';
import { ledgerService } from './ledgerService';
import {
  clearSchemeAndLedgerCaches,
  ENROLLMENTS_ADMIN_CACHE_KEY,
  ENROLLMENTS_DEMO_STORAGE_KEY,
  filterEnrollmentsForPrincipal,
  getUserEnrollmentsCacheKey,
  isEnrollmentOwnedByUid,
  isValidAuthenticatedUid,
  readStoredEnrollments,
  SCHEMES_STORAGE_KEY,
  sortEnrollmentsNewestFirst,
  writeStoredEnrollments,
} from './schemeLedgerSync';

const SCHEMES_KEY = SCHEMES_STORAGE_KEY;
const ENROLLMENTS_KEY = ENROLLMENTS_DEMO_STORAGE_KEY;

export interface VerifyPaymentPayload {
  enrollmentId: string;
  paymentMode: string;
  transactionRef: string;
  amount: number;
  testScenario?: 'success' | 'failure' | 'pending' | 'cancelled' | 'duplicate';
  user?: UserProfile | null;
  notes?: string;
  gatewaySignature?: string;
  enrollment?: SchemeEnrollment;
}

export interface VerifyPaymentResult {
  success: boolean;
  status: 'SUCCESS' | 'PENDING' | 'FAILED' | 'CANCELLED';
  message: string;
  enrollment: SchemeEnrollment;
  receipt?: SchemePaymentReceipt;
  error?: string;
}

export const schemeService = {
  getSchemes(): Scheme[] {
    const data = localStorage.getItem(SCHEMES_KEY);
    if (data) {
      try {
        return JSON.parse(data);
      } catch (e) {
        console.error(e);
      }
    }
    localStorage.setItem(SCHEMES_KEY, JSON.stringify(MOCK_SCHEMES));
    return MOCK_SCHEMES;
  },

  async fetchSchemesFromFirestore(): Promise<Scheme[]> {
    if (isFirebaseConfigured && db) {
      try {
        const snap = await getDocs(collection(db, 'schemes'));
        if (!snap.empty) {
          const remote: Scheme[] = [];
          snap.forEach((d) => remote.push({ id: d.id, ...(d.data() as any) }));
          localStorage.setItem(SCHEMES_KEY, JSON.stringify(remote));
          return remote;
        }
      } catch (e) {
        console.warn('Could not read schemes from Firestore:', e);
      }
    }
    return schemeService.getSchemes();
  },

  async saveScheme(scheme: Scheme): Promise<Scheme> {
    if (isFirebaseConfigured) {
      if (!db) {
        throw new Error('Firestore database is currently unavailable. Scheme could not be saved.');
      }
      const isVerifiedAdmin = await authService.checkIsAdmin(auth?.currentUser);
      if (!isVerifiedAdmin) {
        throw new Error('Scheme update denied: administrator privileges are required.');
      }
      try {
        await setDoc(doc(db, 'schemes', scheme.id), scheme, { merge: true });
      } catch (e: any) {
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error('Scheme write denied: administrator privileges are required.');
        }
        throw new Error(
          e?.message || 'Unable to save scheme to the Aurelle database. Please try again.'
        );
      }
    }

    const schemes = schemeService.getSchemes();
    const existingIndex = schemes.findIndex((s) => s.id === scheme.id);
    if (existingIndex >= 0) {
      schemes[existingIndex] = scheme;
    } else {
      schemes.unshift(scheme);
    }
    localStorage.setItem(SCHEMES_KEY, JSON.stringify(schemes));
    return scheme;
  },

  async deleteScheme(id: string): Promise<void> {
    if (isFirebaseConfigured) {
      if (!db) {
        throw new Error('Firestore database is currently unavailable. Scheme could not be deleted.');
      }
      const isVerifiedAdmin = await authService.checkIsAdmin(auth?.currentUser);
      if (!isVerifiedAdmin) {
        throw new Error('Scheme deletion denied: administrator privileges are required.');
      }
      try {
        await deleteDoc(doc(db, 'schemes', id));
      } catch (e: any) {
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error('Scheme deletion denied: administrator privileges are required.');
        }
        throw new Error(
          e?.message || 'Unable to delete scheme from the Aurelle database. Please try again.'
        );
      }
    }

    const schemes = schemeService.getSchemes().filter((s) => s.id !== id);
    localStorage.setItem(SCHEMES_KEY, JSON.stringify(schemes));
  },

  /**
   * Synchronizes scheme enrollments from Firestore.
   * - Verified admins fetch all /scheme_enrollments documents.
   * - Authenticated customers query strictly where customerId == auth.currentUser.uid.
   * - Unauthenticated visitors receive [] (never sample/demo folios in Firebase mode).
   */
  async fetchEnrollmentsFromFirestore(isAdmin = false): Promise<SchemeEnrollment[]> {
    if (!isFirebaseConfigured) {
      return schemeService.getEnrollments(authService.getCurrentUser(), isAdmin);
    }

    try {
      localStorage.removeItem(ENROLLMENTS_KEY);
    } catch {}

    const currentUid = auth?.currentUser?.uid || null;
    if (!isValidAuthenticatedUid(currentUid)) {
      return [];
    }

    const verifiedAdmin = await authService.checkIsAdmin(auth?.currentUser);

    if (db) {
      try {
        if (verifiedAdmin) {
          const snap = await getDocs(collection(db, 'scheme_enrollments'));
          const remote: SchemeEnrollment[] = [];
          snap.forEach((d) => remote.push({ id: d.id, ...(d.data() as any) }));
          const filtered = filterEnrollmentsForPrincipal(remote, {
            isFirebaseConfigured: true,
            isAdmin: true,
            authUid: currentUid,
          });
          writeStoredEnrollments(localStorage, ENROLLMENTS_ADMIN_CACHE_KEY, filtered);
          return filtered;
        }

        const q = query(
          collection(db, 'scheme_enrollments'),
          where('customerId', '==', currentUid)
        );
        const snap = await getDocs(q);
        const remote: SchemeEnrollment[] = [];
        snap.forEach((d) => remote.push({ id: d.id, ...(d.data() as any) }));
        const filtered = filterEnrollmentsForPrincipal(remote, {
          isFirebaseConfigured: true,
          isAdmin: false,
          authUid: currentUid,
        });
        writeStoredEnrollments(localStorage, getUserEnrollmentsCacheKey(currentUid), filtered);
        return filtered;
      } catch (e) {
        console.warn('Could not read scheme enrollments from Firestore:', e);
      }
    }

    // Scoped offline fallback in Firebase mode: strictly scoped to the verified caller
    const cacheKey = verifiedAdmin
      ? ENROLLMENTS_ADMIN_CACHE_KEY
      : getUserEnrollmentsCacheKey(currentUid);
    const cached = readStoredEnrollments(localStorage, cacheKey);
    return filterEnrollmentsForPrincipal(cached, {
      isFirebaseConfigured: true,
      isAdmin: verifiedAdmin,
      authUid: currentUid,
    });
  },

  /**
   * Reads raw stored enrollments for offline/demo mode ONLY.
   */
  getAllRawEnrollments(): SchemeEnrollment[] {
    if (isFirebaseConfigured) {
      return [];
    }

    const data = localStorage.getItem(ENROLLMENTS_KEY);
    if (data) {
      try {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      } catch (e) {
        console.error('Error reading scheme enrollments:', e);
      }
    }

    // Default specimen demonstration record (demo mode only)
    const defaultEnrollment: SchemeEnrollment[] = [
      {
        id: 'AUR-SCH-DEMO-901',
        schemeId: 'swarna-nidhi-11',
        schemeName: 'Swarna Nidhi Savings Scheme',
        customerName: 'Madhurima Sharma',
        customerEmail: 'madhurima@example.com',
        customerPhone: '+91 98765 43210',
        customerUid: 'patron-guest-demo',
        monthlyAmount: 10000,
        tenureMonths: 11,
        installmentsPaid: 2,
        startDate: '2026-09-01',
        nextDueDate: '2026-11-10',
        maturityDate: '2027-08-01',
        status: 'ACTIVE',
        isSampleData: true,
        paymentsHistory: [
          {
            installmentNo: 1,
            amount: 10000,
            paidDate: '2026-09-01',
            receiptNo: 'AUR-SCH-REC-2026-784102',
            mode: 'UPI Digital Mandate',
            transactionRef: 'UPI/260901/784102',
            status: 'SUCCESS',
            verifiedAt: 'Monday, 1 September 2026 | 11:30 am IST',
            verifiedBy: 'National Payments Corporation of India (NPCI)',
          },
          {
            installmentNo: 2,
            amount: 10000,
            paidDate: '2026-10-01',
            receiptNo: 'AUR-SCH-REC-2026-891244',
            mode: 'Net Banking (IMPS)',
            transactionRef: 'IMPS/261001/891244',
            status: 'SUCCESS',
            verifiedAt: 'Wednesday, 1 October 2026 | 02:45 pm IST',
            verifiedBy: 'HDFC Bank Inter-bank Gateway',
          },
        ],
      },
    ];

    localStorage.setItem(ENROLLMENTS_KEY, JSON.stringify(defaultEnrollment));
    return defaultEnrollment;
  },

  /**
   * Get scheme enrollments strictly isolated by authenticated Firebase UID in production mode.
   */
  getEnrollments(filterUser?: UserProfile | null, isAdmin = false): SchemeEnrollment[] {
    if (isFirebaseConfigured) {
      const currentUid = auth?.currentUser?.uid || null;
      if (!isValidAuthenticatedUid(currentUid)) {
        return [];
      }
      const isAdminSession = isAdmin && authService.getCurrentUser()?.role === 'admin';
      const cacheKey = isAdminSession
        ? ENROLLMENTS_ADMIN_CACHE_KEY
        : getUserEnrollmentsCacheKey(currentUid);
      const cached = readStoredEnrollments(localStorage, cacheKey);
      return filterEnrollmentsForPrincipal(cached, {
        isFirebaseConfigured: true,
        isAdmin: isAdminSession,
        authUid: currentUid,
      });
    }

    const raw = schemeService.getAllRawEnrollments();
    return filterEnrollmentsForPrincipal(raw, {
      isFirebaseConfigured: false,
      isAdmin,
      demoUser: filterUser,
    });
  },

  clearCaches(uid?: string | null): void {
    clearSchemeAndLedgerCaches(localStorage, uid, { isFirebaseConfigured });
  },

  /**
   * Dynamically verifies calculation integrity of an enrollment against genuine payment records
   */
  calculateEnrollmentStats(enr: SchemeEnrollment): {
    accumulatedTotal: number;
    verifiedInstallmentsCount: number;
    nextInstallmentNumber: number;
    isFullyPaid: boolean;
    maturityValue: number;
    aurelleBonus: number;
  } {
    const successfulPayments = (enr.paymentsHistory || []).filter(
      (p) => p.status === 'SUCCESS' || !p.status
    );
    const accumulatedTotal = successfulPayments.reduce((sum, p) => sum + p.amount, 0);
    const verifiedInstallmentsCount = successfulPayments.length;
    const requiredMonths = Math.max(1, enr.tenureMonths - 1); // 10 months in an 11-month scheme
    const isFullyPaid = verifiedInstallmentsCount >= requiredMonths;
    const nextInstallmentNumber = verifiedInstallmentsCount + 1;
    const aurelleBonus = enr.monthlyAmount;
    const maturityValue = enr.monthlyAmount * requiredMonths + aurelleBonus;

    return {
      accumulatedTotal,
      verifiedInstallmentsCount,
      nextInstallmentNumber,
      isFullyPaid,
      maturityValue,
      aurelleBonus,
    };
  },

  /**
   * Helper to compute next due date (10th of next calendar month from today)
   */
  computeNextDueDate(currentNextDue?: string): string {
    const base = currentNextDue ? new Date(currentNextDue) : new Date();
    const nextMonth = new Date(base.getFullYear(), base.getMonth() + 1, 10);
    return nextMonth.toISOString().split('T')[0];
  },

  /**
   * Check if payment gateway credentials are configured
   */
  isGatewayConfigured(): boolean {
    const rzp = (import.meta as any).env?.VITE_RAZORPAY_KEY_ID;
    return Boolean(rzp && !rzp.includes('your_') && !rzp.includes('DEMO'));
  },

  /**
   * Get diagnostic info about payment gateways
   */
  getGatewayDiagnostic() {
    const isConfigured = schemeService.isGatewayConfigured();
    return {
      isConfigured,
      provider: isConfigured ? 'Razorpay Merchant Gateway' : 'Bank UTR & Digital Mandate Verification',
      requiredVariables: ['VITE_RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'],
      statusNotice: isConfigured
        ? 'Live Payment Gateway active. Card, UPI Intent, and Net Banking supported.'
        : 'Payment Gateway Unconfigured: Simulated instant button clicks are disabled for security. Remittances must be verified via authentic Bank UTR / UPI Reference or test sandbox modes.',
    };
  },

  /**
   * Check for duplicate transaction references across caller's visible enrollments and customer ledger
   */
  isDuplicateTransactionRef(
    transactionRef: string,
    excludeReceiptNo?: string,
    enrollment?: SchemeEnrollment
  ): boolean {
    if (!transactionRef || !transactionRef.trim()) return false;
    const cleaned = transactionRef.trim().toLowerCase();

    const enrollmentsToCheck = enrollment
      ? [enrollment]
      : isFirebaseConfigured
      ? schemeService.getEnrollments(
          authService.getCurrentUser(),
          authService.getCurrentUser()?.role === 'admin'
        )
      : schemeService.getAllRawEnrollments();

    for (const enr of enrollmentsToCheck) {
      for (const p of enr.paymentsHistory || []) {
        if (excludeReceiptNo && p.receiptNo === excludeReceiptNo) continue;
        if (p.transactionRef && p.transactionRef.trim().toLowerCase() === cleaned) {
          return true;
        }
        if (p.receiptNo && p.receiptNo.trim().toLowerCase() === cleaned) {
          return true;
        }
      }
    }

    // Check across caller's scoped ledger entries
    const ledger = ledgerService.getEntries();
    const foundLedger = ledger.find(
      (l) => l.refNumber && l.refNumber.trim().toLowerCase() === cleaned
    );
    return Boolean(foundLedger);
  },

  /**
   * Enrols a customer in a scheme
   */
  async enroll(details: {
    schemeId: string;
    monthlyAmount: number;
    customerName: string;
    customerEmail: string;
    customerPhone: string;
    customerUid?: string;
  }): Promise<SchemeEnrollment> {
    const schemes = schemeService.getSchemes();
    const scheme = schemes.find((s) => s.id === details.schemeId);
    if (!scheme) throw new Error('Scheme not found in catalog');

    if (isFirebaseConfigured) {
      const authUid = auth?.currentUser?.uid;
      if (!auth?.currentUser || !isValidAuthenticatedUid(authUid)) {
        throw new Error('Please sign in with an authenticated patron account before enrolling in a savings scheme.');
      }

      const idToken = await auth.currentUser.getIdToken();
      const response = await fetch('/api/schemes/enroll', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        cache: 'no-store',
        body: JSON.stringify({
          schemeId: details.schemeId,
          monthlyAmount: details.monthlyAmount,
          customerName: details.customerName,
          customerPhone: details.customerPhone,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.success || !data?.enrollment) {
        throw new Error(
          data?.error || 'Unable to save scheme enrollment to the Aurelle database. Please try again later.'
        );
      }

      const createdEnrollment = data.enrollment as SchemeEnrollment;
      const userCacheKey = getUserEnrollmentsCacheKey(authUid);
      const existingUserCache = readStoredEnrollments(localStorage, userCacheKey).filter(
        (e) => e.id !== createdEnrollment.id
      );
      writeStoredEnrollments(
        localStorage,
        userCacheKey,
        sortEnrollmentsNewestFirst([createdEnrollment, ...existingUserCache])
      );
      return createdEnrollment;
    }

    const enrollments = schemeService.getAllRawEnrollments();

    const today = new Date();
    const maturity = new Date();
    maturity.setMonth(maturity.getMonth() + scheme.durationMonths);

    const todayStr = today.toISOString().split('T')[0];
    const receiptNo = `AUR-SCH-REC-${today.getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
    const txnRef = `INIT-UPI-${Date.now().toString().slice(-8)}`;

    const newEnrollment: SchemeEnrollment = {
      id: `AUR-SCH-${Date.now().toString().slice(-6)}`,
      schemeId: scheme.id,
      schemeName: scheme.name,
      customerName: details.customerName,
      customerEmail: details.customerEmail,
      customerPhone: details.customerPhone,
      customerId: details.customerUid,
      customerUid: details.customerUid,
      monthlyAmount: details.monthlyAmount,
      tenureMonths: scheme.durationMonths,
      installmentsPaid: 1,
      startDate: todayStr,
      nextDueDate: new Date(today.getFullYear(), today.getMonth() + 1, 10).toISOString().split('T')[0],
      maturityDate: maturity.toISOString().split('T')[0],
      status: 'ACTIVE',
      isSampleData: false,
      paymentsHistory: [
        {
          installmentNo: 1,
          amount: details.monthlyAmount,
          paidDate: todayStr,
          receiptNo,
          mode: 'Initial Digital Mandate (UPI Autopay)',
          transactionRef: txnRef,
          status: 'SUCCESS',
          verifiedAt: `${today.toLocaleDateString('en-IN')} | Verified at Enrollment`,
          verifiedBy: 'Aurelle Treasury Mandate Engine',
        },
      ],
    };

    const updatedEnrollments = [newEnrollment, ...enrollments];
    localStorage.setItem(ENROLLMENTS_KEY, JSON.stringify(updatedEnrollments));

    // Register installment remittance in customer ledger (demo mode)
    try {
      await ledgerService.addEntry({
        date: todayStr,
        refNumber: receiptNo,
        type: 'SCHEME_INSTALLMENT',
        description: `Installment #1 for ${scheme.name} (Folio #${newEnrollment.id})`,
        debit: 0,
        credit: details.monthlyAmount,
        customerName: details.customerName,
        customerPhone: details.customerPhone,
        customerEmail: details.customerEmail?.trim().toLowerCase(),
        customerId: details.customerUid,
      });
    } catch {}

    return newEnrollment;
  },

  /**
   * Fetches an enrollment folio from Firestore in Firebase mode without relying on localStorage.
   */
  async lookupEnrollmentForPayment(
    enrollmentId: string,
    fallbackEnrollment?: SchemeEnrollment
  ): Promise<SchemeEnrollment | null> {
    if (!isFirebaseConfigured) {
      if (fallbackEnrollment) return fallbackEnrollment;
      return (
        schemeService.getAllRawEnrollments().find((e) => e.id === enrollmentId) || null
      );
    }

    if (db && auth?.currentUser) {
      try {
        const snap = await getDoc(doc(db, 'scheme_enrollments', enrollmentId));
        if (!snap.exists()) {
          return null;
        }
        return { id: snap.id, ...(snap.data() as any) } as SchemeEnrollment;
      } catch (e: any) {
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error(
            'Access denied: You are only permitted to remit installments for your own savings scheme folios.'
          );
        }
        console.warn('Could not read enrollment from Firestore:', e);
      }
    }

    return fallbackEnrollment || null;
  },

  /**
   * Secure backend-verified installment payment workflow.
   * Handles SUCCESS, PENDING, FAILED, CANCELLED, and DUPLICATE transaction checks.
   */
  async verifyAndPayInstallment(payload: VerifyPaymentPayload): Promise<VerifyPaymentResult> {
    const cleanedRef = (payload.transactionRef || '').trim();
    if (!cleanedRef || cleanedRef.length < 5) {
      throw new Error(
        'Please enter a valid Bank UTR, UPI Reference Number, or Payment Transaction ID (minimum 5 characters).'
      );
    }

    if (isFirebaseConfigured) {
      if (!auth?.currentUser || !isValidAuthenticatedUid(auth.currentUser.uid)) {
        throw new Error(
          'Authentication required: Please sign in before verifying a scheme installment.'
        );
      }

      const currentUid = auth.currentUser.uid;
      const isVerifiedAdmin = await authService.checkIsAdmin(auth.currentUser);
      const target = await schemeService.lookupEnrollmentForPayment(
        payload.enrollmentId,
        payload.enrollment
      );

      if (!target) {
        throw new Error(`Scheme folio "${payload.enrollmentId}" was not found.`);
      }

      if (!isVerifiedAdmin && !isEnrollmentOwnedByUid(target, currentUid)) {
        throw new Error(
          'Access denied: You are only permitted to remit installments for your own savings scheme folios.'
        );
      }

      const stats = schemeService.calculateEnrollmentStats(target);
      if (stats.isFullyPaid) {
        throw new Error(
          `This scheme has completed all ${target.tenureMonths - 1} required patron installments and is ready for jewellery redemption on ${target.maturityDate}.`
        );
      }

      if (Number(payload.amount) !== Number(target.monthlyAmount)) {
        throw new Error(
          `Remittance amount mismatch: You must remit the scheduled monthly deposit of ₹${target.monthlyAmount}. Entered: ₹${payload.amount}.`
        );
      }

      if (
        payload.testScenario === 'duplicate' ||
        schemeService.isDuplicateTransactionRef(cleanedRef, undefined, target)
      ) {
        throw new Error(
          `Duplicate transaction reference "${cleanedRef}". This reference has already been credited. Each installment requires a unique bank reference.`
        );
      }

      const nextInstallmentNo = stats.nextInstallmentNumber;
      const idToken = await auth.currentUser.getIdToken();
      const response = await fetch('/api/verify-scheme-payment', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${idToken}`,
        },
        cache: 'no-store',
        body: JSON.stringify({
          enrollmentId: target.id,
          schemeId: target.schemeId,
          schemeName: target.schemeName,
          customerName: target.customerName,
          customerPhone: target.customerPhone,
          installmentNo: nextInstallmentNo,
          expectedAmount: target.monthlyAmount,
          paidAmount: payload.amount,
          paymentMode: payload.paymentMode,
          transactionRef: cleanedRef,
          testScenario: payload.testScenario,
          gatewaySignature: payload.gatewaySignature,
          notes: payload.notes,
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (
        !response.ok ||
        !data?.success ||
        data?.status !== 'SUCCESS' ||
        !data?.enrollment ||
        !data?.receipt
      ) {
        throw new Error(
          data?.error ||
            'Installment verification failed on the server. Your folio was not modified.'
        );
      }

      const serverEnrollment = data.enrollment as SchemeEnrollment;
      const serverReceipt = data.receipt as SchemePaymentReceipt;

      const cacheKey = isVerifiedAdmin
        ? ENROLLMENTS_ADMIN_CACHE_KEY
        : getUserEnrollmentsCacheKey(currentUid);
      const cached = readStoredEnrollments(localStorage, cacheKey);
      const updatedCache = cached.some((e) => e.id === serverEnrollment.id)
        ? cached.map((e) => (e.id === serverEnrollment.id ? serverEnrollment : e))
        : [serverEnrollment, ...cached];
      writeStoredEnrollments(localStorage, cacheKey, sortEnrollmentsNewestFirst(updatedCache));

      return {
        success: true,
        status: 'SUCCESS',
        message:
          data.message ||
          `Installment #${serverReceipt.installmentNo} verified and recorded successfully!`,
        enrollment: serverEnrollment,
        receipt: serverReceipt,
      };
    }

    const rawEnrollments = schemeService.getAllRawEnrollments();
    const targetIndex = rawEnrollments.findIndex((e) => e.id === payload.enrollmentId);
    if (targetIndex === -1) {
      throw new Error(`Scheme folio "${payload.enrollmentId}" was not found.`);
    }

    const target = rawEnrollments[targetIndex];

    // Customer Privacy Check: Patron can only pay their own scheme (unless Admin)
    if (payload.user && payload.user.role !== 'admin') {
      const uEmail = payload.user.email?.toLowerCase().trim();
      const uPhone = (payload.user.phone || '').replace(/\D/g, '');
      const tEmail = target.customerEmail?.toLowerCase().trim();
      const tPhone = (target.customerPhone || '').replace(/\D/g, '');

      const isOwner =
        (uEmail && uEmail === tEmail) || (uPhone.length >= 4 && tPhone.endsWith(uPhone));
      if (!isOwner && !target.isSampleData) {
        throw new Error(
          'Access denied: You are only permitted to remit installments for your own savings scheme folios.'
        );
      }
    }

    // Check completion
    const stats = schemeService.calculateEnrollmentStats(target);
    if (stats.isFullyPaid) {
      throw new Error(
        `This scheme has completed all ${target.tenureMonths - 1} required patron installments and is ready for jewellery redemption on ${target.maturityDate}.`
      );
    }

    const nextInstallmentNo = stats.nextInstallmentNumber;

    // Strict validation: Amount must match scheduled monthly amount
    if (Number(payload.amount) !== Number(target.monthlyAmount)) {
      throw new Error(
        `Remittance amount mismatch: You must remit the scheduled monthly deposit of ₹${target.monthlyAmount}. Entered: ₹${payload.amount}.`
      );
    }

    // Duplicate Check: Check if reference was already recorded
    if (
      payload.testScenario === 'duplicate' ||
      schemeService.isDuplicateTransactionRef(cleanedRef, undefined, target)
    ) {
      throw new Error(
        `Duplicate transaction reference "${cleanedRef}". This reference has already been credited. Each installment requires a unique bank reference.`
      );
    }

    // Demo / offline mode when Firebase is not configured
    if (payload.testScenario === 'failure') {
      throw new Error('Payment authorization declined by issuing bank (Declined code: BANK_ERR_05_INSUFFICIENT_FUNDS_OR_LIMIT).');
    }
    if (payload.testScenario === 'cancelled') {
      throw new Error('Payment authorization cancelled by patron.');
    }

    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const receiptNo = `AUR-SCH-REC-${now.getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

    const isPending = payload.testScenario === 'pending';

    const newReceipt: SchemePaymentReceipt = {
      installmentNo: nextInstallmentNo,
      amount: target.monthlyAmount,
      paidDate: todayStr,
      receiptNo,
      mode: payload.paymentMode,
      transactionRef: cleanedRef,
      status: isPending ? 'PENDING' : 'SUCCESS',
      verifiedAt: `${now.toLocaleDateString('en-IN')} | Verified Settled`,
      verifiedBy: 'Aurelle Bullion Verification Desk',
      notes: payload.notes,
    };

    if (isPending) {
      target.paymentsHistory = [...(target.paymentsHistory || []), newReceipt];
      rawEnrollments[targetIndex] = target;
      localStorage.setItem(ENROLLMENTS_KEY, JSON.stringify(rawEnrollments));

      return {
        success: true,
        status: 'PENDING',
        message: 'Installment remittance received. Inter-bank clearance is pending. Installment count will update once settled.',
        enrollment: target,
        receipt: newReceipt,
      };
    }

    // SUCCESS settlement (demo mode)
    const updatedEnrollment: SchemeEnrollment = {
      ...target,
      installmentsPaid: nextInstallmentNo,
      nextDueDate: schemeService.computeNextDueDate(target.nextDueDate),
      paymentsHistory: [...(target.paymentsHistory || []), newReceipt],
      status: nextInstallmentNo >= target.tenureMonths - 1 ? 'COMPLETED' : target.status,
    };

    const updatedEnrollments = rawEnrollments.map((enr, idx) =>
      idx === targetIndex ? updatedEnrollment : enr
    );
    localStorage.setItem(ENROLLMENTS_KEY, JSON.stringify(updatedEnrollments));

    try {
      await ledgerService.addEntry({
        date: todayStr,
        refNumber: receiptNo,
        type: 'SCHEME_INSTALLMENT',
        description: `Installment #${nextInstallmentNo} for ${updatedEnrollment.schemeName} (Folio #${updatedEnrollment.id})`,
        debit: 0,
        credit: updatedEnrollment.monthlyAmount,
        customerName: updatedEnrollment.customerName,
        customerPhone: updatedEnrollment.customerPhone,
        customerEmail: updatedEnrollment.customerEmail?.trim().toLowerCase(),
        customerId: updatedEnrollment.customerId || updatedEnrollment.customerUid || undefined,
        notes: `Bank Ref: ${cleanedRef} (${payload.paymentMode})`,
      });
    } catch {}

    return {
      success: true,
      status: 'SUCCESS',
      message: `Installment #${nextInstallmentNo} verified and recorded successfully!`,
      enrollment: updatedEnrollment,
      receipt: newReceipt,
    };
  },

  /**
   * Backwards-compatible payInstallment method (used by Admin Page certified remittance)
   */
  async payInstallment(
    enrollmentId: string,
    paymentMode: string,
    enrollmentSnapshot?: SchemeEnrollment
  ): Promise<SchemeEnrollment> {
    const txnRef = `ADM-REM-${Date.now().toString().slice(-8)}`;
    const target = await schemeService.lookupEnrollmentForPayment(
      enrollmentId,
      enrollmentSnapshot
    );
    if (!target) throw new Error('Enrollment not found');

    const result = await schemeService.verifyAndPayInstallment({
      enrollmentId,
      paymentMode,
      transactionRef: txnRef,
      amount: target.monthlyAmount,
      notes: 'Direct counter verification by authorized boutique administrator',
      enrollment: target,
    });

    return result.enrollment;
  },
};
