import { 
  collection, 
  getDocs, 
  query,
  where,
} from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { authService } from './authService';
import { Product } from '../types';
import { MOCK_PRODUCTS } from '../data/mockData';

const PRODUCTS_STORAGE_KEY = 'aurelle_products_db_v7';
const PRODUCTS_SYNCED_KEY = 'aurelle_products_firestore_synced';

type ProductListener = (products: Product[]) => void;
const listeners: Set<ProductListener> = new Set();
let latestFetchSequence = 0;
let hasSyncedFirestoreInSession = false;
let inMemoryProductsCache: Product[] | null = null;

function isValidProductId(id: unknown): id is string {
  if (typeof id !== 'string') {
    return false;
  }
  const trimmed = id.trim();
  return trimmed.length > 0 && !trimmed.includes('/');
}

function getDemoProducts(): Product[] {
  return MOCK_PRODUCTS.map((product) => ({
    ...product,
    isPublished: true,
  }));
}

function isFirestoreSynced(): boolean {
  if (hasSyncedFirestoreInSession) {
    return true;
  }
  try {
    return localStorage.getItem(PRODUCTS_SYNCED_KEY) === 'true';
  } catch {
    return false;
  }
}

function notifyListeners(products: Product[]) {
  listeners.forEach((listener) => {
    try {
      listener(products);
    } catch (e) {
      console.error('Error notifying product listener:', e);
    }
  });
}

