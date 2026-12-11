import type { CartItem, Product } from '../types';

export const GUEST_CART_STORAGE_KEY = 'aurelle_cart';
export const GUEST_WISHLIST_STORAGE_KEY = 'aurelle_wishlist';
export const USER_CART_KEY_PREFIX = 'aurelle_cart_';
export const USER_WISHLIST_KEY_PREFIX = 'aurelle_wishlist_';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  length?: number;
  key?: (index: number) => string | null;
}

export interface CartWishlistStore {
  loadCart(uid: string): Promise<CartItem[]>;
  loadWishlist(uid: string): Promise<Product[]>;
  saveCartItem(uid: string, item: CartItem): Promise<void>;
  deleteCartItem(uid: string, productId: string): Promise<void>;
  clearCart(uid: string, existingProductIds: string[]): Promise<void>;
  saveWishlistItem(uid: string, product: Product): Promise<void>;
  deleteWishlistItem(uid: string, productId: string): Promise<void>;
}

export function isValidAuthUid(uid: unknown): uid is string {
  return typeof uid === 'string' && uid.trim().length > 0 && uid !== 'patron-guest-demo';
}

export function getUserCartStorageKey(uid: string): string {
  return `${USER_CART_KEY_PREFIX}${uid}`;
}

export function getUserWishlistStorageKey(uid: string): string {
  return `${USER_WISHLIST_KEY_PREFIX}${uid}`;
}

export function getSafeItemDocId(productId: unknown): string {
  if (typeof productId !== 'string') return '';
  const trimmed = productId.trim();
  if (!trimmed || trimmed.includes('/')) return '';
  return trimmed;
}

export function stripUndefinedValues<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedValues(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const cleaned: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (v !== undefined) {
        cleaned[k] = stripUndefinedValues(v);
      }
    }
    return cleaned as T;
  }
  return value;
}

export function sanitizeCartItem(item: CartItem): CartItem | null {
  if (!item || !item.product || !getSafeItemDocId(item.product.id)) {
    return null;
  }
  const qty = Number.isFinite(item.quantity) ? Math.max(1, Math.floor(item.quantity)) : 1;
  return stripUndefinedValues({
    product: { ...item.product, id: item.product.id.trim() },
    quantity: qty,
    selectedSize: typeof item.selectedSize === 'string' && item.selectedSize.trim()
      ? item.selectedSize.trim()
      : undefined,
    engravingText: typeof item.engravingText === 'string' && item.engravingText.trim()
      ? item.engravingText.trim()
      : undefined,
  });
}

export function sanitizeWishlistProduct(product: Product): Product | null {
  if (!product || !getSafeItemDocId(product.id)) {
    return null;
  }
  return stripUndefinedValues({ ...product, id: product.id.trim() });
}

export function readStoredArray<T>(storage: StorageLike | undefined, key: string): T[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeStoredArray<T>(storage: StorageLike | undefined, key: string, items: T[]): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(items));
  } catch {}
}

export function clearGuestCartWishlistStorage(storage: StorageLike | undefined): void {
  if (!storage) return;
  try {
    storage.removeItem(GUEST_CART_STORAGE_KEY);
    storage.removeItem(GUEST_WISHLIST_STORAGE_KEY);
  } catch {}
}

export function clearUserCartWishlistStorage(
  storage: StorageLike | undefined,
  uid?: string | null
): void {
  if (!storage) return;
  try {
    if (uid && uid.trim()) {
      storage.removeItem(getUserCartStorageKey(uid.trim()));
      storage.removeItem(getUserWishlistStorageKey(uid.trim()));
    }
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (
          k &&
          (k.startsWith(USER_CART_KEY_PREFIX) || k.startsWith(USER_WISHLIST_KEY_PREFIX))
        ) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        storage.removeItem(k);
      }
    }
  } catch {}
}

export function clearAllCartWishlistCaches(
  storage: StorageLike | undefined,
  uid?: string | null
): void {
  clearGuestCartWishlistStorage(storage);
  clearUserCartWishlistStorage(storage, uid);
}

/**
 * Merges guest Cart items safely with authenticated customer's Firestore Cart.
 * Deduplicates by product.id, summing quantities when the same piece exists in both.
 */
