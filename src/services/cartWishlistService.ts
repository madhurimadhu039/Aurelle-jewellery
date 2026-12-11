import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import type { CartItem, Product } from '../types';
import {
  CartWishlistStore,
  clearAllCartWishlistCaches,
  getSafeItemDocId,
  getUserCartStorageKey,
  getUserWishlistStorageKey,
  GUEST_CART_STORAGE_KEY,
  GUEST_WISHLIST_STORAGE_KEY,
  isValidAuthUid,
  readStoredArray,
  sanitizeCartItem,
  sanitizeWishlistProduct,
  syncCartAndWishlistOnSignIn,
  writeStoredArray,
} from './cartWishlistSync';

function assertAuthorizedFirestoreUser(uid: string): boolean {
  return Boolean(
    isFirebaseConfigured &&
      db &&
      auth?.currentUser &&
      isValidAuthUid(uid) &&
      auth.currentUser.uid === uid
  );
}

function parseCartDoc(docId: string, data: Record<string, any> | undefined): CartItem | null {
  if (!data || !data.product) return null;
  const candidate: CartItem = {
    product: { ...(data.product as Product), id: data.product.id || docId },
    quantity: Number(data.quantity) || 1,
    selectedSize: data.selectedSize,
    engravingText: data.engravingText,
  };
  return sanitizeCartItem(candidate);
}

function parseWishlistDoc(docId: string, data: Record<string, any> | undefined): Product | null {
  if (!data) return null;
  const rawProduct: Product = data.product
    ? { ...(data.product as Product), id: data.product.id || docId }
    : ({ ...data, id: docId } as Product);
  return sanitizeWishlistProduct(rawProduct);
}

export const firestoreCartWishlistStore: CartWishlistStore = {
  async loadCart(uid: string): Promise<CartItem[]> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return [];
    const snap = await getDocs(collection(db, 'users', uid, 'cart'));
    const items: CartItem[] = [];
    snap.forEach((docSnap) => {
      const parsed = parseCartDoc(docSnap.id, docSnap.data() as Record<string, any>);
      if (parsed) items.push(parsed);
    });
    return items;
  },

  async loadWishlist(uid: string): Promise<Product[]> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return [];
    const snap = await getDocs(collection(db, 'users', uid, 'wishlist'));
    const items: Product[] = [];
    snap.forEach((docSnap) => {
      const parsed = parseWishlistDoc(docSnap.id, docSnap.data() as Record<string, any>);
      if (parsed) items.push(parsed);
    });
    return items;
  },

  async saveCartItem(uid: string, item: CartItem): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return;
    const clean = sanitizeCartItem(item);
    const docId = clean ? getSafeItemDocId(clean.product.id) : '';
    if (!clean || !docId) return;

    await setDoc(doc(db, 'users', uid, 'cart', docId), {
      ...clean,
      updatedAt: new Date().toISOString(),
    });
  },

  async deleteCartItem(uid: string, productId: string): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return;
    const docId = getSafeItemDocId(productId);
    if (!docId) return;
    await deleteDoc(doc(db, 'users', uid, 'cart', docId));
  },

  async clearCart(uid: string, existingProductIds: string[] = []): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return;
    const snap = await getDocs(collection(db, 'users', uid, 'cart'));
    const idsToDelete = new Set<string>(
      existingProductIds.map((id) => getSafeItemDocId(id)).filter(Boolean)
    );
    snap.forEach((docSnap) => {
      idsToDelete.add(docSnap.id);
    });

    if (idsToDelete.size === 0) return;

    const batch = writeBatch(db);
    idsToDelete.forEach((docId) => {
      batch.delete(doc(db!, 'users', uid, 'cart', docId));
    });
    await batch.commit();
  },

  async saveWishlistItem(uid: string, product: Product): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return;
    const clean = sanitizeWishlistProduct(product);
    const docId = clean ? getSafeItemDocId(clean.id) : '';
    if (!clean || !docId) return;

    await setDoc(doc(db, 'users', uid, 'wishlist', docId), {
      product: clean,
      updatedAt: new Date().toISOString(),
    });
  },

  async deleteWishlistItem(uid: string, productId: string): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid) || !db) return;
    const docId = getSafeItemDocId(productId);
    if (!docId) return;
    await deleteDoc(doc(db, 'users', uid, 'wishlist', docId));
  },
};

const safeLocalStorage =
  typeof localStorage !== 'undefined' ? localStorage : undefined;

