import { doc, getDoc } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { Order } from '../types';

function getCustomerStorageKey(uid: string): string {
  return `aurelle_orders_${uid}`;
}

/**
 * Checks whether the signed-in Firebase user holds verified admin authorization
 * strictly from Firebase ID token claims or an active /admins/{uid} document.
 * Never trusts browser sessionStorage, localStorage roles, or caller arguments.
 */
async function isVerifiedFirebaseAdmin(): Promise<boolean> {
  const currentUser = auth?.currentUser;
  if (!currentUser) {
    return false;
  }

  try {
    if (typeof currentUser.getIdTokenResult === 'function') {
      const tokenResult = await currentUser.getIdTokenResult();
      if (tokenResult?.claims?.role === 'admin' || tokenResult?.claims?.admin === true) {
        return true;
      }
    }

    if (isFirebaseConfigured && db) {
      const adminDoc = await getDoc(doc(db, 'admins', currentUser.uid));
      if (adminDoc.exists() && adminDoc.data()?.active === true) {
        return true;
      }
    }
  } catch (err) {
    console.warn('Could not verify Firebase admin status:', err);
  }

  return false;
}

/**
 * Validates order ownership:
 * 1. Orders with customerId must match the authenticated Firebase UID.
 * 2. Legacy orders without customerId may only be included when the authenticated
 *    Firebase user's email is verified (emailVerified === true) and matches the stored customer email.
 * 3. Orders with missing ownership information are rejected.
 */
function matchesCustomerOwnership(
  order: Order,
  currentUid: string,
  verifiedEmail?: string | null
): boolean {
  const customerId =
    typeof order.customerId === 'string' ? order.customerId.trim() : '';

  // Modern orders must belong to the authenticated UID.
  // An email match must never override a different customerId.
  if (customerId) {
    return customerId === currentUid;
  }

  // Legacy orders without customerId require a verified email.
  if (!verifiedEmail) {
    return false;
  }

  const trustedEmail = verifiedEmail.trim().toLowerCase();
  const nestedEmail = order.customer?.email?.trim().toLowerCase() || '';
  const topLevelEmail = order.customerEmail?.trim().toLowerCase() || '';

  return nestedEmail === trustedEmail || topLevelEmail === trustedEmail;
}

/**
 * Returns the authenticated user's email only if emailVerified is true.
 * Unverified emails cannot be used for legacy-order ownership or email queries.
 */
function getTrustedVerifiedEmail(): string | null {
  const currentUser = auth?.currentUser;
  if (currentUser && currentUser.emailVerified && currentUser.email) {
    return currentUser.email.trim().toLowerCase();
  }
  return null;
}

export interface CreateSecureOrderPayload {
  items: {
    productId: string;
    quantity: number;
    selectedSize?: string;
    engravingText?: string;
  }[];
  customer: {
    name: string;
    email?: string;
    phone: string;
    address: string;
    city: string;
    pincode: string;
    state?: string;
  };
  couponCode?: string;
  paymentMethod: 'UPI' | 'CARD' | 'NET_BANKING' | 'STORE_PAYMENT';
}

