// Vercel Serverless Function: /api/admin/products/delete
// Secure server-side product deletion using Firebase Admin SDK.
// Enforces Firebase ID token verification and verifies admin custom claims or active /admins/{uid} document.

import { getFirebaseAdmin } from '../../_lib/firebaseAdmin.ts';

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
      error: 'Method not allowed. Use POST to delete a product.',
    });
  }

  try {
    // 1. Verify Authorization Header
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

    // 2. Verify Token & Admin Privileges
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

    let isAuthorizedAdmin = decodedToken.role === 'admin' || decodedToken.admin === true;

    if (!isAuthorizedAdmin) {
      // Check active document in /admins/{uid}
      const adminDoc = await db.collection('admins').doc(callerUid).get();
      if (adminDoc.exists && adminDoc.data()?.active === true) {
        isAuthorizedAdmin = true;
      }
    }

    if (!isAuthorizedAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Access Denied: Guild Administrator privileges required to delete products.',
      });
    }

    // 3. Parse & Validate Target Product ID
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({
          success: false,
          error: 'Invalid JSON request body.',
        });
      }
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid request body. A JSON object with product ID is required.',
      });
    }

    if (typeof body.id !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Product ID must be a string.',
      });
    }

    const id = body.id.trim();
    if (id.length < 3 || id.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Product ID is required (3 to 100 characters).',
      });
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      return res.status(400).json({
        success: false,
        error: 'Product ID must contain only alphanumeric characters, underscores, and hyphens.',
      });
    }

    // 4. Delete from Firestore
    const productRef = db.collection('products').doc(id);
    const existingSnap = await productRef.get();

    if (!existingSnap.exists) {
      return res.status(404).json({
        success: false,
        error: `Product with ID "${id}" was not found.`,
      });
    }

    await productRef.delete();

    return res.status(200).json({
      success: true,
      message: `Product "${id}" deleted successfully.`,
      id,
    });
  } catch {
    console.error('[ProductDelete] Unexpected server error while deleting product.');
    return res.status(500).json({
      success: false,
      error: 'Internal server error while deleting product.',
    });
  }
}
