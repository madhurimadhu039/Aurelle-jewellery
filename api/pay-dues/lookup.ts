// Vercel Serverless Function: /api/pay-dues/lookup
// Secure server-side Pay Due invoice lookup & verification using Firebase Admin SDK.
// Verifies Firebase ID token, requires exact billNumber matching, enforces strict UID ownership
// (or legacy verified-email fallback when customerId is absent) or verified admin access,
// and never exposes customer PII on unauthorized or failed requests.

import {
  isCustomerRecordOwner,
  stripUndefinedFields,
  verifyCallerAuth,
} from '../_lib/serverAuth.ts';

function maskPhone(phone: unknown): string {
  if (typeof phone !== 'string') return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return phone;
  return `******${digits.slice(-4)}`;
}

function sanitizePayDueRecord(
  docId: string,
  data: Record<string, any>,
  isAdmin: boolean
): Record<string, any> {
  return stripUndefinedFields({
    id: docId,
    billNumber: data.billNumber,
    customerId: data.customerId,
    customerUid: data.customerUid,
    customerName: data.customerName,
    customerPhone: isAdmin ? data.customerPhone : maskPhone(data.customerPhone),
    customerEmail: isAdmin ? data.customerEmail : undefined,
    totalAmount: data.totalAmount,
    amountPaid: data.amountPaid,
    balanceDue: data.balanceDue,
    dueDate: data.dueDate,
    status: data.status,
    orderSummary: data.orderSummary,
    paymentsHistory: Array.isArray(data.paymentsHistory) ? data.paymentsHistory : [],
  });
}

function extractBillNumber(req: any): string {
  if (req.method === 'GET') {
    const raw = req.query?.billNumber;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body;
  return typeof body?.billNumber === 'string' ? body.billNumber.trim() : '';
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use GET or POST to verify a Pay Due invoice.',
    });
  }

  try {
    // 1. Authenticate caller strictly via Firebase ID token
    const caller = await verifyCallerAuth(req, res);
    if (!caller) return;

    // 2. Validate exact invoice reference input
    let billNumber = '';
    try {
      billNumber = extractBillNumber(req);
    } catch {
      return res.status(400).json({
        success: false,
        error: 'Malformed request body.',
      });
    }

    if (!billNumber) {
      return res.status(400).json({
        success: false,
        error: 'A valid exact Invoice / Bill ID is required.',
      });
    }

    // 3. Exact billNumber lookup in Firestore pay_dues collection
    const snap = await caller.db
      .collection('pay_dues')
      .where('billNumber', '==', billNumber)
      .get();

    if (snap.empty) {
      return res.status(404).json({
        success: false,
        error: 'No Pay Due invoice found for the provided invoice ID.',
      });
    }

    // 4. Enforce admin authorization or strict customer UID/verified-email ownership
    let matchedDoc: { id: string; data: Record<string, any> } | null = null;
    snap.forEach((docSnap) => {
      if (matchedDoc) return;
      const docData = docSnap.data() || {};
      if (caller.isAdmin || isCustomerRecordOwner(docData, caller)) {
        matchedDoc = { id: docSnap.id, data: docData };
      }
    });

    if (!matchedDoc) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: You are not authorized to view this Pay Due invoice.',
      });
    }

    const authorizedDoc = matchedDoc as { id: string; data: Record<string, any> };
    return res.status(200).json({
      success: true,
      record: sanitizePayDueRecord(authorizedDoc.id, authorizedDoc.data, caller.isAdmin),
    });
  } catch (err: any) {
    console.error('[PayDueLookup] Failed to verify Pay Due invoice:', err);
    return res.status(500).json({
      success: false,
      error: 'Unable to verify invoice at this time. Please try again later.',
    });
  }
}
