// Vercel Serverless Function: /api/verify-scheme-payment
// Securely verifies scheme installment payments, validates amounts & references against Firestore,
// enforces Firebase ID token authentication + ownership/admin checks, prevents duplicates,
// and atomically persists verified scheme_enrollments + ledgers records via Firebase Admin SDK.

import crypto from 'crypto';
import {
  computeCustomerLedgerBalanceInTx,
  isCustomerRecordOwner,
  isRazorpayGatewayConfigured,
  stripUndefinedFields,
  verifyCallerAuth,
} from './_lib/serverAuth.ts';

class HttpError extends Error {
  status: number;
  statusTag?: string;
  constructor(status: number, message: string, statusTag?: string) {
    super(message);
    this.status = status;
    this.statusTag = statusTag;
  }
}

function computeNextDueDate(currentNextDue?: string): string {
  const base = currentNextDue ? new Date(currentNextDue) : new Date();
  const nextMonth = new Date(base.getFullYear(), base.getMonth() + 1, 10);
  return nextMonth.toISOString().split('T')[0];
}

export default async function handler(req: any, res: any) {
  // CORS & Methods
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Diagnostic GET to check gateway readiness
  if (req.method === 'GET') {
    const razorpayKeyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID;
    const isGatewayConfigured = isRazorpayGatewayConfigured() || Boolean(process.env.CASHFREE_APP_ID);

    return res.status(200).json({
      service: 'Aurelle Jewellery Scheme Payment Verification Service',
      version: '2.1.0',
      timestamp: new Date().toISOString(),
      gateway: {
        configured: isGatewayConfigured,
        provider: isGatewayConfigured ? (razorpayKeyId ? 'Razorpay' : 'Cashfree') : 'None (Unconfigured)',
        requiredConfig: [
          'RAZORPAY_KEY_ID (or VITE_RAZORPAY_KEY_ID)',
          'RAZORPAY_KEY_SECRET',
        ],
        message: isGatewayConfigured
          ? 'Payment gateway credentials active. Webhook and signature verification enabled.'
          : 'Payment gateway unconfigured. Online self-service installment settlement is safely blocked; verified administrators can record confirmed counter/bank remittances.',
      },
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use POST to verify an installment payment.',
    });
  }

  try {
    // 1. Authenticate caller strictly via Firebase ID token
    const caller = await verifyCallerAuth(req, res);
    if (!caller) return;

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const {
      enrollmentId,
      paidAmount,
      paymentMode,
      transactionRef,
      testScenario,
      gatewaySignature,
      notes,
    } = body || {};

    // 2. Mandatory Parameter Validation
    if (typeof enrollmentId !== 'string' || !enrollmentId.trim()) {
      return res.status(400).json({ success: false, error: 'Scheme enrollment folio ID is required.' });
    }
    const cleanedEnrollmentId = enrollmentId.trim();

    if (!transactionRef || typeof transactionRef !== 'string' || transactionRef.trim().length < 5) {
      return res.status(400).json({
        success: false,
        error: 'A valid Bank UTR, UPI Reference Number, or Payment Gateway ID is required (minimum 5 characters).',
      });
    }
    const cleanedRef = transactionRef.trim();

    // 3. Explicit negative test scenarios (never persist)
    if (testScenario === 'failure') {
      return res.status(422).json({
        success: false,
        status: 'FAILED',
        error: 'Payment authorization declined by issuing bank (Bank error code: 05_DO_NOT_HONOR / Insufficient funds).',
        transactionRef: cleanedRef,
        verifiedAt: new Date().toISOString(),
      });
    }

    if (testScenario === 'cancelled') {
      return res.status(400).json({
        success: false,
        status: 'CANCELLED',
        error: 'Payment window dismissed by patron before authentication was completed.',
        transactionRef: cleanedRef,
        verifiedAt: new Date().toISOString(),
      });
    }

    if (testScenario === 'duplicate') {
      return res.status(409).json({
        success: false,
        status: 'FAILED',
        error: `Duplicate transaction reference "${cleanedRef}". This reference has already been credited to an active folio.`,
        transactionRef: cleanedRef,
      });
    }

    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;
    const hasGateway = isRazorpayGatewayConfigured();

    // 4. Verify gateway HMAC signature if provided and configured
    let gatewayVerified = false;
    if (hasGateway && typeof gatewaySignature === 'string' && gatewaySignature.trim()) {
      const expectedSignature = crypto
        .createHmac('sha256', razorpaySecret!)
        .update(`${cleanedEnrollmentId}|${cleanedRef}`)
        .digest('hex');

      const providedBuf = Buffer.from(gatewaySignature.trim(), 'utf8');
      const expectedBuf = Buffer.from(expectedSignature, 'utf8');
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return res.status(401).json({
          success: false,
          status: 'FAILED',
          error: 'Gateway payment signature mismatch. Potential tampering detected.',
        });
      }
      gatewayVerified = true;
    }

    const { db } = caller;
    const enrollmentRef = db.collection('scheme_enrollments').doc(cleanedEnrollmentId);
    const refLockId = crypto.createHash('sha256').update(cleanedRef.toLowerCase()).digest('hex').slice(0, 40);
    const refLockDoc = db.collection('scheme_payment_refs').doc(refLockId);

    // 5. Atomic Firestore Transaction: verify ownership, validate amount/duplicates, check trust, persist
    const txResult = await db.runTransaction(async (transaction) => {
      const enrSnap = await transaction.get(enrollmentRef);
      if (!enrSnap.exists) {
        throw new HttpError(404, `Scheme folio "${cleanedEnrollmentId}" was not found.`);
      }

      const enrData = enrSnap.data() || {};

      // Enforce ownership or verified administrator role
      if (!caller.isAdmin && !isCustomerRecordOwner(enrData, caller)) {
        throw new HttpError(
          403,
          'Forbidden: You are only permitted to access or verify installments on your own scheme folio.'
        );
      }

      // Never trust client-submitted payment success from non-admin browsers without verified gateway proof
      if (!caller.isAdmin && !gatewayVerified) {
        throw new HttpError(
          403,
          hasGateway
            ? 'Payment verification signature is required for self-service installment clearing.'
            : 'Online scheme installment settlement cannot be verified automatically because no payment gateway is configured. Your folio was not credited; please contact Aurelle Guild Concierge or have an administrator verify your remittance.'
        );
      }

      if (testScenario === 'pending') {
        throw new HttpError(
          400,
          'Pending bank clearances cannot be credited to Firestore until settlement confirmation is received.',
          'PENDING'
        );
      }

      const tenureMonths = typeof enrData.tenureMonths === 'number' && enrData.tenureMonths > 1 ? enrData.tenureMonths : 11;
      const requiredMonths = Math.max(1, tenureMonths - 1);
      const existingHistory = Array.isArray(enrData.paymentsHistory) ? enrData.paymentsHistory : [];
      const successfulCount = existingHistory.filter((p: any) => !p?.status || p.status === 'SUCCESS').length;

      if (successfulCount >= requiredMonths || enrData.status === 'COMPLETED') {
        throw new HttpError(
          400,
          `This scheme has already completed all ${requiredMonths} required installments.`
        );
      }

      // Authoritative monthly deposit amount from Firestore enrollment
      const serverMonthlyAmount = typeof enrData.monthlyAmount === 'number' ? enrData.monthlyAmount : 0;
      if (serverMonthlyAmount <= 0) {
        throw new HttpError(400, 'Invalid monthly deposit configured on scheme folio.');
      }

      if (paidAmount !== undefined && Number(paidAmount) !== Number(serverMonthlyAmount)) {
        throw new HttpError(
          400,
          `Amount mismatch: Submitted payment of ₹${paidAmount} does not match the scheduled scheme installment of ₹${serverMonthlyAmount}.`
        );
      }

      // Duplicate transaction reference prevention across folio history, ref locks, and ledgers
      const refLower = cleanedRef.toLowerCase();
      const duplicateInHistory = existingHistory.some(
        (p: any) =>
          (typeof p?.transactionRef === 'string' && p.transactionRef.trim().toLowerCase() === refLower) ||
          (typeof p?.receiptNo === 'string' && p.receiptNo.trim().toLowerCase() === refLower)
      );
      if (duplicateInHistory) {
        throw new HttpError(
          409,
          `Duplicate transaction reference "${cleanedRef}". This reference has already been credited.`,
          'FAILED'
        );
      }

      const refLockSnap = await transaction.get(refLockDoc);
      if (refLockSnap.exists) {
        throw new HttpError(
          409,
          `Duplicate transaction reference "${cleanedRef}". This reference has already been credited to an active folio.`,
          'FAILED'
        );
      }

      const ledgerDupSnap = await transaction.get(
        db.collection('ledgers').where('refNumber', '==', cleanedRef)
      );
      if (!ledgerDupSnap.empty) {
        throw new HttpError(
          409,
          `Duplicate financial reference "${cleanedRef}" found in ledger records.`,
          'FAILED'
        );
      }

      const targetCustomerId =
        typeof enrData.customerId === 'string' && enrData.customerId.trim()
          ? enrData.customerId.trim()
          : typeof enrData.customerUid === 'string' && enrData.customerUid.trim()
          ? enrData.customerUid.trim()
          : undefined;

      const nextBalance = await computeCustomerLedgerBalanceInTx(
        transaction,
        db,
        targetCustomerId,
        0,
        serverMonthlyAmount
      );

      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const nextInstallmentNo = successfulCount + 1;

      const dateFormatted = now.toLocaleDateString('en-IN', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Asia/Kolkata',
      });
      const timeFormatted =
        now.toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
          timeZone: 'Asia/Kolkata',
        }) + ' IST';

      const receiptNumber = `AUR-SCH-REC-${now.getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
      const verifiedAt = `${dateFormatted} at ${timeFormatted}`;

      const newReceipt = stripUndefinedFields({
        installmentNo: nextInstallmentNo,
        amount: serverMonthlyAmount,
        paidDate: todayStr,
        receiptNo: receiptNumber,
        mode: typeof paymentMode === 'string' && paymentMode.trim() ? paymentMode.trim() : 'UPI / Bank Transfer',
        transactionRef: cleanedRef,
        status: 'SUCCESS' as const,
        verifiedAt,
        verifiedBy: gatewayVerified ? 'Razorpay HMAC Gateway' : 'Aurelle Guild Administrator Desk',
        notes: typeof notes === 'string' && notes.trim() ? notes.trim() : undefined,
      });

      const updatedEnrollment = {
        ...enrData,
        id: enrSnap.id,
        installmentsPaid: nextInstallmentNo,
        nextDueDate: computeNextDueDate(enrData.nextDueDate),
        paymentsHistory: [...existingHistory, newReceipt],
        status: nextInstallmentNo >= requiredMonths ? 'COMPLETED' : enrData.status || 'ACTIVE',
        updatedAt: now.toISOString(),
      };

      const ledgerId = `led-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const ledgerEntry = stripUndefinedFields({
        id: ledgerId,
        customerId: targetCustomerId,
        customerName: typeof enrData.customerName === 'string' ? enrData.customerName : undefined,
        customerPhone: typeof enrData.customerPhone === 'string' ? enrData.customerPhone : undefined,
        customerEmail:
          typeof enrData.customerEmail === 'string' ? enrData.customerEmail.trim().toLowerCase() : undefined,
        date: todayStr,
        refNumber: receiptNumber,
        type: 'SCHEME_INSTALLMENT',
        description: `Installment #${nextInstallmentNo} for ${enrData.schemeName || 'Savings Scheme'} (Folio #${enrSnap.id})`,
        debit: 0,
        credit: serverMonthlyAmount,
        balance: nextBalance,
        auditAdmin: caller.isAdmin ? caller.tokenEmail || caller.callerUid : undefined,
        notes: `Bank Ref: ${cleanedRef} (${newReceipt.mode})`,
      });

      transaction.set(refLockDoc, {
        enrollmentId: enrSnap.id,
        transactionRef: cleanedRef,
        receiptNumber,
        createdAt: now.toISOString(),
      });
      transaction.set(enrollmentRef, updatedEnrollment, { merge: true });
      transaction.set(db.collection('ledgers').doc(ledgerId), ledgerEntry);

      return {
        updatedEnrollment,
        newReceipt,
        ledgerEntry,
        receiptNumber,
        nextInstallmentNo,
        verifiedAt,
        verifiedTimestamp: now.toISOString(),
        serverMonthlyAmount,
        paymentMode: newReceipt.mode,
      };
    });

    return res.status(200).json({
      success: true,
      status: 'SUCCESS',
      message: `Installment #${txResult.nextInstallmentNo} verified and recorded successfully.`,
      receiptNumber: txResult.receiptNumber,
      transactionRef: cleanedRef,
      installmentNo: txResult.nextInstallmentNo,
      amount: txResult.serverMonthlyAmount,
      paymentMode: txResult.paymentMode,
      verifiedAt: txResult.verifiedAt,
      verifiedTimestamp: txResult.verifiedTimestamp,
      gatewayConfigured: hasGateway,
      settlementType: gatewayVerified ? 'GATEWAY_SETTLED' : 'ADMIN_VERIFIED',
      enrollment: txResult.updatedEnrollment,
      receipt: txResult.newReceipt,
      ledgerEntry: txResult.ledgerEntry,
    });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({
        success: false,
        ...(err.statusTag ? { status: err.statusTag } : {}),
        error: err.message,
      });
    }
    console.error('Payment verification error:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Internal server error processing payment verification.',
    });
  }
}

