// order-security.test.mjs
// Standalone in-memory unit test for api/orders/create.ts
// Tests authentication and administrator rejection checks using singleton monkey-patching.
//
// ZERO database writes, ZERO network requests, ZERO dependencies installed.

import handler from './api/orders/create.ts';
import { getFirebaseAdmin } from './api/_lib/firebaseAdmin.ts';

// Helper to create mock HTTP Request and Response objects
function createMockReqRes({ headers = {}, body = null } = {}) {
  const req = {
    method: 'POST',
    headers: { ...headers },
    body,
  };

  let statusCode = 200;
  let responseData = null;

  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(data) {
      responseData = data;
      return res;
    },
    setHeader() {
      return res;
    },
    end() {
      return res;
    },
    getStatusCode: () => statusCode,
    getData: () => responseData,
  };

  return { req, res };
}

// Helper to resolve property descriptors across prototype hierarchy
function resolvePropertyDescriptor(obj, prop) {
  let target = obj;
  while (target) {
    const desc = Object.getOwnPropertyDescriptor(target, prop);
    if (desc) return { owner: target, descriptor: desc };
    target = Object.getPrototypeOf(target);
  }
  return {
    owner: obj,
    descriptor: {
      value: obj[prop],
      writable: true,
      configurable: true,
      enumerable: true,
    },
  };
}