export function mergeCartItems(remoteCart: CartItem[], guestCart: CartItem[]): {
  merged: CartItem[];
  itemsToPersist: CartItem[];
} {
  const map = new Map<string, CartItem>();

  for (const r of remoteCart) {
    const clean = sanitizeCartItem(r);
    if (clean) {
      map.set(clean.product.id, clean);
    }
  }

  const itemsToPersist: CartItem[] = [];
  for (const g of guestCart) {
    const cleanGuest = sanitizeCartItem(g);
    if (!cleanGuest) continue;

    const existing = map.get(cleanGuest.product.id);
    if (existing) {
      const combined: CartItem = stripUndefinedValues({
        product: existing.product,
        quantity: existing.quantity + cleanGuest.quantity,
        selectedSize: cleanGuest.selectedSize || existing.selectedSize,
        engravingText: cleanGuest.engravingText || existing.engravingText,
      });
      map.set(cleanGuest.product.id, combined);
      itemsToPersist.push(combined);
    } else {
      map.set(cleanGuest.product.id, cleanGuest);
      itemsToPersist.push(cleanGuest);
    }
  }

  return {
    merged: Array.from(map.values()),
    itemsToPersist,
  };
}

/**
 * Merges guest Wishlist items safely with authenticated customer's Firestore Wishlist.
 * Deduplicates by product.id, keeping remote entries and adding missing guest items.
 */
export function mergeWishlistItems(remoteWishlist: Product[], guestWishlist: Product[]): {
  merged: Product[];
  itemsToPersist: Product[];
} {
  const map = new Map<string, Product>();

  for (const r of remoteWishlist) {
    const clean = sanitizeWishlistProduct(r);
    if (clean) {
      map.set(clean.id, clean);
    }
  }

  const itemsToPersist: Product[] = [];
  for (const g of guestWishlist) {
    const cleanGuest = sanitizeWishlistProduct(g);
    if (!cleanGuest) continue;
    if (!map.has(cleanGuest.id)) {
      map.set(cleanGuest.id, cleanGuest);
      itemsToPersist.push(cleanGuest);
    }
  }

  return {
    merged: Array.from(map.values()),
    itemsToPersist,
  };
}

/**
 * Loads an authenticated customer's Firestore cart & wishlist, merges unauthenticated
 * guest localStorage items only when mergeGuest === true, persists newly merged items
 * under /users/{uid}/cart and /users/{uid}/wishlist, clears guest storage to prevent
 * cross-account leakage, and updates UID-scoped local cache.
 */
export async function syncCartAndWishlistOnSignIn(options: {
  uid: string;
  mergeGuest: boolean;
  store: CartWishlistStore;
  storage?: StorageLike;
}): Promise<{ cart: CartItem[]; wishlist: Product[] }> {
  const { uid, mergeGuest, store, storage } = options;

  if (!isValidAuthUid(uid)) {
    return { cart: [], wishlist: [] };
  }

  const guestCart = mergeGuest
    ? readStoredArray<CartItem>(storage, GUEST_CART_STORAGE_KEY)
    : [];
  const guestWishlist = mergeGuest
    ? readStoredArray<Product>(storage, GUEST_WISHLIST_STORAGE_KEY)
    : [];

  if (!mergeGuest) {
    // Discard stale guest data immediately on account switch without touching Firestore
    clearGuestCartWishlistStorage(storage);
  }

  const [remoteCart, remoteWishlist] = await Promise.all([
    store.loadCart(uid),
    store.loadWishlist(uid),
  ]);

  const { merged: mergedCart, itemsToPersist: cartToPersist } = mergeCartItems(
    remoteCart,
    guestCart
  );
  const { merged: mergedWishlist, itemsToPersist: wishlistToPersist } = mergeWishlistItems(
    remoteWishlist,
    guestWishlist
  );

  await Promise.all([
    ...cartToPersist.map((item) => store.saveCartItem(uid, item)),
    ...wishlistToPersist.map((product) => store.saveWishlistItem(uid, product)),
  ]);

  if (mergeGuest) {
    // Clear guest storage only after all merged Firestore writes succeed so failures can retry safely
    clearGuestCartWishlistStorage(storage);
  }

  writeStoredArray(storage, getUserCartStorageKey(uid), mergedCart);
  writeStoredArray(storage, getUserWishlistStorageKey(uid), mergedWishlist);

  return {
    cart: mergedCart,
    wishlist: mergedWishlist,
  };
}

export interface AuthSyncSessionState {
  prevAuthUid: string | null;
  syncedUid: string | null;
  syncSequence: number;
  unsubscribe: (() => void) | null;
}

