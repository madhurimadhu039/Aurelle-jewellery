// Vercel Serverless Function: /api/orders/history
// Secure server-side order history retrieval using Firebase Admin SDK.
// Verifies Firebase ID token, enforces strict UID ownership for customers,
// allows verified-email legacy order lookup only when customerId is absent,
// and permits full order retrieval only for verified administrators.

import { getFirebaseAdmin } from '../_lib/firebaseAdmin.ts';

type AdminDb = ReturnType<typeof getFirebaseAdmin>['db'];

function getCreatedAtMillis(value: unknown): number {
  if (!value) return 0;
  if (typeof (value as any).toMillis === 'function') {
    const ms = (value as any).toMillis();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string') {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function sortOrdersByCreatedAtDesc(orders: Record<string, any>[]): Record<string, any>[] {
  return orders.sort((a, b) => getCreatedAtMillis(b.createdAt) - getCreatedAtMillis(a.createdAt));
}

/**
 * Checks admin authorization strictly via verified Firebase token custom claims
 * or an active /admins/{uid} Firestore document.
 */
async function isVerifiedAdmin(
  db: AdminDb,
  decodedToken: Record<string, any>,
  uid: string
): Promise<boolean> {
  if (decodedToken.role === 'admin' || decodedToken.admin === true) {
    return true;
  }

  const adminDoc = await db.collection('admins').doc(uid).get();
  return adminDoc.exists && adminDoc.data()?.active === true;
}

/**
 * Enforces customer order ownership:
 * 1. If the order has a non-empty customerId, it must strictly match callerUid.
 *    Orders belonging to another customerId are always rejected, even if emails match.
 * 2. Legacy orders without customerId (absent, null, or empty string) are permitted
 *    only when verifiedEmail is present (email_verified === true) and matches
 *    customerEmail or customer.email.
 */
function isOrderOwnedByCustomer(
  data: Record<string, any>,
  callerUid: string,
  verifiedEmail: string | null
): boolean {
  const rawCustomerId = data.customerId;
  const normalizedCustomerId =
    typeof rawCustomerId === 'string' ? rawCustomerId.trim() : rawCustomerId;

  if (normalizedCustomerId !== undefined && normalizedCustomerId !== null && normalizedCustomerId !== '') {
    return normalizedCustomerId === callerUid;
  }

  if (!verifiedEmail) {
    return false;
  }

  const topLevelEmail =
    typeof data.customerEmail === 'string' ? data.customerEmail.trim().toLowerCase() : '';
  const nestedEmail =
    typeof data.customer?.email === 'string' ? data.customer.email.trim().toLowerCase() : '';

  return topLevelEmail === verifiedEmail || nestedEmail === verifiedEmail;
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use GET to retrieve order history.',
    });
  }

  try {
    // 1. Verify Firebase ID Token from Authorization Bearer header
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Missing or malformed Bearer authorization token.',
      });
    }

    const idToken = authHeader.slice('Bearer '.length).trim();
    if (!idToken) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Bearer authorization token is empty.',
      });
    }

    const { db, auth } = getFirebaseAdmin();

    let decodedToken: any;
    try {
      decodedToken = await auth.verifyIdToken(idToken);
    } catch {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired session token. Please sign in again.',
      });
    }

    const callerUid = typeof decodedToken?.uid === 'string' ? decodedToken.uid.trim() : '';
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Authentication failed. Token does not contain a valid user identifier.',
      });
    }

    // 2. Verify administrator privileges using trusted server sources only
    const adminAuthorized = await isVerifiedAdmin(db, decodedToken, callerUid);

    if (adminAuthorized) {
      const allSnap = await db.collection('orders').get();
      const allOrders: Record<string, any>[] = [];
      allSnap.forEach((doc) => {
        allOrders.push({ ...doc.data(), id: doc.id });
      });

      return res.status(200).json({
        success: true,
        orders: sortOrdersByCreatedAtDesc(allOrders),
      });
    }

    // 3. Customer path: strictly use verified token UID and verified email (if email_verified === true)
    const rawTokenEmail =
      decodedToken.email_verified === true && typeof decodedToken.email === 'string'
        ? decodedToken.email.trim()
        : '';
    const verifiedEmail = rawTokenEmail ? rawTokenEmail.toLowerCase() : null;

    const ordersMap = new Map<string, Record<string, any>>();

    const addOwnedDocs = (snap: FirebaseFirestore.QuerySnapshot) => {
      snap.forEach((doc) => {
        const data = doc.data() || {};
        if (isOrderOwnedByCustomer(data, callerUid, verifiedEmail)) {
          ordersMap.set(doc.id, { ...data, id: doc.id });
        }
      });
    };

    // Query orders matching verified customer UID
    const uidSnap = await db.collection('orders').where('customerId', '==', callerUid).get();
    addOwnedDocs(uidSnap);

    // Query legacy orders without customerId only when token email is verified
    if (verifiedEmail) {
      const emailCandidates = Array.from(new Set([verifiedEmail, rawTokenEmail].filter(Boolean)));
      const operator = emailCandidates.length === 1 ? '==' : 'in';
      const targetValue = emailCandidates.length === 1 ? emailCandidates[0] : emailCandidates;

      const [topEmailSnap, nestedEmailSnap] = await Promise.all([
        db.collection('orders').where('customerEmail', operator, targetValue).get(),
        db.collection('orders').where('customer.email', operator, targetValue).get(),
      ]);

      addOwnedDocs(topEmailSnap);
      addOwnedDocs(nestedEmailSnap);
    }

    const customerOrders = sortOrdersByCreatedAtDesc(Array.from(ordersMap.values()));

    return res.status(200).json({
      success: true,
      orders: customerOrders,
    });
  } catch (err) {
    console.error('[OrdersHistory] Failed to retrieve order history:', err);
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve order history.',
    });
  }
}