export const cartWishlistService = {
  readInitialState(initialUid?: string | null): { cart: CartItem[]; wishlist: Product[] } {
    if (isValidAuthUid(initialUid)) {
      return {
        cart: readStoredArray<CartItem>(safeLocalStorage, getUserCartStorageKey(initialUid)),
        wishlist: readStoredArray<Product>(safeLocalStorage, getUserWishlistStorageKey(initialUid)),
      };
    }
    return {
      cart: readStoredArray<CartItem>(safeLocalStorage, GUEST_CART_STORAGE_KEY),
      wishlist: readStoredArray<Product>(safeLocalStorage, GUEST_WISHLIST_STORAGE_KEY),
    };
  },

  persistLocalCache(uid: string | null | undefined, cart: CartItem[], wishlist: Product[]): void {
    if (isValidAuthUid(uid)) {
      writeStoredArray(safeLocalStorage, getUserCartStorageKey(uid), cart);
      writeStoredArray(safeLocalStorage, getUserWishlistStorageKey(uid), wishlist);
    } else {
      writeStoredArray(safeLocalStorage, GUEST_CART_STORAGE_KEY, cart);
      writeStoredArray(safeLocalStorage, GUEST_WISHLIST_STORAGE_KEY, wishlist);
    }
  },

  clearCaches(uid?: string | null): void {
    clearAllCartWishlistCaches(safeLocalStorage, uid);
  },

  async syncOnSignIn(
    uid: string,
    mergeGuest: boolean
  ): Promise<{ cart: CartItem[]; wishlist: Product[] }> {
    if (!assertAuthorizedFirestoreUser(uid)) {
      return cartWishlistService.readInitialState(uid);
    }

    return syncCartAndWishlistOnSignIn({
      uid,
      mergeGuest,
      store: firestoreCartWishlistStore,
      storage: safeLocalStorage,
    });
  },

  subscribeToUserData(
    uid: string,
    callbacks: {
      onCart: (items: CartItem[]) => void;
      onWishlist: (items: Product[]) => void;
    }
  ): () => void {
    if (!assertAuthorizedFirestoreUser(uid) || !db) {
      return () => {};
    }

    const unsubCart = onSnapshot(
      collection(db, 'users', uid, 'cart'),
      (snap) => {
        if (!assertAuthorizedFirestoreUser(uid)) return;
        const items: CartItem[] = [];
        snap.forEach((docSnap) => {
          const parsed = parseCartDoc(docSnap.id, docSnap.data() as Record<string, any>);
          if (parsed) items.push(parsed);
        });
        writeStoredArray(safeLocalStorage, getUserCartStorageKey(uid), items);
        callbacks.onCart(items);
      },
      (err) => {
        console.warn('Firestore cart snapshot listener error:', err);
      }
    );

    const unsubWishlist = onSnapshot(
      collection(db, 'users', uid, 'wishlist'),
      (snap) => {
        if (!assertAuthorizedFirestoreUser(uid)) return;
        const items: Product[] = [];
        snap.forEach((docSnap) => {
          const parsed = parseWishlistDoc(docSnap.id, docSnap.data() as Record<string, any>);
          if (parsed) items.push(parsed);
        });
        writeStoredArray(safeLocalStorage, getUserWishlistStorageKey(uid), items);
        callbacks.onWishlist(items);
      },
      (err) => {
        console.warn('Firestore wishlist snapshot listener error:', err);
      }
    );

    return () => {
      unsubCart();
      unsubWishlist();
    };
  },

  async saveCartItem(uid: string, item: CartItem): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid)) return;
    await firestoreCartWishlistStore.saveCartItem(uid, item);
  },

  async deleteCartItem(uid: string, productId: string): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid)) return;
    await firestoreCartWishlistStore.deleteCartItem(uid, productId);
  },

  async clearCart(uid: string, existingProductIds: string[]): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid)) return;
    await firestoreCartWishlistStore.clearCart(uid, existingProductIds);
  },

  async saveWishlistItem(uid: string, product: Product): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid)) return;
    await firestoreCartWishlistStore.saveWishlistItem(uid, product);
  },

  async deleteWishlistItem(uid: string, productId: string): Promise<void> {
    if (!assertAuthorizedFirestoreUser(uid)) return;
    await firestoreCartWishlistStore.deleteWishlistItem(uid, productId);
  },
};
