// order-history-security.test.mjs
// Standalone in-memory unit test for api/orders/history.ts
// Tests authentication, customer UID isolation, verified-email legacy ownership,
// admin authorization, and Firestore document ID precedence using singleton monkey-patching.
//
// ZERO database writes, ZERO network requests, ZERO dependencies installed.

import handler from './api/orders/history.ts';
import { getFirebaseAdmin } from './api/_lib/firebaseAdmin.ts';

function createMockReqRes({ method = 'GET', headers = {} } = {}) {
  const req = {
    method,
    headers: { ...headers },
  };

  let statusCode = 200;
  let responseData = null;
  const responseHeaders = {};

  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(data) {
      responseData = data;
      return res;
    },
    setHeader(name, value) {
      responseHeaders[name] = value;
      return res;
    },
    end() {
      return res;
    },
    getStatusCode: () => statusCode,
    getData: () => responseData,
    getHeaders: () => responseHeaders,
  };

  return { req, res };
}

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

function getFieldByPath(obj, fieldPath) {
  const parts = fieldPath.split('.');
  let current = obj;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function buildSnapshot(docs) {
  return {
    empty: docs.length === 0,
    size: docs.length,
    forEach(callback) {
      for (const entry of docs) {
        callback({
          id: entry.docId,
          exists: true,
          data: () => ({ ...entry.data }),
        });
      }
    },
  };
}

function buildQuery(docsProvider, filters = []) {
  return {
    where(fieldPath, op, value) {
      return buildQuery(docsProvider, [...filters, { fieldPath, op, value }]);
    },
    async get() {
      const allDocs = docsProvider();
      const matched = allDocs.filter((entry) =>
        filters.every(({ fieldPath, op, value }) => {
          const fieldVal = getFieldByPath(entry.data, fieldPath);
          if (op === '==') {
            return fieldVal === value;
          }
          if (op === 'in') {
            return Array.isArray(value) && value.includes(fieldVal);
          }
          throw new Error(`Unsupported mock query operator: ${op}`);
        })
      );
      return buildSnapshot(matched);
    },
  };
}

async function runOrderHistorySecurityTests() {
  console.log('======================================================================');
  console.log('      Aurelle Jewellery — Order History API Security Tests            ');
  console.log('======================================================================\n');

  const { db, auth } = getFirebaseAdmin();

  const originalAuthVerifyOwnDesc = Object.getOwnPropertyDescriptor(auth, 'verifyIdToken');
  const originalDbCollectionOwnDesc = Object.getOwnPropertyDescriptor(db, 'collection');
  const originalDbRunTransactionOwnDesc = Object.getOwnPropertyDescriptor(db, 'runTransaction');

  const resolvedAuthVerify = resolvePropertyDescriptor(auth, 'verifyIdToken');
  const resolvedDbCollection = resolvePropertyDescriptor(db, 'collection');
  const resolvedDbRunTransaction = resolvePropertyDescriptor(db, 'runTransaction');

  let mockVerifyBehavior = null;
  let mockAdminDocs = {};
  let mockOrderDocs = [];
  let writeGuardTriggered = false;

  let passedCount = 0;
  let failedCount = 0;

  try {
    // Guard against any accidental Firestore transaction calls
    Object.defineProperty(db, 'runTransaction', {
      value: async () => {
        writeGuardTriggered = true;
        throw new Error('SECURITY_GUARD_VIOLATION: db.runTransaction must not be called.');
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // Mock auth.verifyIdToken in memory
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

    // Mock db.collection('admins') and db.collection('orders') in memory
    const originalCollectionFn = resolvedDbCollection.descriptor.value;
    Object.defineProperty(db, 'collection', {
      value: (collectionName) => {
        if (collectionName === 'admins') {
          return {
            doc: (docId) => ({
              get: async () => {
                const entry = mockAdminDocs[docId];
                if (entry) {
                  return {
                    id: docId,
                    exists: entry.exists,
                    data: () => ({ ...entry.data }),
                  };
                }
                return {
                  id: docId,
                  exists: false,
                  data: () => undefined,
                };
              },
              set: async () => {
                writeGuardTriggered = true;
                throw new Error('Write violation on admins');
              },
            }),
          };
        }

        if (collectionName === 'orders') {
          const queryObj = buildQuery(() => mockOrderDocs);
          return {
            ...queryObj,
            doc: () => ({
              set: async () => {
                writeGuardTriggered = true;
                throw new Error('Write violation on orders');
              },
              update: async () => {
                writeGuardTriggered = true;
                throw new Error('Write violation on orders');
              },
              delete: async () => {
                writeGuardTriggered = true;
                throw new Error('Write violation on orders');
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

    async function runCase({ testName, reqOptions, setup, expectedStatus, assertFn }) {
      mockVerifyBehavior = null;
      mockAdminDocs = {};
      mockOrderDocs = [];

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
          assertFn(actualData, res.getHeaders());
        } catch (err) {
          customAssertionPassed = false;
          customAssertionMessage = err.message;
        }
      }

      if (statusMatches && customAssertionPassed) {
        console.log(`  [PASS] ${testName}`);
        const summaryInfo = Array.isArray(actualData?.orders)
          ? `Returned ${actualData.orders.length} order(s): [${actualData.orders.map((o) => o.id).join(', ')}]`
          : `Message: "${actualData?.error || actualData?.message || 'OK'}"`;
        console.log(`         HTTP ${actualStatus} | ${summaryInfo}`);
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

    function assertOrderIds(data, expectedIds) {
      if (!data?.success || !Array.isArray(data?.orders)) {
        throw new Error(`Expected success response with orders array, got: ${JSON.stringify(data)}`);
      }
      const actualIds = data.orders.map((o) => o.id);
      if (
        actualIds.length !== expectedIds.length ||
        expectedIds.some((id, idx) => actualIds[idx] !== id)
      ) {
        throw new Error(
          `Expected order IDs [${expectedIds.join(', ')}], received [${actualIds.join(', ')}]`
        );
      }
    }

    // 1. Missing authorization token -> 401
    await runCase({
      testName: 'Test 1: Missing authorization token -> 401',
      reqOptions: { headers: {} },
      expectedStatus: 401,
      assertFn: (data) => {
        if (data?.success !== false || !data?.error?.includes('Missing or malformed Bearer')) {
          throw new Error(`Unexpected response: ${JSON.stringify(data)}`);
        }
      },
    });

    // 2. Invalid Firebase token -> 401
    await runCase({
      testName: 'Test 2: Invalid Firebase token -> 401',
      reqOptions: { headers: { authorization: 'Bearer invalid_jwt_token' } },
      setup: () => {
        mockVerifyBehavior = new Error('Invalid token signature');
      },
      expectedStatus: 401,
      assertFn: (data) => {
        if (data?.success !== false || !data?.error?.includes('Invalid or expired session token')) {
          throw new Error(`Unexpected response: ${JSON.stringify(data)}`);
        }
      },
    });

    // 3. Valid customer token -> returns orders matching that customer's UID
    await runCase({
      testName: "Test 3: Valid customer token -> returns orders matching customer's UID",
      reqOptions: { headers: { authorization: 'Bearer cust_token_1' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_uid_001',
          email: 'ananya@example.com',
          email_verified: true,
        };
        mockOrderDocs = [
          {
            docId: 'ord-uid-older',
            data: {
              customerId: 'cust_uid_001',
              customerEmail: 'ananya@example.com',
              createdAt: '2026-11-01T10:00:00Z',
            },
          },
          {
            docId: 'ord-uid-newer',
            data: {
              customerId: 'cust_uid_001',
              customerEmail: 'ananya@example.com',
              createdAt: '2026-11-05T10:00:00Z',
            },
          },
          {
            docId: 'ord-other-customer',
            data: {
              customerId: 'cust_uid_002',
              customerEmail: 'meera@example.com',
              createdAt: '2026-11-06T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-uid-newer', 'ord-uid-older']),
    });

    // 4. Unverified customer email -> does not retrieve legacy email-based orders
    await runCase({
      testName: 'Test 4: Unverified customer email -> excludes legacy email-based orders',
      reqOptions: { headers: { authorization: 'Bearer unverified_cust_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_unverified_1',
          email: 'legacy.patron@example.com',
          email_verified: false,
        };
        mockOrderDocs = [
          {
            docId: 'ord-modern-uid',
            data: {
              customerId: 'cust_unverified_1',
              customerEmail: 'legacy.patron@example.com',
              createdAt: '2026-11-01T10:00:00Z',
            },
          },
          {
            docId: 'ord-legacy-top-email',
            data: {
              customerEmail: 'legacy.patron@example.com',
              createdAt: '2026-11-02T10:00:00Z',
            },
          },
          {
            docId: 'ord-legacy-nested-email',
            data: {
              customer: { email: 'legacy.patron@example.com' },
              createdAt: '2026-11-03T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-modern-uid']),
    });

    // 5. Verified email -> retrieves legacy order with no customerId and matching customerEmail
    await runCase({
      testName: 'Test 5: Verified email -> retrieves legacy order matching customerEmail',
      reqOptions: { headers: { authorization: 'Bearer verified_cust_token_5' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_verified_5',
          email: 'patron5@example.com',
          email_verified: true,
        };
        mockOrderDocs = [
          {
            docId: 'ord-legacy-top-match',
            data: {
              customerEmail: 'patron5@example.com',
              createdAt: '2026-11-02T10:00:00Z',
            },
          },
          {
            docId: 'ord-legacy-different-email',
            data: {
              customerEmail: 'different@example.com',
              createdAt: '2026-11-03T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-legacy-top-match']),
    });

    // 6. Verified email -> retrieves legacy order with no customerId and matching customer.email
    await runCase({
      testName: 'Test 6: Verified email -> retrieves legacy order matching customer.email',
      reqOptions: { headers: { authorization: 'Bearer verified_cust_token_6' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_verified_6',
          email: 'patron6@example.com',
          email_verified: true,
        };
        mockOrderDocs = [
          {
            docId: 'ord-legacy-nested-absent',
            data: {
              customer: { email: 'patron6@example.com' },
              createdAt: '2026-11-01T10:00:00Z',
            },
          },
          {
            docId: 'ord-legacy-nested-empty',
            data: {
              customerId: '',
              customer: { email: 'patron6@example.com' },
              createdAt: '2026-11-02T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) =>
        assertOrderIds(data, ['ord-legacy-nested-empty', 'ord-legacy-nested-absent']),
    });

    // 7. An order with another customer's customerId is never returned, even if email matches
    await runCase({
      testName: "Test 7: Order with another customer's customerId excluded even if email matches",
      reqOptions: { headers: { authorization: 'Bearer victim_token_7' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_victim_7',
          email: 'shared@example.com',
          email_verified: true,
        };
        mockOrderDocs = [
          {
            docId: 'ord-victim-own',
            data: {
              customerId: 'cust_victim_7',
              customerEmail: 'shared@example.com',
              customer: { email: 'shared@example.com' },
              createdAt: '2026-11-01T10:00:00Z',
            },
          },
          {
            docId: 'ord-other-uid-same-email',
            data: {
              customerId: 'cust_attacker_999',
              customerEmail: 'shared@example.com',
              customer: { email: 'shared@example.com' },
              createdAt: '2026-11-05T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-victim-own']),
    });

    // 8. Admin with trusted admin claim -> can retrieve all orders
    await runCase({
      testName: 'Test 8: Admin with trusted admin claim -> retrieves all orders',
      reqOptions: { headers: { authorization: 'Bearer admin_claim_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'admin_claim_uid',
          email: 'admin@aurelle.com',
          role: 'admin',
        };
        mockOrderDocs = [
          { docId: 'ord-cust-a', data: { customerId: 'cust_a', createdAt: '2026-11-01T10:00:00Z' } },
          { docId: 'ord-cust-b', data: { customerId: 'cust_b', createdAt: '2026-11-02T10:00:00Z' } },
          { docId: 'ord-legacy', data: { customerEmail: 'old@example.com', createdAt: '2026-11-03T10:00:00Z' } },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-legacy', 'ord-cust-b', 'ord-cust-a']),
    });

    // 9. Admin with active admins/{uid} record -> can retrieve all orders
    await runCase({
      testName: 'Test 9: Admin with active admins/{uid} record -> retrieves all orders',
      reqOptions: { headers: { authorization: 'Bearer admin_doc_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'admin_doc_uid_1',
          email: 'guildmaster@aurelle.com',
        };
        mockAdminDocs['admin_doc_uid_1'] = {
          exists: true,
          data: { active: true },
        };
        mockOrderDocs = [
          { docId: 'ord-all-1', data: { customerId: 'cust_1', createdAt: '2026-11-01T10:00:00Z' } },
          { docId: 'ord-all-2', data: { customerId: 'cust_2', createdAt: '2026-11-04T10:00:00Z' } },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-all-2', 'ord-all-1']),
    });

    // 10. Inactive admin record -> does not grant admin access
    await runCase({
      testName: 'Test 10: Inactive admins/{uid} record -> does not grant admin access',
      reqOptions: { headers: { authorization: 'Bearer inactive_admin_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'inactive_admin_uid',
          email: 'former.admin@aurelle.com',
          email_verified: true,
        };
        mockAdminDocs['inactive_admin_uid'] = {
          exists: true,
          data: { active: false },
        };
        mockOrderDocs = [
          {
            docId: 'ord-own-personal',
            data: {
              customerId: 'inactive_admin_uid',
              customerEmail: 'former.admin@aurelle.com',
              createdAt: '2026-11-01T10:00:00Z',
            },
          },
          {
            docId: 'ord-another-patron',
            data: {
              customerId: 'patron_xyz',
              customerEmail: 'patron@example.com',
              createdAt: '2026-11-05T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['ord-own-personal']),
    });

    // 11a. Stored id field cannot override Firestore document ID (Customer)
    await runCase({
      testName: 'Test 11a: Stored id cannot override Firestore doc ID (customer)',
      reqOptions: { headers: { authorization: 'Bearer cust_id_override_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'cust_id_check',
          email: 'idcheck@example.com',
          email_verified: true,
        };
        mockOrderDocs = [
          {
            docId: 'real-firestore-doc-id-cust',
            data: {
              id: 'spoofed-internal-id-cust',
              customerId: 'cust_id_check',
              createdAt: '2026-11-05T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['real-firestore-doc-id-cust']),
    });

    // 11b. Stored id field cannot override Firestore document ID (Admin)
    await runCase({
      testName: 'Test 11b: Stored id cannot override Firestore doc ID (admin)',
      reqOptions: { headers: { authorization: 'Bearer admin_id_override_token' } },
      setup: () => {
        mockVerifyBehavior = {
          uid: 'admin_id_check',
          email: 'admin.idcheck@aurelle.com',
          admin: true,
        };
        mockOrderDocs = [
          {
            docId: 'real-firestore-doc-id-admin',
            data: {
              id: 'spoofed-internal-id-admin',
              customerId: 'cust_someone',
              createdAt: '2026-11-05T10:00:00Z',
            },
          },
        ];
      },
      expectedStatus: 200,
      assertFn: (data) => assertOrderIds(data, ['real-firestore-doc-id-admin']),
    });

    console.log('\n--- Read-Only Invariant Check ---');
    if (writeGuardTriggered) {
      console.log('  [FAIL] Read-Only Guard: A write/transaction method was unexpectedly called!');
      failedCount++;
    } else {
      console.log('  [PASS] Read-Only Guard: Zero Firestore write or transaction methods called.');
      passedCount++;
    }
  } finally {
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

  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

runOrderHistorySecurityTests().catch((err) => {
  console.error('\nFatal test runner error:', err);
  process.exit(1);
});
