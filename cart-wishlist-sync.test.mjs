// cart-wishlist-sync.test.mjs
// Standalone in-memory unit & security tests for Firestore Cart & Wishlist sync:
//   - Guest localStorage persistence
//   - Guest-to-signed-in customer merge into /users/{uid}/cart and /users/{uid}/wishlist
//   - Cross-device restoration from Firestore
//   - Customer UID isolation and Firestore ownership rule enforcement
//   - Logout and account-switching cache cleanup
//
// ZERO database writes, ZERO network requests, synthetic test data only.

import fs from 'node:fs';
import {
  clearAllCartWishlistCaches,
  createInitialAuthSyncState,
  getSafeItemDocId,
  getUserCartStorageKey,
  getUserWishlistStorageKey,
  GUEST_CART_STORAGE_KEY,
  GUEST_WISHLIST_STORAGE_KEY,
  isValidAuthUid,
  mergeCartItems,
  mergeWishlistItems,
  readStoredArray,
  sanitizeCartItem,
  startAuthSyncEffect,
  syncCartAndWishlistOnSignIn,
  writeStoredArray,
} from './src/services/cartWishlistSync.ts';

function createMemoryStorage() {
  const data = new Map();
  return {
    get length() {
      return data.size;
    },
    key(index) {
      return Array.from(data.keys())[index] ?? null;
    },
    getItem(k) {
      return data.has(k) ? data.get(k) : null;
    },
    setItem(k, v) {
      data.set(k, String(v));
    },
    removeItem(k) {
      data.delete(k);
    },
    _dumpKeys() {
      return Array.from(data.keys());
    },
  };
}

function makeProduct(id, overrides = {}) {
  return {
    id,
    name: `Test Piece ${id}`,
    sku: `SKU-${id}`,
    category: 'Rings',
    description: 'Test handcrafted piece',
    price: 55000,
    images: ['/images/test.jpg'],
    material: '22K Gold',
    purity: '22K',
    weightGrams: 5.5,
    stock: 4,
    style: 'Classic',
    occasion: ['Daily'],
    rating: 5,
    reviewsCount: 1,
    isPublished: true,
    ...overrides,
  };
}

/**
 * In-memory Firestore store enforcing firestore.rules:
 * match /users/{userId}/cart/{itemId} { allow read, write: if isOwner(userId); }
 * match /users/{userId}/wishlist/{itemId} { allow read, write: if isOwner(userId); }
 */
