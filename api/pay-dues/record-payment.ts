// Vercel Serverless Function: /api/pay-dues/record-payment
// Secure server-side Pay Due settlement using Firebase Admin SDK.
// Verifies Firebase ID token and customer/admin authorization, validates amounts against Firestore,
// prevents duplicate settlements, and atomically updates pay_dues + ledgers.
// Customer self-service clearing remains safely blocked until a payment gateway is configured.

import {
  computeCustomerLedgerBalanceInTx,
  isCustomerRecordOwner,
  isRazorpayGatewayConfigured,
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

const ALLOWED_PAYMENT_MODES = new Set(['UPI', 'CARD', 'NET_BANKING', 'STORE_PAYMENT']);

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
      error: 'Method not allowed. Use POST to record a Pay Due settlement.',
    });
  }

  try {
    const caller = await verifyCallerAuth(req, res);
    if (!caller) return;

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { recordId, amount, paymentMode, notes, clientRequestId } = body || {};

    if (typeof recordId !== 'string' || !recordId.trim()) {
      return res.status(400).json({
        success: false,
        error: 'A valid Pay Due invoice recordId is required.',
      });
    }

    const parsedAmount = Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({
        success: false,
        error: 'Payment amount must be a positive number.',
      });
    }

    const normalizedMode =
      typeof paymentMode === 'string' && ALLOWED_PAYMENT_MODES.has(paymentMode.trim().toUpperCase())
        ? paymentMode.trim().toUpperCase()
        : 'UPI';

    const cleanedRequestId =
      typeof clientRequestId === 'string' && clientRequestId.trim()
        ? clientRequestId.trim()
        : '';

    const { db } = caller;
    const dueRef = db.collection('pay_dues').doc(recordId.trim());

    const result = await db.runTransaction(async (transaction) => {
      const dueSnap = await transaction.get(dueRef);
      if (!dueSnap.exists) {
        throw new HttpError(404, `Pay Due invoice "${recordId.trim()}" was not found.`);
      }

      const dueData = dueSnap.data() || {};

      // Enforce authorization: verified admin or strict record owner
      if (!caller.isAdmin && !isCustomerRecordOwner(dueData, caller)) {
        throw new HttpError(
          403,
          'Forbidden: You are not authorized to access or settle this Pay Due invoice.'
        );
      }

      // Never trust client-submitted payment success from non-admin browsers without gateway verification
      const hasGateway = isRazorpayGatewayConfigured();
      if (!caller.isAdmin) {
        throw new HttpError(
          403,
          hasGateway
            ? 'Direct Pay Due clearing requires verified payment gateway confirmation, which is not enabled on this endpoint.'
            : 'Online Pay Due settlement cannot be verified automatically because no payment gateway is configured. Your invoice balance was not modified; please contact Aurelle Guild Concierge or have an administrator record your payment.'
        );
      }

      const serverTotal = typeof dueData.totalAmount === 'number' ? dueData.totalAmount : 0;
      const serverPaid = typeof dueData.amountPaid === 'number' ? dueData.amountPaid : 0;
      const serverBalanceDue = Math.max(0, serverTotal - serverPaid);

      if (serverTotal <= 0 || serverBalanceDue <= 0 || dueData.status === 'PAID') {
        throw new HttpError(400, 'This Pay Due invoice is already fully settled.');
      }

      if (parsedAmount > serverBalanceDue) {
        throw new HttpError(
          400,
          `Invalid amount. Amount must be between ₹1 and ₹${serverBalanceDue}.`
        );
      }

      const existingHistory = Array.isArray(dueData.paymentsHistory) ? dueData.paymentsHistory : [];

      if (cleanedRequestId) {
        const duplicateInHistory = existingHistory.some(
          (item: any) => item?.clientRequestId === cleanedRequestId || item?.id === cleanedRequestId
        );
        if (duplicateInHistory) {
          throw new HttpError(409, 'Duplicate payment request detected for this invoice.');
        }

        const existingLedgerDup = await transaction.get(
          db.collection('ledgers').where('refNumber', '==', cleanedRequestId)
        );
        if (!existingLedgerDup.empty) {
          throw new HttpError(409, 'Duplicate financial ledger reference detected.');
        }
      }

      const targetCustomerId =
        typeof dueData.customerId === 'string' && dueData.customerId.trim()
          ? dueData.customerId.trim()
          : undefined;
      const targetCustomerEmail =
        typeof dueData.customerEmail === 'string' && dueData.customerEmail.trim()
          ? dueData.customerEmail.trim().toLowerCase()
          : undefined;

      const newAmountPaid = serverPaid + parsedAmount;
      const newBalanceDue = Math.max(0, serverTotal - newAmountPaid);
      const newStatus = newBalanceDue === 0 ? 'PAID' : 'PARTIALLY_PAID';

      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const receiptNum = `AUR-RCP-${Math.floor(100000 + Math.random() * 900000)}`;
      const paymentId = `pay-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

      const newPaymentReceipt = stripUndefinedFields({
        id: paymentId,
        amount: parsedAmount,
        date: todayStr,
        paymentMode: `${normalizedMode} (Administrator Verified)`,
        receiptNumber: receiptNum,
        clientRequestId: cleanedRequestId || undefined,
      });

      // All transaction reads must happen before transaction writes
      const nextBalance = await computeCustomerLedgerBalanceInTx(
        transaction,
        db,
        targetCustomerId,
        0,
        parsedAmount
      );

      const updatedRecord = {
        ...dueData,
        id: dueSnap.id,
        amountPaid: newAmountPaid,
        balanceDue: newBalanceDue,
        status: newStatus,
        paymentsHistory: [newPaymentReceipt, ...existingHistory],
        updatedAt: now.toISOString(),
      };

      const ledgerId = `led-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const ledgerEntry = stripUndefinedFields({
        id: ledgerId,
        customerId: targetCustomerId,
        customerName: typeof dueData.customerName === 'string' ? dueData.customerName : undefined,
        customerPhone: typeof dueData.customerPhone === 'string' ? dueData.customerPhone : undefined,
        customerEmail: targetCustomerEmail,
        date: todayStr,
        refNumber: receiptNum,
        type: 'PAYMENT',
        description: `Payment against Invoice ${dueData.billNumber || dueSnap.id} (${normalizedMode})`,
        debit: 0,
        credit: parsedAmount,
        balance: nextBalance,
        auditAdmin: caller.tokenEmail || caller.callerUid,
        notes: typeof notes === 'string' && notes.trim() ? notes.trim() : `Settled via ${normalizedMode}`,
      });

      transaction.set(dueRef, updatedRecord, { merge: true });
      transaction.set(db.collection('ledgers').doc(ledgerId), ledgerEntry);

      return { updatedRecord, ledgerEntry };
    });

    return res.status(200).json({
      success: true,
      message: 'Pay Due settlement recorded securely.',
      record: result.updatedRecord,
      ledgerEntry: result.ledgerEntry,
    });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return res.status(err.status).json({
        success: false,
        error: err.message,
      });
    }
    console.error('[PayDueRecordPayment] Failed to record settlement:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to record Pay Due settlement.',
    });
  }
}
