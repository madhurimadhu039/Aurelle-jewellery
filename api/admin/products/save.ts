// Vercel Serverless Function: /api/admin/products/save
// Secure server-side product creation and modification using Firebase Admin SDK.
// Enforces Firebase ID token verification, checks admin custom claims or active /admins/{uid} document,
// and validates an explicit allowlist of product fields before saving to Firestore.

import { FieldValue } from 'firebase-admin/firestore';
import { getFirebaseAdmin } from '../../_lib/firebaseAdmin.ts';

const FALLBACK_PRODUCT_IMAGE =
  'https://images.unsplash.com/photo-1605100804763-247f67b3557e?auto=format&fit=crop&w=800&q=80';

const LIMITS = {
  idMin: 3,
  idMax: 100,
  nameMin: 2,
  nameMax: 200,
  skuMax: 64,
  categoryMax: 64,
  descriptionMax: 2000,
  materialMax: 120,
  purityMax: 40,
  styleMax: 100,
  certificationMax: 120,
  diamondClarityMax: 80,
  gemstoneMax: 120,
  dimensionsMax: 200,
  priceMax: 100_000_000,
  weightMax: 50_000,
  stockMax: 1_000_000,
  reviewsCountMax: 1_000_000,
  diamondCaratMax: 1_000,
  imagesMaxCount: 10,
  imageUrlMaxLength: 1000,
  occasionMaxCount: 15,
  occasionItemMaxLength: 60,
  careMaxCount: 20,
  careItemMaxLength: 300,
} as const;

class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

type OptionalStringOutcome =
  | { state: 'omitted' }
  | { state: 'empty' }
  | { state: 'value'; value: string };

function assertRequiredString(
  value: unknown,
  fieldLabel: string,
  minLen: number,
  maxLen: number
): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`${fieldLabel} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ValidationError(
      `${fieldLabel} must be between ${minLen} and ${maxLen} characters.`
    );
  }
  return trimmed;
}

function parseOptionalString(
  value: unknown,
  fieldLabel: string,
  maxLen: number
): OptionalStringOutcome {
  if (value === undefined) {
    return { state: 'omitted' };
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`${fieldLabel} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw new ValidationError(`${fieldLabel} must not exceed ${maxLen} characters.`);
  }
  if (!trimmed) {
    return { state: 'empty' };
  }
  return { state: 'value', value: trimmed };
}

function assertFiniteNumber(
  value: unknown,
  fieldLabel: string,
  min: number,
  max: number,
  strictPositive = false
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`${fieldLabel} must be a finite number.`);
  }
  if (strictPositive ? value <= min : value < min) {
    throw new ValidationError(
      strictPositive
        ? `${fieldLabel} must be greater than ${min}.`
        : `${fieldLabel} must be at least ${min}.`
    );
  }
  if (value > max) {
    throw new ValidationError(`${fieldLabel} must not exceed ${max}.`);
  }
  return value;
}

function assertNonNegativeInteger(
  value: unknown,
  fieldLabel: string,
  max: number
): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ValidationError(
      `${fieldLabel} must be a non-negative integer no greater than ${max}.`
    );
  }
  return value;
}

function assertBoolean(value: unknown, fieldLabel: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ValidationError(`${fieldLabel} must be a boolean.`);
  }
  return value;
}

function isSafeImageUrl(raw: string): boolean {
  if (/[\s<>"'`\\]/.test(raw)) {
    return false;
  }
  // Preserve support for built-in storefront local image paths (/images/...)
  if (raw.startsWith('/images/') && !raw.startsWith('//') && !raw.includes('..')) {
    return /^\/images\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(raw);
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function validateProvidedImages(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError('Product images must be an array of URLs.');
  }
  if (value.length > LIMITS.imagesMaxCount) {
    throw new ValidationError(
      `Product images must not exceed ${LIMITS.imagesMaxCount} items.`
    );
  }
  if (value.length === 0) {
    return [FALLBACK_PRODUCT_IMAGE];
  }

  const sanitized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new ValidationError('Each product image must be a non-empty URL string.');
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > LIMITS.imageUrlMaxLength) {
      throw new ValidationError(
        `Each product image URL must be between 1 and ${LIMITS.imageUrlMaxLength} characters.`
      );
    }
    if (!isSafeImageUrl(trimmed)) {
      throw new ValidationError(
        'Product image URLs must use safe HTTP/HTTPS URLs or valid /images/ paths.'
      );
    }
    sanitized.push(trimmed);
  }

  return sanitized;
}