function createRuleEnforcedFirestoreMock(getCallerUid) {
  const db = new Map(); // userId -> { cart: Map, wishlist: Map }

  const ensureUser = (uid) => {
    if (!db.has(uid)) {
      db.set(uid, { cart: new Map(), wishlist: new Map() });
    }
    return db.get(uid);
  };

  const assertOwner = (targetUid) => {
    const callerUid = getCallerUid();
    if (!callerUid || callerUid === 'patron-guest-demo' || callerUid !== targetUid) {
      const err = new Error('PERMISSION_DENIED: Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    }
  };

  return {
    seedUser(uid, { cart = [], wishlist = [] }) {
      const u = ensureUser(uid);
      for (const c of cart) u.cart.set(c.product.id, structuredClone(c));
      for (const w of wishlist) u.wishlist.set(w.id, structuredClone(w));
    },
    store: {
      async loadCart(uid) {
        assertOwner(uid);
        return Array.from(ensureUser(uid).cart.values()).map((x) => structuredClone(x));
      },
      async loadWishlist(uid) {
        assertOwner(uid);
        return Array.from(ensureUser(uid).wishlist.values()).map((x) => structuredClone(x));
      },
      async saveCartItem(uid, item) {
        assertOwner(uid);
        ensureUser(uid).cart.set(item.product.id, structuredClone(item));
      },
      async deleteCartItem(uid, productId) {
        assertOwner(uid);
        ensureUser(uid).cart.delete(productId);
      },
      async clearCart(uid, existingIds = []) {
        assertOwner(uid);
        const cartMap = ensureUser(uid).cart;
        for (const id of existingIds) cartMap.delete(id);
        cartMap.clear();
      },
      async saveWishlistItem(uid, product) {
        assertOwner(uid);
        ensureUser(uid).wishlist.set(product.id, structuredClone(product));
      },
      async deleteWishlistItem(uid, productId) {
        assertOwner(uid);
        ensureUser(uid).wishlist.delete(productId);
      },
    },
  };
}

async function runTests() {
  console.log('======================================================================');
  console.log('       Aurelle Jewellery — Cart & Wishlist Sync Security Tests        ');
  console.log('======================================================================\n');

  let passed = 0;
  let failed = 0;
  const assert = (cond, label, details = '') => {
    if (cond) {
      passed++;
      console.log(`  [PASS] ${label}${details ? `\n         ${details}` : ''}`);
    } else {
      failed++;
      console.error(`  [FAIL] ${label}${details ? `\n         ${details}` : ''}`);
    }
  };

  let callerUid = null;
  const firestoreMock = createRuleEnforcedFirestoreMock(() => callerUid);

  const p1 = makeProduct('prod-1', { price: 65000 });
  const p2 = makeProduct('prod-2', { price: 85000 });
  const p3 = makeProduct('prod-3', { price: 120000 });
  const pB = makeProduct('prod-b-only', { price: 99000 });

  firestoreMock.seedUser('uid-cust-a', {
    cart: [{ product: p1, quantity: 1, selectedSize: '14' }],
    wishlist: [p1, p3],
  });
  firestoreMock.seedUser('uid-cust-b', {
    cart: [{ product: pB, quantity: 2 }],
    wishlist: [pB],
  });

  // 1. Guest localStorage persistence works without touching Firestore
  {
    const storage = createMemoryStorage();
    writeStoredArray(storage, GUEST_CART_STORAGE_KEY, [
      { product: p1, quantity: 2 },
      { product: p2, quantity: 1 },
    ]);
    writeStoredArray(storage, GUEST_WISHLIST_STORAGE_KEY, [p1, p2]);

    const guestCart = readStoredArray(storage, GUEST_CART_STORAGE_KEY);
    const guestWish = readStoredArray(storage, GUEST_WISHLIST_STORAGE_KEY);
    assert(
      guestCart.length === 2 && guestWish.length === 2,
      'Guest localStorage persists Cart & Wishlist independently without Firestore'
    );
  }

  // 2. Guest -> Sign-in merges localStorage into customer's own Firestore & clears guest cache
  {
    const storage = createMemoryStorage();
    writeStoredArray(storage, GUEST_CART_STORAGE_KEY, [
      { product: p1, quantity: 2, engravingText: 'Forever' },
      { product: p2, quantity: 1 },
    ]);
    writeStoredArray(storage, GUEST_WISHLIST_STORAGE_KEY, [p1, p2]);

    callerUid = 'uid-cust-a';
    const result = await syncCartAndWishlistOnSignIn({
      uid: 'uid-cust-a',
      mergeGuest: true,
      store: firestoreMock.store,
      storage,
    });

    const remoteCartAfter = await firestoreMock.store.loadCart('uid-cust-a');
    const remoteWishAfter = await firestoreMock.store.loadWishlist('uid-cust-a');
    const p1Merged = remoteCartAfter.find((i) => i.product.id === 'prod-1');
    const p2Merged = remoteCartAfter.find((i) => i.product.id === 'prod-2');

    assert(
      result.cart.length === 2 &&
        p1Merged?.quantity === 3 &&
        p1Merged?.selectedSize === '14' &&
        p1Merged?.engravingText === 'Forever' &&
        p2Merged?.quantity === 1 &&
        remoteWishAfter.map((w) => w.id).sort().join(',') === 'prod-1,prod-2,prod-3' &&
        storage.getItem(GUEST_CART_STORAGE_KEY) === null &&
        storage.getItem(GUEST_WISHLIST_STORAGE_KEY) === null &&
        readStoredArray(storage, getUserCartStorageKey('uid-cust-a')).length === 2,
      'Guest sign-in merges Cart (summed qty, deduplicated) & Wishlist into /users/{uid}/ and clears guest cache'
    );
  }

  // 3. Cross-device persistence: new device with empty localStorage loads Customer A's Firestore data
  {
    const freshDeviceStorage = createMemoryStorage();
    callerUid = 'uid-cust-a';
    const reloaded = await syncCartAndWishlistOnSignIn({
      uid: 'uid-cust-a',
      mergeGuest: true,
      store: firestoreMock.store,
      storage: freshDeviceStorage,
    });

    assert(
      reloaded.cart.length === 2 &&
        reloaded.cart.find((i) => i.product.id === 'prod-1')?.quantity === 3 &&
        reloaded.wishlist.length === 3,
      'Signing in on a fresh device restores Customer A Cart & Wishlist from Firestore'
    );
  }

  // 4. Customer isolation: Customer A cannot read or write Customer B's /users/{uid}/cart or wishlist
  {
    callerUid = 'uid-cust-a';
    let cartReadBlocked = false;
    let cartWriteBlocked = false;
    let wishReadBlocked = false;
    let wishWriteBlocked = false;

    try {
      await firestoreMock.store.loadCart('uid-cust-b');
    } catch (e) {
      cartReadBlocked = e.code === 'permission-denied';
    }
    try {
      await firestoreMock.store.saveCartItem('uid-cust-b', { product: p1, quantity: 1 });
    } catch (e) {
      cartWriteBlocked = e.code === 'permission-denied';
    }
    try {
      await firestoreMock.store.loadWishlist('uid-cust-b');
    } catch (e) {
      wishReadBlocked = e.code === 'permission-denied';
    }
    try {
      await firestoreMock.store.saveWishlistItem('uid-cust-b', p1);
    } catch (e) {
      wishWriteBlocked = e.code === 'permission-denied';
    }

    assert(
      cartReadBlocked && cartWriteBlocked && wishReadBlocked && wishWriteBlocked,
      'Customer A blocked from reading or modifying Customer B Cart & Wishlist (permission-denied)'
    );
  }

  // 5. Unauthenticated / guest-demo UID rejected from Firestore sync
  {
    callerUid = null;
    const storage = createMemoryStorage();
    const guestResult = await syncCartAndWishlistOnSignIn({
      uid: 'patron-guest-demo',
      mergeGuest: true,
      store: firestoreMock.store,
      storage,
    });

    let unauthBlocked = false;
    try {
      await firestoreMock.store.loadCart('uid-cust-a');
    } catch (e) {
      unauthBlocked = e.code === 'permission-denied';
    }

    assert(
      !isValidAuthUid('patron-guest-demo') &&
        guestResult.cart.length === 0 &&
        guestResult.wishlist.length === 0 &&
        unauthBlocked,
      'Unauthenticated / patron-guest-demo sessions cannot access Firestore user subcollections'
    );
  }

  // 6. Logout and account switching clear previous user's caches and never leak into Customer B
  {
    const sharedBrowserStorage = createMemoryStorage();
    writeStoredArray(sharedBrowserStorage, getUserCartStorageKey('uid-cust-a'), [{ product: p1, quantity: 3 }]);
    writeStoredArray(sharedBrowserStorage, getUserWishlistStorageKey('uid-cust-a'), [p1, p3]);
    writeStoredArray(sharedBrowserStorage, GUEST_CART_STORAGE_KEY, [{ product: p2, quantity: 1 }]);
    writeStoredArray(sharedBrowserStorage, GUEST_WISHLIST_STORAGE_KEY, [p2]);

    // Logout clears both UID-scoped and guest caches
    clearAllCartWishlistCaches(sharedBrowserStorage, 'uid-cust-a');
    const keysAfterLogout = sharedBrowserStorage._dumpKeys();

    // Direct switch A -> B (mergeGuest: false) ignores any guest storage and loads only B
    writeStoredArray(sharedBrowserStorage, GUEST_CART_STORAGE_KEY, [{ product: p1, quantity: 9 }]);
    callerUid = 'uid-cust-b';
    const bState = await syncCartAndWishlistOnSignIn({
      uid: 'uid-cust-b',
      mergeGuest: false,
      store: firestoreMock.store,
      storage: sharedBrowserStorage,
    });

    assert(
      keysAfterLogout.length === 0 &&
        bState.cart.length === 1 &&
        bState.cart[0].product.id === 'prod-b-only' &&
        bState.wishlist.length === 1 &&
        bState.wishlist[0].id === 'prod-b-only' &&
        sharedBrowserStorage.getItem(GUEST_CART_STORAGE_KEY) === null,
      'Logout clears all caches; account switch A -> B never merges A or stale guest items into Customer B'
    );
  }

  // 7. Input sanitization & path-traversal doc ID protection + undefined removal
  {
    const badCart = sanitizeCartItem({ product: makeProduct('bad/id'), quantity: 2 });
    const zeroQty = sanitizeCartItem({
      product: makeProduct('prod-clean', { dimensions: undefined }),
      quantity: 0,
      selectedSize: undefined,
    });
    const mergedEmpty = mergeCartItems([], []);
    const mergedWishEmpty = mergeWishlistItems([], []);

    assert(
      badCart === null &&
        getSafeItemDocId('../evil') === '' &&
        zeroQty !== null &&
        zeroQty.quantity === 1 &&
        !('selectedSize' in zeroQty) &&
        !('dimensions' in zeroQty.product) &&
        mergedEmpty.merged.length === 0 &&
        mergedWishEmpty.merged.length === 0,
      'Sanitization rejects slash IDs, normalizes quantity >= 1, and strips undefined values for Firestore'
    );
  }

  // 8. Verify firestore.rules ownership clauses and service auth guard exist
  {
    const rulesText = fs.readFileSync('./firestore.rules', 'utf8');
    const serviceText = fs.readFileSync('./src/services/cartWishlistService.ts', 'utf8');
    const hasCartRule =
      rulesText.includes('match /users/{userId}/cart/{itemId}') &&
      rulesText.includes('allow read, write: if isOwner(userId);');
    const hasWishlistRule =
      rulesText.includes('match /users/{userId}/wishlist/{itemId}');
    const hasClientUidGuard =
      serviceText.includes('auth.currentUser.uid === uid') &&
      serviceText.includes("collection(db, 'users', uid, 'cart')") &&
      serviceText.includes("collection(db, 'users', uid, 'wishlist')");

    assert(
      hasCartRule && hasWishlistRule && hasClientUidGuard,
      'firestore.rules enforces isOwner(userId) on /users/{userId}/cart & wishlist and service enforces UID match'
    );
  }

  // 9. Cancelled in-flight sync (e.g. React StrictMode double-invoke) retries safely without duplicate subscriptions or cross-account leakage
  {
    const strictStorage = createMemoryStorage();
    writeStoredArray(strictStorage, GUEST_CART_STORAGE_KEY, [{ product: p1, quantity: 2 }]);
    writeStoredArray(strictStorage, GUEST_WISHLIST_STORAGE_KEY, [p2]);

    const strictMock = createRuleEnforcedFirestoreMock(() => callerUid);
    callerUid = 'uid-strict';

    const state = createInitialAuthSyncState();
    let activeSubscriptions = 0;
    let totalSubscriptionsCreated = 0;
    const subscriptionHandlers = [];
    let currentCart = [];
    let currentWishlist = [];
    let syncAttempt = 0;
    let releaseFirstSync;
    const firstSyncBlocker = new Promise((resolve) => {
      releaseFirstSync = resolve;
    });

    const runSyncForUid = (uid, handlers = {}) => {
      const cleanup = startAuthSyncEffect({
        state,
        activeUid: uid,
        isFirebaseConfigured: true,
        readOfflineState: () => ({ cart: [], wishlist: [] }),
        syncOnSignIn: async (targetUid, mergeGuest) => {
          syncAttempt += 1;
          const attempt = syncAttempt;
          if (attempt === 1) {
            await firstSyncBlocker;
          }
          return syncCartAndWishlistOnSignIn({
            uid: targetUid,
            mergeGuest,
            store: strictMock.store,
            storage: strictStorage,
          });
        },
        subscribeToUserData: (targetUid, cbs) => {
          activeSubscriptions += 1;
          totalSubscriptionsCreated += 1;
          subscriptionHandlers.push({ uid: targetUid, ...cbs });
          return () => {
            activeSubscriptions -= 1;
          };
        },
        clearCaches: (targetUid) => clearAllCartWishlistCaches(strictStorage, targetUid),
        applyCart: (c) => {
          currentCart = c;
          if (handlers.onApplyCart) handlers.onApplyCart(c);
        },
        applyWishlist: (w) => {
          currentWishlist = w;
          if (handlers.onApplyWishlist) handlers.onApplyWishlist(w);
        },
      });
      return cleanup;
    };

    // StrictMode Mount 1 starts in-flight sync, then Cleanup 1 cancels before resolution
    const cleanupMount1 = runSyncForUid('uid-strict');
    cleanupMount1();

    const syncedImmediatelyAfterCancel = state.syncedUid;

    // StrictMode Mount 2 retries cleanly while Mount 1 is still pending
    const cleanupMount2 = runSyncForUid('uid-strict');
    await new Promise((r) => setTimeout(r, 15));

    // Resolve the stalled Mount 1 promise afterwards: must be ignored cleanly
    releaseFirstSync();
    await new Promise((r) => setTimeout(r, 15));

    assert(
      syncedImmediatelyAfterCancel === null &&
        state.syncedUid === 'uid-strict' &&
        syncAttempt === 2 &&
        totalSubscriptionsCreated === 1 &&
        activeSubscriptions === 1 &&
        currentCart.length === 1 &&
        currentCart[0].product.id === 'prod-1' &&
        currentWishlist.length === 1 &&
        currentWishlist[0].id === 'prod-2',
      'Cancelled in-flight sync allows retry and attaches exactly one subscription without losing guest items'
    );

    // Cross-account leakage check when switching accounts while a fresh sync is cancelled in flight
    callerUid = 'uid-acct-1';
    const switchStorage = createMemoryStorage();
    const switchState = createInitialAuthSyncState();
    let switchSubs = 0;
    const switchCarts = [];
    let releaseSlowAcct1;
    const slowAcct1Gate = new Promise((r) => {
      releaseSlowAcct1 = r;
    });

    const slowMock = createRuleEnforcedFirestoreMock(() => callerUid);
    callerUid = 'uid-acct-1';
    await slowMock.store.saveCartItem('uid-acct-1', { product: p1, quantity: 4 });
    callerUid = 'uid-acct-2';
    await slowMock.store.saveCartItem('uid-acct-2', { product: p2, quantity: 1 });

    // Start syncing uid-acct-1 (delayed), then immediately switch to uid-acct-2 before acct-1 finishes
    callerUid = 'uid-acct-1';
    const unsub1 = startAuthSyncEffect({
      state: switchState,
      activeUid: 'uid-acct-1',
      isFirebaseConfigured: true,
      readOfflineState: () => ({ cart: [], wishlist: [] }),
      syncOnSignIn: async (targetUid, mergeGuest) => {
        if (targetUid === 'uid-acct-1') await slowAcct1Gate;
        return syncCartAndWishlistOnSignIn({
          uid: targetUid,
          mergeGuest,
          store: slowMock.store,
          storage: switchStorage,
        });
      },
      subscribeToUserData: (targetUid) => {
        switchSubs += 1;
        return () => {
          switchSubs -= 1;
        };
      },
      clearCaches: (targetUid) => clearAllCartWishlistCaches(switchStorage, targetUid),
      applyCart: (c) => switchCarts.push({ uid: callerUid, ids: c.map((x) => x.product.id) }),
      applyWishlist: () => {},
    });

    // Account switches to uid-acct-2 while acct-1 is still pending
    unsub1();
    callerUid = 'uid-acct-2';
    const unsub2 = startAuthSyncEffect({
      state: switchState,
      activeUid: 'uid-acct-2',
      isFirebaseConfigured: true,
      readOfflineState: () => ({ cart: [], wishlist: [] }),
      syncOnSignIn: (targetUid, mergeGuest) =>
        syncCartAndWishlistOnSignIn({
          uid: targetUid,
          mergeGuest,
          store: slowMock.store,
          storage: switchStorage,
        }),
      subscribeToUserData: () => {
        switchSubs += 1;
        return () => {
          switchSubs -= 1;
        };
      },
      clearCaches: (targetUid) => clearAllCartWishlistCaches(switchStorage, targetUid),
      applyCart: (c) => switchCarts.push({ uid: callerUid, ids: c.map((x) => x.product.id) }),
      applyWishlist: () => {},
    });

    await new Promise((r) => setTimeout(r, 15));
    // Stale acct-1 sync completes late -> must NOT overwrite acct-2 cart or spawn extra listener
    releaseSlowAcct1();
    await new Promise((r) => setTimeout(r, 15));

    const finalIds = switchCarts[switchCarts.length - 1]?.ids ?? [];
    assert(
      switchState.syncedUid === 'uid-acct-2' &&
        switchSubs === 1 &&
        finalIds.length === 1 &&
        finalIds[0] === 'prod-2',
      'Stale cancelled sync from previous account never leaks data or spawns duplicate subscriptions after account switch'
    );
    cleanupMount2();
    unsub2();
  }

  // 10. Firestore write failure preserves guest Cart & Wishlist storage so retry succeeds
  {
    const retryStorage = createMemoryStorage();
    writeStoredArray(retryStorage, GUEST_CART_STORAGE_KEY, [{ product: p1, quantity: 3 }]);
    writeStoredArray(retryStorage, GUEST_WISHLIST_STORAGE_KEY, [p2]);

    const flakyMock = createRuleEnforcedFirestoreMock(() => callerUid);
    callerUid = 'uid-flaky';

    let shouldFailWrite = true;
    const flakyStore = {
      ...flakyMock.store,
      async saveCartItem(uid, item) {
        if (shouldFailWrite) {
          throw new Error('simulated-firestore-write-failure');
        }
        return flakyMock.store.saveCartItem(uid, item);
      },
    };

    const retryState = createInitialAuthSyncState();
    let syncErrorCaught = null;
    let activeSubCount = 0;

    const cleanupFail = startAuthSyncEffect({
      state: retryState,
      activeUid: 'uid-flaky',
      isFirebaseConfigured: true,
      readOfflineState: () => ({ cart: [], wishlist: [] }),
      syncOnSignIn: (targetUid, mergeGuest) =>
        syncCartAndWishlistOnSignIn({
          uid: targetUid,
          mergeGuest,
          store: flakyStore,
          storage: retryStorage,
        }),
      subscribeToUserData: () => {
        activeSubCount += 1;
        return () => {
          activeSubCount -= 1;
        };
      },
      clearCaches: (targetUid) => clearAllCartWishlistCaches(retryStorage, targetUid),
      applyCart: () => {},
      applyWishlist: () => {},
      onError: (err) => {
        syncErrorCaught = err;
      },
    });

    await new Promise((r) => setTimeout(r, 15));

    const guestCartAfterFailure = readStoredArray(retryStorage, GUEST_CART_STORAGE_KEY);
    const guestWishAfterFailure = readStoredArray(retryStorage, GUEST_WISHLIST_STORAGE_KEY);
    const syncedAfterFailure = retryState.syncedUid;

    cleanupFail();

    // Retry once Firestore connectivity recovers
    shouldFailWrite = false;
    let recoveredCart = [];
    let recoveredWish = [];
    const cleanupSuccess = startAuthSyncEffect({
      state: retryState,
      activeUid: 'uid-flaky',
      isFirebaseConfigured: true,
      readOfflineState: () => ({ cart: [], wishlist: [] }),
      syncOnSignIn: (targetUid, mergeGuest) =>
        syncCartAndWishlistOnSignIn({
          uid: targetUid,
          mergeGuest,
          store: flakyStore,
          storage: retryStorage,
        }),
      subscribeToUserData: () => {
        activeSubCount += 1;
        return () => {
          activeSubCount -= 1;
        };
      },
      clearCaches: (targetUid) => clearAllCartWishlistCaches(retryStorage, targetUid),
      applyCart: (c) => {
        recoveredCart = c;
      },
      applyWishlist: (w) => {
        recoveredWish = w;
      },
    });

    await new Promise((r) => setTimeout(r, 15));

    const guestCartAfterSuccess = readStoredArray(retryStorage, GUEST_CART_STORAGE_KEY);
    const guestWishAfterSuccess = readStoredArray(retryStorage, GUEST_WISHLIST_STORAGE_KEY);

    assert(
      syncErrorCaught !== null &&
        syncedAfterFailure === null &&
        guestCartAfterFailure.length === 1 &&
        guestCartAfterFailure[0].quantity === 3 &&
        guestWishAfterFailure.length === 1 &&
        retryState.syncedUid === 'uid-flaky' &&
        activeSubCount === 1 &&
        recoveredCart.length === 1 &&
        recoveredCart[0].quantity === 3 &&
        recoveredWish.length === 1 &&
        guestCartAfterSuccess.length === 0 &&
        guestWishAfterSuccess.length === 0,
      'Firestore write failure preserves guest Cart & Wishlist for retry and clears guest storage only after retry succeeds'
    );

    cleanupSuccess();
  }

  console.log('\n======================================================================');
  console.log(`  Test Run Complete. Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal Cart & Wishlist sync test failure:', err);
  process.exit(1);
});
