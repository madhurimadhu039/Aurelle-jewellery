// Vercel Serverless Function: /api/schemes/enroll
// Secure server-side customer Scheme enrollment + zero-credit Ledger audit entry using Firebase Admin SDK.
// Verifies Firebase ID token, validates scheme & monthly contribution against server definitions,
// binds customerId/customerEmail strictly to the verified token, prevents duplicates, and
// leaves installmentsPaid at 0 (never crediting unpaid installments without verified payment).

import crypto from 'crypto';
import {
  computeCustomerLedgerBalanceInTx,
  stripUndefinedFields,
  verifyCallerAuth,
} from '../_lib/serverAuth.ts';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface CanonicalScheme {
  id: string;
  name: string;
  durationMonths: number;
  monthlyOptions: number[];
  minAmount: number;
}

const CANONICAL_SCHEMES: Record<string, CanonicalScheme> = {
  'swarna-nidhi-11': {
    id: 'swarna-nidhi-11',
    name: 'Swarna Nidhi Savings Scheme',
    durationMonths: 11,
    monthlyOptions: [5000, 10000, 20000, 50000, 100000],
    minAmount: 5000,
  },
  'ratna-samriddhi-6': {
    id: 'ratna-samriddhi-6',
    name: 'Ratna Samriddhi Diamond Scheme',
    durationMonths: 6,
    monthlyOptions: [10000, 25000, 50000, 100000],
    minAmount: 10000,
  },
};

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use POST to enroll in a savings scheme.',
    });
  }

  try {
    const caller = await verifyCallerAuth(req, res);
    if (!caller) return;

    if (!caller.tokenEmail) {
      return res.status(401).json({
        success: false,
        error: 'Authentication failed. Verified patron token does not contain an email address.',
      });
    }

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { schemeId, monthlyAmount, customerName, customerPhone, clientRequestId } = body || {};

    if (typeof schemeId !== 'string' || !schemeId.trim()) {
      return res.status(400).json({
        success: false,
        error: 'A valid schemeId is required.',
      });
    }

    const cleanedSchemeId = schemeId.trim();
    const cleanedName = typeof customerName === 'string' ? customerName.trim() : '';
    const cleanedPhone = typeof customerPhone === 'string' ? customerPhone.trim() : '';

    if (!cleanedName || !cleanedPhone) {
      return res.status(400).json({
        success: false,
        error: 'Patron name and mobile phone are required for scheme enrollment.',
      });
    }

    const requestedAmount = Number(monthlyAmount);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Monthly deposit amount must be a positive number.',
      });
    }

    const cleanedRequestId =
      typeof clientRequestId === 'string' && clientRequestId.trim()
        ? clientRequestId.trim()
        : '';

    const { db } = caller;

    const result = await db.runTransaction(async (transaction) => {
      // 1. Validate scheme definition from Firestore (fallback to canonical server catalog)
      const schemeDoc = await transaction.get(db.collection('schemes').doc(cleanedSchemeId));
      const schemeData = schemeDoc.exists ? schemeDoc.data() : CANONICAL_SCHEMES[cleanedSchemeId];

      if (!schemeData) {
        throw new HttpError(400, `Scheme "${cleanedSchemeId}" was not found in the Aurelle catalog.`);
      }

      const schemeName =
        typeof schemeData.name === 'string' && schemeData.name.trim()
          ? schemeData.name.trim()
          : cleanedSchemeId;
      const durationMonths =
        typeof schemeData.durationMonths === 'number' && schemeData.durationMonths > 1
          ? schemeData.durationMonths
          : 11;
      const minAmount =
        typeof schemeData.minAmount === 'number' && schemeData.minAmount > 0
          ? schemeData.minAmount
          : 5000;
      const monthlyOptions: number[] = Array.isArray(schemeData.monthlyOptions)
        ? schemeData.monthlyOptions.filter((v: any) => typeof v === 'number' && Number.isFinite(v) && v > 0)
        : [];

      if (monthlyOptions.length > 0) {
        if (!monthlyOptions.includes(requestedAmount)) {
          throw new HttpError(
            400,
            `Invalid monthly contribution ₹${requestedAmount} for "${schemeName}". Allowed options: ${monthlyOptions.join(', ')}.`
          );
        }
      } else if (requestedAmount < minAmount) {
        throw new HttpError(
          400,
          `Monthly contribution must be at least ₹${minAmount} for "${schemeName}".`
        );
      }

      // 2. Check per-user idempotency lock before executing remaining transaction reads
      let dupRef: FirebaseFirestore.DocumentReference | null = null;
      if (cleanedRequestId) {
        const dupLockId = crypto
          .createHash('sha256')
          .update(`${caller.callerUid}|${cleanedRequestId}`)
          .digest('hex')
          .slice(0, 32);
        dupRef = db.collection('scheme_enrollment_locks').doc(dupLockId);
        const dupSnap = await transaction.get(dupRef);
        if (dupSnap.exists) {
          throw new HttpError(409, 'Duplicate scheme enrollment request detected.');
        }
      }

      // 3. Compute authoritative dates and customer running balance strictly from Firestore (last read)
      const nextBalance = await computeCustomerLedgerBalanceInTx(
        transaction,
        db,
        caller.callerUid,
        0,
        0
      );

      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const maturity = new Date(now);
      maturity.setMonth(maturity.getMonth() + durationMonths);

      const enrollmentId = `AUR-SCH-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const nextDueDate = new Date(now.getFullYear(), now.getMonth() + 1, 10)
        .toISOString()
        .split('T')[0];

      // Initial enrollment never marks Installment #1 as paid or SUCCESS without verified payment
      const newEnrollment = stripUndefinedFields({
        id: enrollmentId,
        schemeId: cleanedSchemeId,
        schemeName,
        customerName: cleanedName,
        customerEmail: caller.tokenEmail,
        customerPhone: cleanedPhone,
        customerId: caller.callerUid,
        customerUid: caller.callerUid,
        monthlyAmount: requestedAmount,
        tenureMonths: durationMonths,
        installmentsPaid: 0,
        startDate: todayStr,
        nextDueDate,
        maturityDate: maturity.toISOString().split('T')[0],
        status: 'ACTIVE',
        isSampleData: false,
        paymentsHistory: [],
        clientRequestId: cleanedRequestId || undefined,
        createdAt: now.toISOString(),
      });

      // Zero-credit enrollment audit entry in Ledger (never credits unpaid funds)
      const ledgerId = `led-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const ledgerEntry = stripUndefinedFields({
        id: ledgerId,
        customerId: caller.callerUid,
        customerName: cleanedName,
        customerPhone: cleanedPhone,
        customerEmail: caller.tokenEmail,
        date: todayStr,
        refNumber: enrollmentId,
        type: 'ADJUSTMENT',
        description: `Scheme enrollment opened: ${schemeName} (Folio #${enrollmentId}) — awaiting verified initial remittance`,
        debit: 0,
        credit: 0,
        balance: nextBalance,
        notes: `Monthly plan ₹${requestedAmount}; initial installment awaits verified payment.`,
      });

      // 4. All transaction writes occur strictly after all reads have completed
      if (dupRef) {
        transaction.set(dupRef, {
          customerId: caller.callerUid,
          schemeId: cleanedSchemeId,
          createdAt: now.toISOString(),
        });
      }
      transaction.set(db.collection('scheme_enrollments').doc(enrollmentId), newEnrollment);
      transaction.set(db.collection('ledgers').doc(ledgerId), ledgerEntry);

      return { newEnrollment, ledgerEntry };
    });

    return res.status(200).json({
      success: true,
      message:
        'Scheme folio opened securely. Initial installment requires administrator or payment gateway verification before crediting.',
      enrollment: result.newEnrollment,
      ledgerEntry: result.ledgerEntry,
    });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({
        success: false,
        error: err.message,
      });
    }
    console.error('[SchemesEnroll] Failed to create scheme enrollment:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to create scheme enrollment.',
    });
  }
}