function validateStringArray(
  value: unknown,
  fieldLabel: string,
  maxCount: number,
  maxItemLength: number
): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${fieldLabel} must be an array of strings.`);
  }
  if (value.length > maxCount) {
    throw new ValidationError(`${fieldLabel} must not exceed ${maxCount} items.`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new ValidationError(`Each entry in ${fieldLabel} must be a non-empty string.`);
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxItemLength) {
      throw new ValidationError(
        `Each entry in ${fieldLabel} must be between 1 and ${maxItemLength} characters.`
      );
    }
    result.push(trimmed);
  }
  return result;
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
      error: 'Method not allowed. Use POST to save a product.',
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
        error: 'Access Denied: Guild Administrator privileges required to manage product catalogue.',
      });
    }

    // 3. Parse & Validate ALL Product Inputs Before Any Firestore Write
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
        error: 'Invalid request body. A JSON product object is required.',
      });
    }

    let validated: {
      id: string;
      name: string;
      sku: string;
      category: string;
      price: number;
      originalPrice?: number;
      weightGrams: number;
      stock: number;
      rating?: number;
      reviewsCount?: number;
      images?: string[];
      occasion?: string[];
      isFeatured?: boolean;
      isPublished?: boolean;
      makingChargePercent?: number;
      diamondCarat?: number;
      isNewArrival?: boolean;
      isBridal?: boolean;
      careInstructions?: string[];
      optionalStrings: Record<string, OptionalStringOutcome>;
    };

    try {
      const id = assertRequiredString(body.id, 'Product ID', LIMITS.idMin, LIMITS.idMax);
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
        throw new ValidationError(
          'Product ID must contain only alphanumeric characters, underscores, and hyphens.'
        );
      }

      const name = assertRequiredString(body.name, 'Product name', LIMITS.nameMin, LIMITS.nameMax);
      const sku = assertRequiredString(body.sku, 'Product SKU', 1, LIMITS.skuMax);
      const category = assertRequiredString(
        body.category,
        'Product category',
        1,
        LIMITS.categoryMax
      );

      const price = Math.round(
        assertFiniteNumber(body.price, 'Product price', 0, LIMITS.priceMax, true)
      );

      const originalPrice =
        body.originalPrice === undefined
          ? undefined
          : Math.round(
              assertFiniteNumber(body.originalPrice, 'Original price', 0, LIMITS.priceMax)
            );

      const weightGrams = assertFiniteNumber(
        body.weightGrams,
        'Product weightGrams',
        0,
        LIMITS.weightMax
      );

      const stock = assertNonNegativeInteger(body.stock, 'Product stock', LIMITS.stockMax);

      const rating =
        body.rating === undefined
          ? undefined
          : assertFiniteNumber(body.rating, 'Product rating', 0, 5);

      const reviewsCount =
        body.reviewsCount === undefined
          ? undefined
          : assertNonNegativeInteger(
              body.reviewsCount,
              'Reviews count',
              LIMITS.reviewsCountMax
            );

      const images =
        body.images === undefined ? undefined : validateProvidedImages(body.images);

      const occasion =
        body.occasion === undefined
          ? undefined
          : validateStringArray(
              body.occasion,
              'Occasion',
              LIMITS.occasionMaxCount,
              LIMITS.occasionItemMaxLength
            );

      const isFeatured =
        body.isFeatured === undefined ? undefined : assertBoolean(body.isFeatured, 'isFeatured');
      const isPublished =
        body.isPublished === undefined
          ? undefined
          : assertBoolean(body.isPublished, 'isPublished');

      const makingChargePercent =
        body.makingChargePercent === undefined
          ? undefined
          : assertFiniteNumber(body.makingChargePercent, 'makingChargePercent', 0, 100);

      const diamondCarat =
        body.diamondCarat === undefined
          ? undefined
          : assertFiniteNumber(body.diamondCarat, 'diamondCarat', 0, LIMITS.diamondCaratMax);

      const isNewArrival =
        body.isNewArrival === undefined
          ? undefined
          : assertBoolean(body.isNewArrival, 'isNewArrival');

      const isBridal =
        body.isBridal === undefined ? undefined : assertBoolean(body.isBridal, 'isBridal');

      const careInstructions =
        body.careInstructions === undefined
          ? undefined
          : validateStringArray(
              body.careInstructions,
              'careInstructions',
              LIMITS.careMaxCount,
              LIMITS.careItemMaxLength
            );

      const optionalStrings: Record<string, OptionalStringOutcome> = {
        description: parseOptionalString(body.description, 'Description', LIMITS.descriptionMax),
        material: parseOptionalString(body.material, 'Material', LIMITS.materialMax),
        purity: parseOptionalString(body.purity, 'Purity', LIMITS.purityMax),
        style: parseOptionalString(body.style, 'Style', LIMITS.styleMax),
        certification: parseOptionalString(
          body.certification,
          'Certification',
          LIMITS.certificationMax
        ),
        diamondClarity: parseOptionalString(
          body.diamondClarity,
          'diamondClarity',
          LIMITS.diamondClarityMax
        ),
        gemstone: parseOptionalString(body.gemstone, 'gemstone', LIMITS.gemstoneMax),
        dimensions: parseOptionalString(body.dimensions, 'dimensions', LIMITS.dimensionsMax),
      };

      validated = {
        id,
        name,
        sku,
        category,
        price,
        originalPrice,
        weightGrams,
        stock,
        rating,
        reviewsCount,
        images,
        occasion,
        isFeatured,
        isPublished,
        makingChargePercent,
        diamondCarat,
        isNewArrival,
        isBridal,
        careInstructions,
        optionalStrings,
      };
    } catch (validationErr) {
      if (validationErr instanceof ValidationError) {
        return res.status(400).json({
          success: false,
          error: validationErr.message,
        });
      }
      throw validationErr;
    }

    // 4. Build Allowlisted Firestore Write & Clean Response Object (Create vs Update)
    const docRef = db.collection('products').doc(validated.id);
    const existingSnap = await docRef.get();
    const isUpdate = existingSnap.exists;
    const existingData = existingSnap.data() || {};

    const nowIso = new Date().toISOString();

    const firestorePayload: Record<string, any> = {
      id: validated.id,
      name: validated.name,
      sku: validated.sku,
      category: validated.category,
      price: validated.price,
      weightGrams: validated.weightGrams,
      stock: validated.stock,
      updatedAt: nowIso,
      updatedBy: callerUid,
    };

    const responseProduct: Record<string, any> = isUpdate
      ? { ...existingData, ...firestorePayload }
      : { ...firestorePayload };

    // Apply optional non-string fields: preserve existing on update when omitted; default on create
    if (validated.originalPrice !== undefined) {
      firestorePayload.originalPrice = validated.originalPrice;
      responseProduct.originalPrice = validated.originalPrice;
    } else if (!isUpdate) {
      firestorePayload.originalPrice = validated.price;
      responseProduct.originalPrice = validated.price;
    }

    if (validated.images !== undefined) {
      firestorePayload.images = validated.images;
      responseProduct.images = validated.images;
    } else if (!isUpdate) {
      firestorePayload.images = [FALLBACK_PRODUCT_IMAGE];
      responseProduct.images = [FALLBACK_PRODUCT_IMAGE];
    }

    if (validated.occasion !== undefined) {
      firestorePayload.occasion = validated.occasion;
      responseProduct.occasion = validated.occasion;
    } else if (!isUpdate) {
      firestorePayload.occasion = ['Luxury Daily', 'Anniversary'];
      responseProduct.occasion = ['Luxury Daily', 'Anniversary'];
    }

    if (validated.isFeatured !== undefined) {
      firestorePayload.isFeatured = validated.isFeatured;
      responseProduct.isFeatured = validated.isFeatured;
    } else if (!isUpdate) {
      firestorePayload.isFeatured = true;
      responseProduct.isFeatured = true;
    }

    if (validated.isPublished !== undefined) {
      firestorePayload.isPublished = validated.isPublished;
      responseProduct.isPublished = validated.isPublished;
    } else if (!isUpdate) {
      firestorePayload.isPublished = true;
      responseProduct.isPublished = true;
    }

    if (validated.rating !== undefined) {
      firestorePayload.rating = validated.rating;
      responseProduct.rating = validated.rating;
    } else if (!isUpdate) {
      firestorePayload.rating = 5.0;
      responseProduct.rating = 5.0;
    }

    if (validated.reviewsCount !== undefined) {
      firestorePayload.reviewsCount = validated.reviewsCount;
      responseProduct.reviewsCount = validated.reviewsCount;
    } else if (!isUpdate) {
      firestorePayload.reviewsCount = 1;
      responseProduct.reviewsCount = 1;
    }

    const optionalStringDefaults: Record<string, string> = {
      description: 'Handcrafted fine jewellery from Aurelle Guild Masterworks.',
      material: 'Solid Gold',
      purity: '22K',
      style: 'Traditional Classic',
      certification: 'BIS 916 Guaranteed',
    };

    for (const [field, outcome] of Object.entries(validated.optionalStrings)) {
      if (outcome.state === 'value') {
        firestorePayload[field] = outcome.value;
        responseProduct[field] = outcome.value;
      } else if (outcome.state === 'empty') {
        // Explicitly supplied empty string: clear intentionally via FieldValue.delete()
        if (isUpdate) {
          firestorePayload[field] = FieldValue.delete();
        }
        delete responseProduct[field];
      } else if (!isUpdate && field in optionalStringDefaults) {
        // Omitted on new product creation: apply fallback default
        const defaultValue = optionalStringDefaults[field];
        firestorePayload[field] = defaultValue;
        responseProduct[field] = defaultValue;
      }
      // When outcome.state === 'omitted' && isUpdate: omit from firestorePayload to preserve existing value
    }

    if (validated.makingChargePercent !== undefined) {
      firestorePayload.makingChargePercent = validated.makingChargePercent;
      responseProduct.makingChargePercent = validated.makingChargePercent;
    }
    if (validated.diamondCarat !== undefined) {
      firestorePayload.diamondCarat = validated.diamondCarat;
      responseProduct.diamondCarat = validated.diamondCarat;
    }
    if (validated.isNewArrival !== undefined) {
      firestorePayload.isNewArrival = validated.isNewArrival;
      responseProduct.isNewArrival = validated.isNewArrival;
    }
    if (validated.isBridal !== undefined) {
      firestorePayload.isBridal = validated.isBridal;
      responseProduct.isBridal = validated.isBridal;
    }
    if (validated.careInstructions !== undefined) {
      firestorePayload.careInstructions = validated.careInstructions;
      responseProduct.careInstructions = validated.careInstructions;
    }

    // 5. Save allowlisted payload to Firestore
    await docRef.set(firestorePayload, { merge: true });

    return res.status(200).json({
      success: true,
      message: `Product "${validated.name}" saved successfully.`,
      product: responseProduct,
    });
  } catch {
    console.error('[ProductSave] Unexpected server error while saving product.');
    return res.status(500).json({
      success: false,
      error: 'Internal server error while saving product.',
    });
  }
}