export function createInitialAuthSyncState(): AuthSyncSessionState {
  return {
    prevAuthUid: null,
    syncedUid: null,
    syncSequence: 0,
    unsubscribe: null,
  };
}

/**
 * Coordinates auth-driven Cart/Wishlist synchronization across logins, account switches,
 * logouts, failures, and React StrictMode cleanup cycles without marking a UID synced
 * until syncOnSignIn actually completes.
 */
export function startAuthSyncEffect(params: {
  state: AuthSyncSessionState;
  activeUid: string | null;
  isFirebaseConfigured: boolean;
  readOfflineState: (uid: string) => { cart: CartItem[]; wishlist: Product[] };
  syncOnSignIn: (
    uid: string,
    mergeGuest: boolean
  ) => Promise<{ cart: CartItem[]; wishlist: Product[] }>;
  subscribeToUserData: (
    uid: string,
    handlers: {
      onCart: (cart: CartItem[]) => void;
      onWishlist: (wishlist: Product[]) => void;
    }
  ) => () => void;
  clearCaches: (uid?: string | null) => void;
  applyCart: (cart: CartItem[]) => void;
  applyWishlist: (wishlist: Product[]) => void;
  onError?: (err: unknown) => void;
}): () => void {
  const {
    state,
    activeUid,
    isFirebaseConfigured,
    readOfflineState,
    syncOnSignIn,
    subscribeToUserData,
    clearCaches,
    applyCart,
    applyWishlist,
    onError,
  } = params;

  const cleanupCurrentSubscription = () => {
    if (state.unsubscribe) {
      state.unsubscribe();
      state.unsubscribe = null;
    }
  };

  if (!activeUid) {
    state.syncSequence += 1;
    cleanupCurrentSubscription();
    if (state.prevAuthUid || state.syncedUid) {
      clearCaches(state.prevAuthUid ?? state.syncedUid);
      state.prevAuthUid = null;
      state.syncedUid = null;
      applyCart([]);
      applyWishlist([]);
    }
    return () => {};
  }

  const previousUid = state.prevAuthUid;
  const isAccountSwitch = Boolean(previousUid && previousUid !== activeUid);

  if (isAccountSwitch) {
    cleanupCurrentSubscription();
    clearCaches(previousUid);
    state.syncedUid = null;
    applyCart([]);
    applyWishlist([]);
  }

  state.prevAuthUid = activeUid;

  if (!isFirebaseConfigured) {
    const nextState = readOfflineState(activeUid);
    applyCart(nextState.cart);
    applyWishlist(nextState.wishlist);
    return () => {};
  }

  if (state.syncedUid === activeUid && state.unsubscribe) {
    return () => {};
  }

  cleanupCurrentSubscription();
  state.syncSequence += 1;
  const currentSeq = state.syncSequence;
  let cancelled = false;
  let localUnsubscribe: (() => void) | null = null;

  const shouldMergeGuest = !isAccountSwitch;

  syncOnSignIn(activeUid, shouldMergeGuest)
    .then(({ cart: syncedCart, wishlist: syncedWishlist }) => {
      if (cancelled || state.syncSequence !== currentSeq || state.prevAuthUid !== activeUid) {
        return;
      }

      // Mark synced only after sign-in merge completes cleanly so cancelled runs can retry
      state.syncedUid = activeUid;
      applyCart(syncedCart);
      applyWishlist(syncedWishlist);

      cleanupCurrentSubscription();
      localUnsubscribe = subscribeToUserData(activeUid, {
        onCart: (remoteCart) => {
          if (cancelled || state.syncSequence !== currentSeq || state.prevAuthUid !== activeUid) {
            return;
          }
          applyCart(remoteCart);
        },
        onWishlist: (remoteWishlist) => {
          if (cancelled || state.syncSequence !== currentSeq || state.prevAuthUid !== activeUid) {
            return;
          }
          applyWishlist(remoteWishlist);
        },
      });
      state.unsubscribe = localUnsubscribe;
    })
    .catch((err) => {
      if (cancelled || state.syncSequence !== currentSeq) {
        return;
      }
      if (onError) {
        onError(err);
      }
    });

  return () => {
    cancelled = true;
    if (state.syncSequence === currentSeq) {
      state.syncSequence += 1;
    }
    if (localUnsubscribe) {
      localUnsubscribe();
      if (state.unsubscribe === localUnsubscribe) {
        state.unsubscribe = null;
      }
      localUnsubscribe = null;
    }
  };
}
