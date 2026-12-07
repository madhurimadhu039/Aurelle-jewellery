// Vercel Serverless Function: /api/orders/create
// Secure server-side order creation using Firebase Admin SDK.
// Enforces Firebase ID token authentication, verifies prices against Firestore,
// validates stock, performs atomic stock deduction and order creation via Firestore transaction.

import { getFirebaseAdmin } from '../_lib/firebaseAdmin.ts';

interface OrderItem {
  id: string;
  name: string;
  sku: string;
  price: number;
  quantity: number;
  image: string;
  purity: string;
}

interface OrderRecord {
  id: string;
  orderNumber: string;
  customerId: string;
  customerEmail: string;
  items: OrderItem[];
  subtotal: number;
  tax: number;
  discount: number;
  shipping: number;
  total: number;
  customer: {
    name: string;
    email: string;
    phone: string;
    address: string;
    city: string;
    pincode: string;
    state: string;
  };
  paymentMethod: 'UPI' | 'CARD' | 'NET_BANKING' | 'STORE_PAYMENT';
  paymentStatus: 'PENDING' | 'PAID' | 'FAILED';
  status: 'PLACED' | 'CONFIRMED' | 'DISPATCHED' | 'DELIVERED';
  createdAt: string;
}

export default async function handler(req: any, res: any) {
  // CORS & Security headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({
      success: false,
      error: 'Method not allowed. Use POST to place an order.',
    });
  }

  try {
    // 1. Verify Customer Firebase ID Token from Authorization header
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Missing or malformed Bearer authorization token.',
      });
    }

    const idToken = authHeader.split('Bearer ')[1].trim();
    if (!idToken) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Bearer authorization token is empty.',
      });
    }

    const { db, auth } = getFirebaseAdmin();

    let decodedToken;
    try {
      decodedToken = await auth.verifyIdToken(idToken);
    } catch (authErr: any) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired patron session token. Please sign in again.',
      });
    }

    // Trusted customer identity extracted strictly from server-verified token
    const customerUid = decodedToken.uid;
    const tokenEmail = (decodedToken.email || '').toLowerCase().trim();
    if (!tokenEmail) {
      return res.status(401).json({
        success: false,
        error: 'Authentication failed. Verified patron token does not contain a valid email address.',
      });
    }

    // Enforce separation of duties: prevent administrator accounts from placing customer orders
    let isCallerAdmin = decodedToken.role === 'admin' || decodedToken.admin === true;
    if (!isCallerAdmin) {
      const adminDoc = await db.collection('admins').doc(customerUid).get();
      if (adminDoc.exists && adminDoc.data()?.active === true) {
        isCallerAdmin = true;
      }
    }

    if (isCallerAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Administrator accounts are not permitted to place customer orders. Please sign in with a patron account.',
      });
    }

    // 2. Parse & Validate Request Body
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const { items, customer, couponCode, paymentMethod } = body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Your shopping cart must contain at least one item.',
      });
    }

    // Validate item inputs
    for (const item of items) {
      if (!item || typeof item.productId !== 'string' || !item.productId.trim()) {
        return res.status(400).json({
          success: false,
          error: 'Each cart item must contain a valid productId.',
        });
      }
      if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
        return res.status(400).json({
          success: false,
          error: `Invalid quantity for item "${item.productId}". Quantity must be a positive integer.`,
        });
      }
    }

    // Validate customer contact & shipping details
    if (!customer || typeof customer !== 'object') {
      return res.status(400).json({
        success: false,
        error: 'Customer shipping details are required.',
      });
    }

    const customerName = (customer.name || '').trim();
    const customerPhone = (customer.phone || '').trim();
    const customerAddress = (customer.address || '').trim();
    const customerCity = (customer.city || '').trim();
    const customerPincode = (customer.pincode || '').trim();
    const customerState = (customer.state || 'Maharashtra').trim();

    if (!customerName || !customerPhone || !customerAddress || !customerCity || !customerPincode) {
      return res.status(400).json({
        success: false,
        error: 'All shipping details (Name, Phone, Address, City, Pincode) are required.',
      });
    }

    // Bind email: customer email is bound exclusively from the verified token (no browser fallback)
    const finalCustomerEmail = tokenEmail;

    // Standardize payment method
    let finalPaymentMethod: 'UPI' | 'CARD' | 'NET_BANKING' | 'STORE_PAYMENT' = 'UPI';
    if (paymentMethod === 'CARD' || paymentMethod === 'Credit/Debit Card') {
      finalPaymentMethod = 'CARD';
    } else if (paymentMethod === 'NET_BANKING' || paymentMethod === 'Net Banking') {
      finalPaymentMethod = 'NET_BANKING';
    } else if (paymentMethod === 'STORE_PAYMENT') {
      finalPaymentMethod = 'STORE_PAYMENT';
    } else {
      finalPaymentMethod = 'UPI';
    }

    // 3. Atomic Firestore Transaction: Check Stock, Deduct Stock, and Create Order
    const newOrder = await db.runTransaction(async (transaction) => {
      // Aggregate quantities by product id (in case duplicate lines exist)
      const qtyByProduct: Record<string, number> = {};
      for (const item of items) {
        qtyByProduct[item.productId] = (qtyByProduct[item.productId] || 0) + item.quantity;
      }

      const uniqueProductIds = Object.keys(qtyByProduct);
      const docRefs = uniqueProductIds.map((id) => db.collection('products').doc(id));

      // In Firestore transactions, ALL reads must execute before ANY writes
      const productSnaps = await Promise.all(
        docRefs.map((ref) => transaction.get(ref))
      );

      const productMap: Record<string, any> = {};

      for (let i = 0; i < uniqueProductIds.length; i++) {
        const pid = uniqueProductIds[i];
        const snap = productSnaps[i];

        if (!snap.exists) {
          throw new Error(`Product "${pid}" was not found in the Aurelle vault registry.`);
        }

        const data = snap.data() || {};

        if (data.isPublished === false) {
          throw new Error(`Product "${data.name || pid}" is currently unavailable for purchase.`);
        }

        const stock = typeof data.stock === 'number' ? Math.max(0, data.stock) : 0;
        const requestedQty = qtyByProduct[pid];

        if (stock < requestedQty) {
          throw new Error(
            `Insufficient vault stock for "${data.name || pid}". Requested ${requestedQty}, but only ${stock} remain in the vault.`
          );
        }

        const serverPrice = typeof data.price === 'number' ? data.price : 0;
        if (serverPrice <= 0) {
          throw new Error(`Invalid price configuration for "${data.name || pid}".`);
        }

        productMap[pid] = {
          ...data,
          ref: docRefs[i],
          stock,
          verifiedPrice: serverPrice,
        };
      }

      // Compute server-side subtotal and build verified order items
      let computedSubtotal = 0;
      const orderItems: OrderItem[] = [];

      for (const item of items) {
        const prod = productMap[item.productId];
        const lineTotal = prod.verifiedPrice * item.quantity;
        computedSubtotal += lineTotal;

        orderItems.push({
          id: item.productId,
          name: prod.name || 'Aurelle Fine Jewellery',
          sku: prod.sku || `AUR-SKU-${item.productId}`,
          price: prod.verifiedPrice,
          quantity: item.quantity,
          image: Array.isArray(prod.images) && prod.images.length > 0 ? prod.images[0] : '',
          purity: prod.purity || '22K',
        });
      }

      // Server-side discount validation (Never trust browser-supplied discount amounts)
      let computedDiscount = 0;
      if (couponCode && typeof couponCode === 'string') {
        const cleanedCoupon = couponCode.trim().toUpperCase();
        if (cleanedCoupon === 'AURELLE10') {
          computedDiscount = Math.round(computedSubtotal * 0.1);
        }
      }

      // Compute GST (3% standard for gold/diamond jewellery in India)
      const taxableAmount = Math.max(0, computedSubtotal - computedDiscount);
      const computedTax = Math.round(taxableAmount * 0.03);
      const computedTotal = taxableAmount + computedTax;

      // Unique order identifiers
      const orderDocId = 'ord-' + Date.now() + '-' + Math.floor(1000 + Math.random() * 9000);
      const orderNumber = `AUR-ORD-${Math.floor(100000 + Math.random() * 900000)}`;

      const orderPayload: OrderRecord = {
        id: orderDocId,
        orderNumber,
        customerId: customerUid,
        customerEmail: finalCustomerEmail,
        items: orderItems,
        subtotal: computedSubtotal,
        tax: computedTax,
        discount: computedDiscount,
        shipping: 0,
        total: computedTotal,
        customer: {
          name: customerName,
          email: finalCustomerEmail,
          phone: customerPhone,
          address: customerAddress,
          city: customerCity,
          pincode: customerPincode,
          state: customerState,
        },
        paymentMethod: finalPaymentMethod,
        // Crucial security requirement: Initial payment status is always PENDING.
        // Customer browser is never allowed to mark an order as PAID or CONFIRMED.
        paymentStatus: 'PENDING',
        status: 'PLACED',
        createdAt: new Date().toISOString(),
      };

      // Atomic Writes:
      // 1. Deduct stock for all purchased items (ensuring stock cannot become negative)
      for (const pid of uniqueProductIds) {
        const prod = productMap[pid];
        const remainingStock = Math.max(0, prod.stock - qtyByProduct[pid]);
        transaction.update(prod.ref, {
          stock: remainingStock,
          updatedAt: new Date().toISOString(),
        });
      }

      // 2. Persist the order document in Firestore
      const orderRef = db.collection('orders').doc(orderDocId);
      transaction.set(orderRef, orderPayload);

      return orderPayload;
    });

    return res.status(200).json({
      success: true,
      message: 'Order created securely in vault registry with initial status PENDING.',
      order: newOrder,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to place order securely.',
    });
  }
}