export const productService = {
  subscribe(listener: ProductListener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  getAll(includeUnpublished = false): Product[] {
    const synced = isFirestoreSynced();
    let products: Product[] = [];

    if (inMemoryProductsCache !== null) {
      products = [...inMemoryProductsCache];
    } else {
      let stored: string | null = null;
      try {
        stored = localStorage.getItem(PRODUCTS_STORAGE_KEY);
      } catch (e) {
        console.warn('Could not read products from storage', e);
      }

      let hasValidStoredCache = false;
      if (stored) {
        try {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed)) {
            products = parsed;
            hasValidStoredCache = true;
          }
        } catch (e) {
          console.error('Error reading stored products', e);
        }
      }

      // Seed demo products ONLY when Firestore has never synced and no valid cache exists
      if (!hasValidStoredCache && !synced) {
        products = getDemoProducts();
        try {
          localStorage.setItem(PRODUCTS_STORAGE_KEY, JSON.stringify(products));
        } catch (e) {
          console.warn('Could not initialize demo products in storage', e);
        }
      }
    }

    if (!includeUnpublished) {
      return products.filter((p) => p.isPublished === true && isValidProductId(p?.id));
    }

    return products.filter((p) => isValidProductId(p?.id));
  },

  getById(id: string, includeUnpublished = false): Product | undefined {
    const products = productService.getAll(includeUnpublished);
    return products.find((p) => p.id === id);
  },

  /**
   * Fetch live products from Firebase Firestore.
   * Public/customer calls query only products where isPublished == true.
   * Admin calls (includeUnpublished === true) verify admin status first before querying all products.
   */
  async fetchFromFirestore(includeUnpublished = false): Promise<Product[]> {
    const currentFetchSequence = ++latestFetchSequence;
    const isVerifiedAdmin = includeUnpublished
      ? await authService.checkIsAdmin(auth?.currentUser)
      : false;

    if (currentFetchSequence !== latestFetchSequence) {
      return [];
    }

    if (isFirebaseConfigured && db) {
      try {
        const productsRef = collection(db, 'products');
        const targetQuery = isVerifiedAdmin
          ? productsRef
          : query(productsRef, where('isPublished', '==', true));

        const querySnapshot = await getDocs(targetQuery);

        if (currentFetchSequence !== latestFetchSequence) {
          return [];
        }

        const remoteProducts: Product[] = [];
        querySnapshot.forEach((docSnap) => {
          const rawData = docSnap.data() as any;
          // Do not treat a missing isPublished field in Firestore as published
          const isDocPublished = rawData?.isPublished === true;
          if (!isVerifiedAdmin && !isDocPublished) {
            return;
          }
          remoteProducts.push({
            ...rawData,
            id: docSnap.id,
            isPublished: isDocPublished,
          });
        });

        // Record in-memory sync state and products cache even if localStorage persistence fails
        hasSyncedFirestoreInSession = true;
        inMemoryProductsCache = remoteProducts;

        // Write product cache first; only mark Firestore synchronized in storage if cache write succeeds
        try {
          localStorage.setItem(PRODUCTS_STORAGE_KEY, JSON.stringify(remoteProducts));
          localStorage.setItem(PRODUCTS_SYNCED_KEY, 'true');
        } catch (storageErr) {
          console.warn('Could not persist synced products to localStorage:', storageErr);
        }
        notifyListeners(remoteProducts);
        return remoteProducts;
      } catch (err) {
        console.warn('Firestore products fetch error, using local cached catalog:', err);
      }
    }

    if (currentFetchSequence !== latestFetchSequence) {
      return [];
    }

    if (isVerifiedAdmin) {
      const adminCached = productService.getAll(true);
      notifyListeners(adminCached);
      return adminCached;
    }

    // For non-admin/public fallback (error or offline), scrub any unpublished drafts
    const publishedOnly = productService.getAll(false);
    if (inMemoryProductsCache !== null) {
      inMemoryProductsCache = publishedOnly;
    }
    try {
      localStorage.setItem(PRODUCTS_STORAGE_KEY, JSON.stringify(publishedOnly));
    } catch (storageErr) {
      console.warn('Could not scrub unpublished products in localStorage:', storageErr);
    }
    notifyListeners(publishedOnly);
    return publishedOnly;
  },

  /**
   * Save (create or update) product in Firebase & Local Cache
   * Routes securely through /api/admin/products/save with verified Firebase ID token.
   * Requires live Firebase configuration and a signed-in user; never mutates local cache on failure.
   */
  async saveProduct(product: Product): Promise<Product> {
    if (!isFirebaseConfigured || !auth?.currentUser) {
      throw new Error('Authentication required: Please sign in as a verified administrator to save products.');
    }

    const requestPayload: Product = {
      ...product,
      isPublished: product.isPublished !== false,
    };

    const idToken = await auth.currentUser.getIdToken();
    const response = await fetch('/api/admin/products/save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      cache: 'no-store',
      body: JSON.stringify(requestPayload),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success || !data.product) {
      throw new Error(data.error || 'Failed to save product on server.');
    }

    // Use the server-returned allowlisted product so server-deleted fields are not retained locally
    const savedProduct: Product = data.product as Product;

    // Update local cache only after confirmed server save
    const current = productService.getAll(true);
    const existingIndex = current.findIndex((p) => p.id === savedProduct.id);
    if (existingIndex >= 0) {
      current[existingIndex] = savedProduct;
    } else {
      current.unshift(savedProduct);
    }

    inMemoryProductsCache = current;
    try {
      localStorage.setItem(PRODUCTS_STORAGE_KEY, JSON.stringify(current));
    } catch (storageErr) {
      console.warn('Could not persist saved product to localStorage:', storageErr);
    }
    notifyListeners(current);
    return savedProduct;
  },

  /**
   * Toggle product publication status (publish / unpublish)
   */
  async togglePublish(id: string): Promise<Product | undefined> {
    const isAdmin = await authService.checkIsAdmin(auth?.currentUser);
    if (!isAdmin) {
      throw new Error('Access Denied: Administrator privileges required to update product visibility.');
    }

    const product = productService.getById(id, true);
    if (!product) return undefined;

    const updated: Product = {
      ...product,
      isPublished: !product.isPublished,
    };

    return productService.saveProduct(updated);
  },

  /**
   * Client-side stock deduction is disabled.
   * Inventory is deducted atomically inside the server-side /api/orders/create transaction.
   */
  async deductStock(_productId: string, _quantity: number): Promise<Product | undefined> {
    throw new Error('Client-side stock deduction is disabled. Order stock is deducted securely via /api/orders/create.');
  },

  /**
   * Delete product from Firebase & Local Cache
   * Routes securely through /api/admin/products/delete with verified Firebase ID token.
   * Requires live Firebase configuration and a signed-in user; never deletes locally on failure.
   */
  async deleteProduct(id: string): Promise<void> {
    if (!isFirebaseConfigured || !auth?.currentUser) {
      throw new Error('Authentication required: Please sign in as a verified administrator to delete products.');
    }

    const idToken = await auth.currentUser.getIdToken();
    const response = await fetch('/api/admin/products/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      cache: 'no-store',
      body: JSON.stringify({ id }),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      throw new Error(data.error || 'Failed to delete product on server.');
    }

    const current = productService.getAll(true).filter((p) => p.id !== id);
    inMemoryProductsCache = current;
    try {
      localStorage.setItem(PRODUCTS_STORAGE_KEY, JSON.stringify(current));
    } catch (storageErr) {
      console.warn('Could not persist product deletion to localStorage:', storageErr);
    }
    notifyListeners(current);
  },

  filterProducts(filters: {
    category?: string;
    searchQuery?: string;
    minPrice?: number;
    maxPrice?: number;
    purity?: string;
    metalType?: string;
    style?: string;
    sortBy?: 'price-asc' | 'price-desc' | 'newest' | 'rating';
  }): Product[] {
    let result = productService.getAll(false);

    if (filters.category && filters.category !== 'All' && filters.category !== 'All Jewellery') {
      const cat = filters.category.trim();
      const catLower = cat.toLowerCase();

      if (cat === 'New Arrivals') {
        result = result.filter((p) => p.isNewArrival);
      } else if (catLower === 'wedding' || cat === 'Bridal Jewellery') {
        // Distinct heavy royal bridal wedding ornaments only
        result = result.filter(
          (p) =>
            p.category === 'Bridal Jewellery' ||
            p.isBridal === true ||
            p.name.toLowerCase().includes('bridal') ||
            p.name.toLowerCase().includes('rani haar') ||
            p.name.toLowerCase().includes('kamarbandh') ||
            p.name.toLowerCase().includes('matha patti')
        );
      } else if (catLower === 'gold') {
        // Pure traditional solid gold creations (necklaces, chains, bangles, bracelets, rings, bullion)
        // Strictly exclude bridal sets and any diamond/white gold items
        result = result.filter(
          (p) =>
            p.category !== 'Bridal Jewellery' &&
            !p.isBridal &&
            (p.purity === '24K' || p.purity === '22K') &&
            (p.material.toLowerCase().includes('solid') || p.material.toLowerCase().includes('gold') || p.material.toLowerCase().includes('bullion')) &&
            !p.name.toLowerCase().includes('solitaire') &&
            !p.name.toLowerCase().includes('diamond') &&
            !p.material.toLowerCase().includes('diamond') &&
            !p.material.toLowerCase().includes('white gold') &&
            (!p.diamondCarat || p.diamondCarat === 0)
        );
      } else if (catLower === 'diamonds' || catLower === 'diamond') {
        // Distinct certified natural diamond & solitaire creations (necklaces, pendants, earrings, rings, bracelets)
        // Strictly exclude pure gold and bridal sets
        result = result.filter(
          (p) =>
            p.category !== 'Bridal Jewellery' &&
            !p.isBridal &&
            ((p.diamondCarat && p.diamondCarat > 0) ||
              p.material.toLowerCase().includes('diamond') ||
              p.name.toLowerCase().includes('diamond') ||
              p.name.toLowerCase().includes('solitaire'))
        );
      } else if (catLower === 'daily wear' || catLower === 'dailywear') {
        // Lightweight everyday luxury (under 10g and under ₹90,000)
        result = result.filter(
          (p) =>
            !p.isBridal &&
            p.category !== 'Bridal Jewellery' &&
            (p.weightGrams && p.weightGrams <= 10) &&
            p.price <= 90000 &&
            (p.occasion && p.occasion.some((occ) => /daily|everyday|office/i.test(occ)))
        );
      } else if (catLower === 'earrings') {
        // Earrings only
        result = result.filter(
          (p) =>
            p.category === 'Earrings' ||
            p.name.toLowerCase().includes('earring') ||
            p.name.toLowerCase().includes('chandbali') ||
            p.name.toLowerCase().includes('stud') ||
            p.name.toLowerCase().includes('jhumka')
        );
      } else if (catLower === 'under ₹50k' || catLower === 'under 50k' || catLower.includes('50k')) {
        // Only products whose actual prices are below ₹50,000
        result = result.filter((p) => p.price < 50000 && isValidProductId(p?.id));
      } else {
        result = result.filter((p) => p.category.toLowerCase().includes(catLower));
      }
    }

    if (filters.searchQuery) {
      const q = filters.searchQuery.toLowerCase();
      result = result.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.description.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q) ||
          p.material.toLowerCase().includes(q)
      );
    }

    if (filters.minPrice !== undefined && filters.minPrice > 0) {
      result = result.filter((p) => p.price >= filters.minPrice!);
    }

    if (filters.maxPrice !== undefined && filters.maxPrice > 0) {
      result = result.filter((p) => p.price <= filters.maxPrice!);
    }

    if (filters.purity && filters.purity !== 'All') {
      result = result.filter((p) => p.purity === filters.purity);
    }

    if (filters.style && filters.style !== 'All') {
      result = result.filter((p) => p.style.toLowerCase().includes(filters.style!.toLowerCase()));
    }

    if (filters.sortBy) {
      if (filters.sortBy === 'price-asc') {
        result.sort((a, b) => a.price - b.price);
      } else if (filters.sortBy === 'price-desc') {
        result.sort((a, b) => b.price - a.price);
      } else if (filters.sortBy === 'rating') {
        result.sort((a, b) => b.rating - a.rating);
      } else if (filters.sortBy === 'newest') {
        result.sort((a, b) => (b.isNewArrival ? 1 : 0) - (a.isNewArrival ? 1 : 0));
      }
    }

    return result;
  },
};
