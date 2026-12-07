// Shared Firebase Admin authentication, ownership, and ledger balance helpers
import { getFirebaseAdmin } from './firebaseAdmin.ts';

export type AdminDb = ReturnType<typeof getFirebaseAdmin>['db'];

export interface VerifiedCallerContext {
  db: AdminDb;
  callerUid: string;
  tokenEmail: string;
  emailVerified: boolean;
  isAdmin: boolean;
  decodedToken: Record<string, any>;
}

/**
 * Checks admin authorization strictly via verified Firebase token custom claims
 * or an active /admins/{uid} Firestore document.
 */
export async function isVerifiedAdmin(
  db: AdminDb,
  decodedToken: Record<string, any>,
  uid: string
): Promise<boolean> {
  if (decodedToken?.role === 'admin' || decodedToken?.admin === true) {
    return true;
  }

  const adminDoc = await db.collection('admins').doc(uid).get();
  return adminDoc.exists && adminDoc.data()?.active === true;
}

/**
 * Verifies the Bearer Firebase ID token from Authorization header and returns caller context.
 * Writes a 401 response and returns null if authentication fails.
 */
export async function verifyCallerAuth(
  req: any,
  res: any
): Promise<VerifiedCallerContext | null> {
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({
      success: false,
      error: 'Authentication required. Missing or malformed Bearer authorization token.',
    });
    return null;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    res.status(401).json({
      success: false,
      error: 'Authentication required. Bearer authorization token is empty.',
    });
    return null;
  }

  const { db, auth } = getFirebaseAdmin();

  let decodedToken: any;
  try {
    decodedToken = await auth.verifyIdToken(idToken);
  } catch {
    res.status(401).json({
      success: false,
      error: 'Invalid or expired session token. Please sign in again.',
    });
    return null;
  }

  const callerUid = typeof decodedToken?.uid === 'string' ? decodedToken.uid.trim() : '';
  if (!callerUid) {
    res.status(401).json({
      success: false,
      error: 'Authentication failed. Token does not contain a valid user identifier.',
    });
    return null;
  }

  const tokenEmail =
    typeof decodedToken?.email === 'string' ? decodedToken.email.trim().toLowerCase() : '';
  const emailVerified = decodedToken?.email_verified === true;
  const adminStatus = await isVerifiedAdmin(db, decodedToken, callerUid);

  return {
    db,
    callerUid,
    tokenEmail,
    emailVerified,
    isAdmin: adminStatus,
    decodedToken,
  };
}

/**
 * Checks whether a Firestore record belongs to the authenticated caller.
 * Enforces strict UID ownership when customerId/customerUid is present,
 * falling back to verified email only when UID ownership is absent.
 */
export function isCustomerRecordOwner(
  data: Record<string, any> | undefined,
  caller: VerifiedCallerContext
): boolean {
  if (!data) return false;

  const docCustomerId =
    typeof data.customerId === 'string' ? data.customerId.trim() : '';
  if (docCustomerId) {
    return docCustomerId === caller.callerUid;
  }

  const docCustomerUid =
    typeof data.customerUid === 'string' ? data.customerUid.trim() : '';
  if (docCustomerUid) {
    return docCustomerUid === caller.callerUid;
  }

  if (!caller.emailVerified || !caller.tokenEmail) {
    return false;
  }

  const docEmail =
    typeof data.customerEmail === 'string' ? data.customerEmail.trim().toLowerCase() : '';
  return Boolean(docEmail && docEmail === caller.tokenEmail);
}

/**
 * Removes keys whose value is undefined so Firestore writes never fail on undefined values.
 */
export function stripUndefinedFields<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

/**
 * Computes the next running customer ledger balance inside a Firestore transaction
 * using only that customer's Firestore ledger entries.
 */
export async function computeCustomerLedgerBalanceInTx(
  transaction: FirebaseFirestore.Transaction,
  db: AdminDb,
  customerId: string | undefined,
  debit: number,
  credit: number
): Promise<number> {
  let priorNetBalance = 0;

  if (customerId) {
    const ledgerQuery = db.collection('ledgers').where('customerId', '==', customerId);
    const ledgerSnap = await transaction.get(ledgerQuery);
    ledgerSnap.forEach((docSnap) => {
      const entry = docSnap.data() || {};
      const entryDebit = typeof entry.debit === 'number' && Number.isFinite(entry.debit) ? entry.debit : 0;
      const entryCredit = typeof entry.credit === 'number' && Number.isFinite(entry.credit) ? entry.credit : 0;
      priorNetBalance += entryDebit - entryCredit;
    });
  }

  return priorNetBalance + debit - credit;
}

export function isRazorpayGatewayConfigured(): boolean {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  return Boolean(keyId && keySecret);
}