async function runOrderSecurityTests() {
  console.log('======================================================================');
  console.log('       Aurelle Jewellery — Order API Security & Rejection Tests       ');
  console.log('======================================================================\n');

  // Obtain cached Firebase Admin SDK singleton instances
  const { db, auth } = getFirebaseAdmin();

  // 1. Capture property descriptors using Object.getOwnPropertyDescriptor()
  const originalAuthVerifyOwnDesc = Object.getOwnPropertyDescriptor(auth, 'verifyIdToken');
  const originalDbCollectionOwnDesc = Object.getOwnPropertyDescriptor(db, 'collection');
  const originalDbRunTransactionOwnDesc = Object.getOwnPropertyDescriptor(db, 'runTransaction');

  const resolvedAuthVerify = resolvePropertyDescriptor(auth, 'verifyIdToken');
  const resolvedDbCollection = resolvePropertyDescriptor(db, 'collection');
  const resolvedDbRunTransaction = resolvePropertyDescriptor(db, 'runTransaction');

  // State variables for in-memory mocking and invariant tracking
  let mockVerifyBehavior = null;
  let mockAdminDocs = {};
  let transactionGuardTriggered = false;

  let passedCount = 0;
  let failedCount = 0;

  try {
    // 2. Intercept db.runTransaction with a tracking guard that throws immediately
    Object.defineProperty(db, 'runTransaction', {
      value: async (...args) => {
        transactionGuardTriggered = true;
        throw new Error('SECURITY_GUARD_VIOLATION: db.runTransaction must not be called during auth tests.');
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // 3. Define in-memory mock for auth.verifyIdToken using Object.defineProperty
    Object.defineProperty(auth, 'verifyIdToken', {
      value: async (token) => {
        if (mockVerifyBehavior instanceof Error) {
          throw mockVerifyBehavior;
        }
        if (typeof mockVerifyBehavior === 'function') {
          return mockVerifyBehavior(token);
        }
        if (mockVerifyBehavior) {
          return mockVerifyBehavior;
        }
        throw new Error('No mock behavior configured for verifyIdToken.');
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // 4. Define in-memory mock for db.collection('admins').doc(uid).get()
    const originalCollectionFn = resolvedDbCollection.descriptor.value;
    Object.defineProperty(db, 'collection', {
      value: (collectionName) => {
        if (collectionName === 'admins') {
          return {
            doc: (docId) => ({
              get: async () => {
                const docEntry = mockAdminDocs[docId];
                if (docEntry) {
                  return {
                    exists: docEntry.exists,
                    data: () => docEntry.data,
                  };
                }
                return {
                  exists: false,
                  data: () => null,
                };
              },
            }),
          };
        }
        return originalCollectionFn.call(db, collectionName);
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // Helper test runner
    async function runCase({ testName, reqOptions, setup, expectedStatus, assertFn }) {
      mockVerifyBehavior = null;
      mockAdminDocs = {};

      if (setup) {
        setup();
      }

      const { req, res } = createMockReqRes(reqOptions);

      try {
        await handler(req, res);
      } catch (err) {
        console.log(`  [FAIL] ${testName}`);
        console.log(`         Unexpected handler error thrown: ${err.message}`);
        failedCount++;
        return;
      }

      const actualStatus = res.getStatusCode();
      const actualData = res.getData();

      const statusMatches = actualStatus === expectedStatus;
      let customAssertionPassed = true;
      let customAssertionMessage = '';

      if (assertFn) {
        try {
          assertFn(actualData);
        } catch (err) {
          customAssertionPassed = false;
          customAssertionMessage = err.message;
        }
      }

      if (statusMatches && customAssertionPassed) {
        console.log(`  [PASS] ${testName}`);
        console.log(`         HTTP ${actualStatus} as expected. Message: "${actualData?.error || actualData?.message || 'OK'}"`);
        passedCount++;
      } else {
        console.log(`  [FAIL] ${testName}`);
        if (!statusMatches) {
          console.log(`         Expected HTTP ${expectedStatus}, received HTTP ${actualStatus}.`);
        }
        if (!customAssertionPassed) {
          console.log(`         Assertion failure: ${customAssertionMessage}`);
        }
        console.log(`         Response Body: ${JSON.stringify(actualData)}`);
        failedCount++;
      }
    }

    // =========================================================================
    // SCENARIO 1: Missing Bearer Token -> HTTP 401
    // =========================================================================
    await runCase({
      testName: 'Scenario 1: Missing Bearer token in request header -> HTTP 401',
      reqOptions: {
        headers: {},
        body: { items: [{ productId: 'aur-001', quantity: 1 }] },
      },
      expectedStatus: 401,
      assertFn: (data) => {
        if (!data?.error?.includes('Missing or malformed Bearer')) {
          throw new Error(`Expected missing token error message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // SCENARIO 2: Invalid / Expired Firebase Token -> HTTP 401
    // =========================================================================
    await runCase({
      testName: 'Scenario 2: Invalid or expired Firebase ID token -> HTTP 401',
      reqOptions: {
        headers: { authorization: 'Bearer invalid_or_expired_jwt_token' },
        body: { items: [{ productId: 'aur-001', quantity: 1 }] },
      },
      setup: () => {
        mockVerifyBehavior = new Error('Firebase ID token has expired.');
      },
      expectedStatus: 401,
      assertFn: (data) => {
        if (!data?.error?.includes('Invalid or expired patron session token')) {
          throw new Error(`Expected expired token error message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // SCENARIO 3: Verified Token Without Email -> HTTP 401
    // =========================================================================
    await runCase({
      testName: 'Scenario 3: Verified token without an email address -> HTTP 401',
      reqOptions: {
        headers: { authorization: 'Bearer valid_token_missing_email' },
        body: { items: [{ productId: 'aur-001', quantity: 1 }] },
      },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'patron_anonymous_or_unlinked',
          email: null,
        };
      },
      expectedStatus: 401,
      assertFn: (data) => {
        if (!data?.error?.includes('does not contain a valid email address')) {
          throw new Error(`Expected email missing error message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // SCENARIO 4: Admin Custom Claim (role: 'admin' / admin: true) -> HTTP 403
    // =========================================================================
    await runCase({
      testName: "Scenario 4: Administrator account with custom claim (role: 'admin') -> HTTP 403",
      reqOptions: {
        headers: { authorization: 'Bearer admin_custom_claim_token' },
        body: { items: [{ productId: 'aur-001', quantity: 1 }] },
      },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'admin_officer_01',
          email: 'admin.officer@aurelle.com',
          role: 'admin',
          admin: true,
        };
      },
      expectedStatus: 403,
      assertFn: (data) => {
        if (!data?.error?.includes('Administrator accounts are not permitted to place customer orders')) {
          throw new Error(`Expected administrator forbidden message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // SCENARIO 5: Active /admins/{uid} Document in Firestore Registry -> HTTP 403
    // =========================================================================
    await runCase({
      testName: 'Scenario 5: Administrator account via active /admins/{uid} document -> HTTP 403',
      reqOptions: {
        headers: { authorization: 'Bearer guildmaster_registry_token' },
        body: { items: [{ productId: 'aur-001', quantity: 1 }] },
      },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'guildmaster_uid_909',
          email: 'guildmaster@aurelle.com',
        };
        mockAdminDocs['guildmaster_uid_909'] = {
          exists: true,
          data: { active: true, name: 'Chief Guildmaster' },
        };
      },
      expectedStatus: 403,
      assertFn: (data) => {
        if (!data?.error?.includes('Administrator accounts are not permitted to place customer orders')) {
          throw new Error(`Expected administrator forbidden message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // SCENARIO 6: Ordinary Authenticated Customer With Empty Cart -> HTTP 400
    // (Proves all auth/admin security checks passed cleanly before transaction)
    // =========================================================================
    await runCase({
      testName: 'Scenario 6: Ordinary customer with empty cart -> Passes security, halts with HTTP 400',
      reqOptions: {
        headers: { authorization: 'Bearer legitimate_patron_token' },
        body: { items: [] },
      },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'patron_ananya_404',
          email: 'ananya.sharma@example.com',
        };
        mockAdminDocs['patron_ananya_404'] = {
          exists: false,
          data: null,
        };
      },
      expectedStatus: 400,
      assertFn: (data) => {
        if (!data?.error?.includes('cart must contain at least one item')) {
          throw new Error(`Expected cart validation error message, got: ${data?.error}`);
        }
      },
    });

    // =========================================================================
    // INVARIANT CHECK: Verify db.runTransaction was NEVER triggered
    // =========================================================================
    console.log('\n--- Transaction Invariant Check ---');
    if (transactionGuardTriggered) {
      console.log('  [FAIL] Transaction Guard Check: db.runTransaction was called during testing! (Violation)');
      failedCount++;
    } else {
      console.log('  [PASS] Transaction Guard Check: db.runTransaction was NEVER called (zero database writes)');
      passedCount++;
    }

  } finally {
    // 5. Restore original properties safely using Object.defineProperty()
    if (originalAuthVerifyOwnDesc) {
      Object.defineProperty(auth, 'verifyIdToken', originalAuthVerifyOwnDesc);
    } else {
      delete auth.verifyIdToken;
      if (auth.verifyIdToken !== resolvedAuthVerify.descriptor.value) {
        Object.defineProperty(auth, 'verifyIdToken', resolvedAuthVerify.descriptor);
      }
    }

    if (originalDbCollectionOwnDesc) {
      Object.defineProperty(db, 'collection', originalDbCollectionOwnDesc);
    } else {
      delete db.collection;
      if (db.collection !== resolvedDbCollection.descriptor.value) {
        Object.defineProperty(db, 'collection', resolvedDbCollection.descriptor);
      }
    }

    if (originalDbRunTransactionOwnDesc) {
      Object.defineProperty(db, 'runTransaction', originalDbRunTransactionOwnDesc);
    } else {
      delete db.runTransaction;
      if (db.runTransaction !== resolvedDbRunTransaction.descriptor.value) {
        Object.defineProperty(db, 'runTransaction', resolvedDbRunTransaction.descriptor);
      }
    }
  }

  console.log('\n======================================================================');
  console.log(`  Test Run Complete. Total Assertions: ${passedCount + failedCount} | Passed: ${passedCount} | Failed: ${failedCount}`);
  console.log('======================================================================\n');
}

runOrderSecurityTests().catch((err) => {
  console.error('\nFatal test runner error:', err);
  process.exit(1);
});
