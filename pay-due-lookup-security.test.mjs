// pay-due-lookup-security.test.mjs
// Standalone in-memory security tests for:
//   - api/pay-dues/lookup.ts (authenticated Firebase Admin invoice verification)
//   - src/services/payDueVerification.ts (client server-verification guard against localStorage bypass)
//
// ZERO database writes, ZERO network requests, synthetic test data only.

import lookupHandler from './api/pay-dues/lookup.ts';
import { verifyPayDueWithServer, PAY_DUES_STORAGE_KEY } from './src/services/payDueVerification.ts';
import { getFirebaseAdmin } from './api/_lib/firebaseAdmin.ts';

function createMockReqRes({ method = 'POST', headers = {}, body = null, query = {} } = {}) {
  const req = {
    method,
    headers: { ...headers },
    body,
    query,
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
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function buildSnapshot(docs) {
  return {
    empty: docs.length === 0,
    size: docs.length,
    forEach(cb) {
      for (const entry of docs) {
        cb({
          id: entry.id,
          exists: true,
          data: () => ({ ...entry.data }),
        });
      }
    },
  };
}

async function runTests() {
  console.log('======================================================================');
  console.log('       Aurelle Jewellery — Pay Due Invoice Lookup Security Tests       ');
  console.log('======================================================================\n');

  if (
    !process.env.FIREBASE_SERVICE_ACCOUNT_KEY &&
    !process.env.FIREBASE_PRIVATE_KEY &&
    !process.env.FIRESTORE_EMULATOR_HOST
  ) {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  }

  const { db, auth } = getFirebaseAdmin();
  const originalAuthVerify = resolvePropertyDescriptor(auth, 'verifyIdToken');
  const originalDbCollection = resolvePropertyDescriptor(db, 'collection');
  const originalDbRunTx = resolvePropertyDescriptor(db, 'runTransaction');

  let store = new Map();
  let mockToken = null;
  let txCalls = 0;

  const getCollMap = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };

  const resetStore = (initial = {}) => {
    store = new Map();
    txCalls = 0;
    for (const [collName, docsObj] of Object.entries(initial)) {
      const m = getCollMap(collName);
      for (const [docId, docData] of Object.entries(docsObj)) {
        m.set(docId, structuredClone(docData));
      }
    }
  };

  const makeDocRef = (collName, docId) => ({
    _coll: collName,
    _id: docId,
    async get() {
      const data = getCollMap(collName).get(docId);
      return {
        id: docId,
        exists: data !== undefined,
        data: () => (data !== undefined ? structuredClone(data) : undefined),
      };
    },
  });

  const makeQuery = (collName, filters = []) => ({
    _isQuery: true,
    where(fieldPath, op, value) {
      return makeQuery(collName, [...filters, { fieldPath, op, value }]);
    },
    async get() {
      const matched = [];
      for (const [id, data] of getCollMap(collName).entries()) {
        const ok = filters.every(({ fieldPath, op, value }) => {
          const val = getFieldByPath(data, fieldPath);
          if (op === '==') return val === value;
          throw new Error(`Unsupported mock op: ${op}`);
        });
        if (ok) matched.push({ id, data });
      }
      return buildSnapshot(matched);
    },
  });

  const syntheticInvoices = {
    pay_dues: {
      'pd-test-a': {
        id: 'spoofed-id-should-not-win',
        billNumber: 'AUR-INV-TEST-1001',
        customerId: 'uid-cust-a',
        customerName: 'Test Patron Alpha',
        customerPhone: '9000001111',
        customerEmail: 'alpha@test.invalid',
        totalAmount: 50000,
        amountPaid: 10000,
        balanceDue: 40000,
        dueDate: '2026-12-30',
        status: 'PARTIALLY_PAID',
        orderSummary: 'Test Gold Ring',
        paymentsHistory: [],
      },
      'pd-test-b': {
        billNumber: 'AUR-INV-TEST-2002',
        customerId: 'uid-cust-b',
        customerName: 'Test Patron Beta',
        customerPhone: '9000002222',
        customerEmail: 'shared@test.invalid',
        totalAmount: 75000,
        amountPaid: 0,
        balanceDue: 75000,
        dueDate: '2026-12-31',
        status: 'PENDING',
        orderSummary: 'Test Gold Bangle',
        paymentsHistory: [],
      },
      'pd-test-legacy-email': {
        billNumber: 'AUR-INV-TEST-3003',
        customerName: 'Test Patron Legacy',
        customerPhone: '9000003333',
        customerEmail: 'legacy@test.invalid',
        totalAmount: 30000,
        amountPaid: 0,
        balanceDue: 30000,
        dueDate: '2026-12-31',
        status: 'PENDING',
        orderSummary: 'Test Pendant',
        paymentsHistory: [],
      },
    },
    admins: {
      'uid-admin-doc': { active: true },
      'uid-admin-inactive': { active: false },
    },
  };

  let passed = 0;
  let failed = 0;

  const assert = (condition, label, details = '') => {
    if (condition) {
      passed++;
      console.log(`  [PASS] ${label}${details ? `\n         ${details}` : ''}`);
    } else {
      failed++;
      console.error(`  [FAIL] ${label}${details ? `\n         ${details}` : ''}`);
    }
  };

  try {
    Object.defineProperty(auth, 'verifyIdToken', {
      value: async () => {
        if (mockToken instanceof Error) throw mockToken;
        if (!mockToken) throw new Error('Invalid token');
        return mockToken;
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    Object.defineProperty(db, 'collection', {
      value: (collName) => ({
        doc: (docId) => makeDocRef(collName, docId),
        where: (fieldPath, op, value) => makeQuery(collName, [{ fieldPath, op, value }]),
      }),
      writable: true,
      configurable: true,
      enumerable: true,
    });

    Object.defineProperty(db, 'runTransaction', {
      value: async () => {
        txCalls++;
        throw new Error('Read-only lookup API must never start transactions');
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // 1. Unauthenticated access denied (POST & GET)
    {
      resetStore(syntheticInvoices);
      const { req, res } = createMockReqRes({
        method: 'POST',
        body: { billNumber: 'AUR-INV-TEST-1001' },
      });
      await lookupHandler(req, res);
      const data = res.getData();
      assert(
        res.getStatusCode() === 401 && data?.success === false && !data?.record && !data?.maskedRecord,
        'Unauthenticated POST lookup denied with 401 and zero PII/record leakage'
      );
    }

    {
      resetStore(syntheticInvoices);
      mockToken = new Error('Expired token');
      const { req, res } = createMockReqRes({
        method: 'GET',
        headers: { Authorization: 'Bearer expired-token' },
        query: { billNumber: 'AUR-INV-TEST-1001' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 401 && !res.getData()?.record,
        'Invalid/expired Firebase token denied with 401'
      );
    }

    // 2. Customer A retrieves own invoice (UID match) — sanitized (no customerEmail, phone masked)
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-a', email: 'alpha@test.invalid', email_verified: true };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a' },
        body: { billNumber: 'AUR-INV-TEST-1001' },
      });
      await lookupHandler(req, res);
      const data = res.getData();
      assert(
        res.getStatusCode() === 200 &&
          data?.success === true &&
          data?.record?.id === 'pd-test-a' &&
          data?.record?.customerEmail === undefined &&
          data?.record?.customerPhone === '******1111',
        'Customer A retrieves own UID-bound invoice with real doc ID and sanitized contact fields'
      );
    }

    // 3. Customer A cannot retrieve Customer B's invoice (UID mismatch -> 403)
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-a', email: 'alpha@test.invalid', email_verified: true };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a' },
        body: { billNumber: 'AUR-INV-TEST-2002' },
      });
      await lookupHandler(req, res);
      const data = res.getData();
      assert(
        res.getStatusCode() === 403 &&
          data?.success === false &&
          !data?.record &&
          !data?.maskedRecord &&
          !JSON.stringify(data).includes('Test Patron Beta') &&
          !JSON.stringify(data).includes('9000002222'),
        'Customer A blocked from Customer B invoice (403) with zero customer PII leaked'
      );
    }

    // 4. Customer email fallback cannot bypass an existing different customerId
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-a', email: 'shared@test.invalid', email_verified: true };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a' },
        body: { billNumber: 'AUR-INV-TEST-2002' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 403 && !res.getData()?.record,
        'Matching verified email cannot bypass existing customerId belonging to Customer B (403)'
      );
    }

    // 5. Legacy email-only invoice requires email_verified === true
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-legacy', email: 'legacy@test.invalid', email_verified: false };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-unverified' },
        body: { billNumber: 'AUR-INV-TEST-3003' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 403 && !res.getData()?.record,
        'Unverified email token cannot read legacy email-only invoice (403)'
      );
    }

    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-legacy', email: 'legacy@test.invalid', email_verified: true };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-verified' },
        body: { billNumber: 'AUR-INV-TEST-3003' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 200 && res.getData()?.record?.id === 'pd-test-legacy-email',
        'Verified email token reads legacy invoice when customerId is absent (200)'
      );
    }

    // 6. Exact invoice ID matching (partial bill number or phone number rejected with 404)
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-cust-a', email: 'alpha@test.invalid', email_verified: true };
      const partialRes = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a' },
        body: { billNumber: 'AUR-INV-TEST' },
      });
      await lookupHandler(partialRes.req, partialRes.res);

      const phoneRes = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-a' },
        body: { billNumber: '9000001111' },
      });
      await lookupHandler(phoneRes.req, phoneRes.res);

      assert(
        partialRes.res.getStatusCode() === 404 && phoneRes.res.getStatusCode() === 404,
        'Exact invoice ID matching rejects partial invoice prefixes and phone-based guesses (404)'
      );
    }

    // 7. Admin access (claim & active /admins/{uid}; inactive admin rejected)
    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-admin-claim', email: 'admin@test.invalid', role: 'admin' };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-admin' },
        body: { billNumber: 'AUR-INV-TEST-2002' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 200 && res.getData()?.record?.id === 'pd-test-b',
        'Verified admin via custom claim can retrieve invoice (200)'
      );
    }

    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-admin-doc', email: 'admin2@test.invalid' };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-admin-doc' },
        body: { billNumber: 'AUR-INV-TEST-2002' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 200 && res.getData()?.record?.id === 'pd-test-b',
        'Verified admin via active /admins/{uid} document can retrieve invoice (200)'
      );
    }

    {
      resetStore(syntheticInvoices);
      mockToken = { uid: 'uid-admin-inactive', email: 'exadmin@test.invalid' };
      const { req, res } = createMockReqRes({
        method: 'POST',
        headers: { Authorization: 'Bearer tok-inactive-admin' },
        body: { billNumber: 'AUR-INV-TEST-2002' },
      });
      await lookupHandler(req, res);
      assert(
        res.getStatusCode() === 403 && !res.getData()?.record,
        'Inactive /admins/{uid} document does not grant access (403)'
      );
    }

    // 8. Client verification guard: localStorage cannot bypass Firebase verification
    {
      resetStore(syntheticInvoices);
      const originalLocalStorage = globalThis.localStorage;
      const fakeStore = {
        [PAY_DUES_STORAGE_KEY]: JSON.stringify([
          {
            id: 'pd-spoofed',
            billNumber: 'AUR-INV-TEST-2002',
            customerName: 'Test Patron Beta',
            customerPhone: '9000002222',
            customerEmail: 'beta@test.invalid',
            totalAmount: 75000,
            amountPaid: 0,
            balanceDue: 75000,
            dueDate: '2026-12-31',
            status: 'PENDING',
            orderSummary: 'Spoofed Local Entry',
            paymentsHistory: [],
          },
        ]),
      };
      globalThis.localStorage = {
        getItem: (k) => fakeStore[k] ?? null,
        setItem: (k, v) => {
          fakeStore[k] = v;
        },
        removeItem: (k) => {
          delete fakeStore[k];
        },
      };

      try {
        // 8a: Unauthenticated user with poisoned localStorage is still blocked without hitting localStorage
        const unauthResult = await verifyPayDueWithServer({
          searchRef: 'AUR-INV-TEST-2002',
          hasAuthenticatedUser: false,
          getIdToken: async () => '',
          fetchFn: async () => {
            throw new Error('fetch should not be called when unauthenticated');
          },
        });

        // 8b: Authenticated Customer A with poisoned localStorage still calls server and is blocked with 403
        mockToken = { uid: 'uid-cust-a', email: 'alpha@test.invalid', email_verified: true };
        const custAResult = await verifyPayDueWithServer({
          searchRef: 'AUR-INV-TEST-2002',
          hasAuthenticatedUser: true,
          getIdToken: async () => 'tok-cust-a',
          fetchFn: async (_url, init) => {
            const { req, res } = createMockReqRes({
              method: 'POST',
              headers: init.headers,
              body: init.body,
            });
            await lookupHandler(req, res);
            return {
              ok: res.getStatusCode() >= 200 && res.getStatusCode() < 300,
              status: res.getStatusCode(),
              json: async () => res.getData(),
            };
          },
        });

        assert(
          unauthResult.verified === false &&
            unauthResult.requiresAuth === true &&
            !unauthResult.record &&
            !unauthResult.maskedRecord &&
            custAResult.verified === false &&
            !custAResult.record &&
            !custAResult.maskedRecord,
          'Poisoned localStorage Pay Due data cannot bypass Firebase verification (unauthenticated & Customer A denied)'
        );
      } finally {
        globalThis.localStorage = originalLocalStorage;
      }
    }

    assert(txCalls === 0, 'Read-only invariant: zero database write transactions executed');

    console.log('\n======================================================================');
    console.log(`  Test Run Complete. Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
    console.log('======================================================================');

    if (failed > 0) process.exit(1);
  } finally {
    Object.defineProperty(auth, 'verifyIdToken', originalAuthVerify.descriptor);
    Object.defineProperty(db, 'collection', originalDbCollection.descriptor);
    Object.defineProperty(db, 'runTransaction', originalDbRunTx.descriptor);
  }
}

runTests().catch((err) => {
  console.error('Fatal Pay Due lookup test failure:', err);
  process.exit(1);
});