export const orderService = {
  getAll(filterCustomerEmail?: string, _userUid?: string, _isAdmin = false): Order[] {
    // Derive UID exclusively from Firebase Auth; never trust caller-supplied UIDs
    const currentUid = auth?.currentUser?.uid;
    if (!currentUid) {
      return [];
    }

    const trustedEmail = getTrustedVerifiedEmail();
    const data = localStorage.getItem(getCustomerStorageKey(currentUid));
    let orders: Order[] = [];
    if (data) {
      try {
        orders = JSON.parse(data);
      } catch (e) {
        console.error(e);
      }
    }

    // Strictly enforce ownership: modern orders match UID; legacy orders match verified email
    orders = orders.filter((o) => matchesCustomerOwnership(o, currentUid, trustedEmail));

    if (filterCustomerEmail) {
      const emailLower = filterCustomerEmail.trim().toLowerCase();
      return orders.filter(
        (o) =>
          o.customer?.email?.toLowerCase() === emailLower ||
          o.customerEmail?.toLowerCase() === emailLower
      );
    }

    return orders;
  },

  async fetchFromFirestore(filterCustomerEmail?: string, _isAdmin = false): Promise<Order[]> {
    const currentUser = auth?.currentUser;
    const currentUid = currentUser?.uid;
    if (!currentUser || !currentUid) {
      return [];
    }

    try {
      const idToken = await currentUser.getIdToken();

      const response = await fetch('/api/orders/history', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${idToken}`,
        },
        cache: 'no-store',
      });

      // Do not fall back to stale cached orders on authentication/authorization failures
      if (response.status === 401 || response.status === 403) {
        return [];
      }

      if (!response.ok) {
        throw new Error(`Order history request failed with status ${response.status}.`);
      }

      const data = await response.json().catch(() => null);
      if (!data || data.success !== true || !Array.isArray(data.orders)) {
        throw new Error('Malformed order history response from server.');
      }

      const serverOrders: Order[] = data.orders;
      const isAdminUser = await isVerifiedFirebaseAdmin();

      if (isAdminUser) {
        // Admin orders are authorized and returned by the server; never persist all-order lists in localStorage
        if (filterCustomerEmail) {
          const emailLower = filterCustomerEmail.trim().toLowerCase();
          return serverOrders.filter(
            (o) =>
              o.customer?.email?.toLowerCase() === emailLower ||
              o.customerEmail?.toLowerCase() === emailLower
          );
        }
        return serverOrders;
      }

      // Customer path: apply customer ownership filtering before caching or returning
      const trustedEmail = getTrustedVerifiedEmail();
      const ownedOrders = serverOrders.filter((o) =>
        matchesCustomerOwnership(o, currentUid, trustedEmail)
      );

      // Update UID-specific cache on any successful response (including an empty array)
      localStorage.setItem(getCustomerStorageKey(currentUid), JSON.stringify(ownedOrders));
      return ownedOrders;
    } catch (e: any) {
      console.warn('Could not fetch orders from secure order history endpoint:', e);
      // Do not fall back to cached orders on Firebase authentication errors
      const errCode = typeof e?.code === 'string' ? e.code : '';
      if (errCode.startsWith('auth/') && errCode !== 'auth/network-request-failed') {
        return [];
      }
      // Never expose cached admin orders or unverified data on network/server failure
      const isAdminUser = await isVerifiedFirebaseAdmin();
      if (isAdminUser) {
        return [];
      }
      return orderService.getAll(filterCustomerEmail);
    }
  },

  /**
   * Securely create order through backend API.
   * Authenticates patron with Firebase ID token, validates server prices & stock,
   * performs atomic stock deduction and sets payment status to PENDING.
   */
  async createSecureOrder(payload: CreateSecureOrderPayload): Promise<Order> {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new Error('Please sign in to your Aurelle patron account before placing an order.');
    }

    const idToken = await currentUser.getIdToken();

    const response = await fetch('/api/orders/create', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to place order securely.');
    }

    const createdOrder: Order = data.order;

    // Cache order only under the authenticated customer's UID
    const customerStorageKey = getCustomerStorageKey(currentUser.uid);
    const trustedEmail = currentUser.emailVerified && currentUser.email ? currentUser.email.trim().toLowerCase() : null;
    const existingCache = localStorage.getItem(customerStorageKey);
    let orders: Order[] = [];
    if (existingCache) {
      try {
        orders = JSON.parse(existingCache);
      } catch (e) {
        console.error(e);
      }
    }
    orders = orders.filter((o) => matchesCustomerOwnership(o, currentUser.uid, trustedEmail));
    orders.unshift(createdOrder);
    localStorage.setItem(customerStorageKey, JSON.stringify(orders));

    return createdOrder;
  },

  /**
   * Order creation adapter for existing checkout callers.
   * Routes securely through createSecureOrder instead of writing directly to Firestore.
   */
  async createOrder(payload: CreateSecureOrderPayload | Omit<Order, 'id' | 'createdAt'>): Promise<Order> {
    if ('items' in payload && Array.isArray(payload.items)) {
      const items = payload.items.map((i: any) => ({
        productId: i.id || i.productId,
        quantity: i.quantity,
        selectedSize: i.selectedSize,
        engravingText: i.engravingText,
      }));

      return orderService.createSecureOrder({
        items,
        customer: payload.customer,
        paymentMethod: (payload as any).paymentMethod || 'UPI',
        couponCode: (payload as any).couponCode,
      });
    }

    throw new Error('Invalid order payload.');
  },
};


