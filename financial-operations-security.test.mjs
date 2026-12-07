// financial-operations-security.test.mjs
// Standalone in-memory unit tests for:
//   - api/pay-dues/record-payment.ts
//   - api/verify-scheme-payment.ts
//   - api/schemes/enroll.ts
//
// ZERO database writes, ZERO network requests, ZERO external test dependencies.

import payDueRecordHandler from './api/pay-dues/record-payment.ts';
import verifySchemePaymentHandler from './api/verify-scheme-payment.ts';
import schemeEnrollHandler from './api/schemes/enroll.ts';
import { getFirebaseAdmin } from './api/_lib/firebaseAdmin.ts';

function createMockReqRes({ method = 'POST', headers = {}, body = null } = {}) {
  const req = {
    method,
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
  console.log('   Aurelle Jewellery — Pay Due, Scheme & Ledger API Security Tests    ');
  console.log('======================================================================\n');

  const { db, auth } = getFirebaseAdmin();
  const originalAuthVerify = resolvePropertyDescriptor(auth, 'verifyIdToken');
  const originalDbCollection = resolvePropertyDescriptor(db, 'collection');
  const originalDbRunTx = resolvePropertyDescriptor(db, 'runTransaction');

  // In-memory store keyed by collectionName -> Map<docId, data>
  let store = new Map();
  let mockToken = null;
  let writesCount = 0;

  const getCollMap = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };

  const resetStore = (initial = {}) => {
    store = new Map();
    writesCount = 0;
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
          if (op === 'in') return Array.isArray(value) && value.includes(val);
          throw new Error(`Unsupported mock op: ${op}`);
        });
        if (ok) matched.push({ id, data });
      }
      return buildSnapshot(matched);
    },
  });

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
      value: async (fn) => {
        const stagedWrites = [];
        const tx = {
          async get(refOrQuery) {
            return refOrQuery.get();
          },
          set(ref, data, options = {}) {
            stagedWrites.push({ ref, data: structuredClone(data), merge: Boolean(options?.merge) });
          },
          update(ref, data) {
            stagedWrites.push({ ref, data: structuredClone(data), merge: true });
          },
        };
        const out = await fn(tx);
        for (const w of stagedWrites) {
          const m = getCollMap(w.ref._coll);
          if (w.merge && m.has(w.ref._id)) {
            m.set(w.ref._id, { ...m.get(w.ref._id), ...w.data });
          } else {
            m.set(w.ref._id, w.data);
          }
          writesCount++;
        }
        return out;
      },
      writable: true,
      configurable: true,
      enumerable: true,
    });

    // ------------------------------------------------------------------
    // SECTION A: /api/pay-dues/record-payment
    // ------------------------------------------------------------------
    console.log('--- Pay Due Persistence Tests (/api/pay-dues/record-payment) ---');

    // A1: Missing token -> 401
    {
      resetStore();
      const { req, res } = createMockReqRes({ body: { recordId: 'pd-1', amount: 1000 } });
      await payDueRecordHandler(req, res);
      assert(res.getStatusCode() === 401 && writesCount === 0, 'Pay Due rejects missing token (401)');
    }

    // A2: Non-existent invoice -> 404
    {
      resetStore();
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { recordId: 'pd-missing', amount: 1000 },
      });
      await payDueRecordHandler(req, res);
      assert(res.getStatusCode() === 404 && writesCount === 0, 'Pay Due rejects missing invoice (404)');
    }

    // A3: Customer accessing another customer's invoice -> 403
    {
      resetStore({
        pay_dues: {
          'pd-other': {
            id: 'pd-other',
            billNumber: 'AUR-INV-2',
            customerId: 'cust-2',
            customerEmail: 'c2@example.com',
            totalAmount: 50000,
            amountPaid: 0,
            balanceDue: 50000,
            status: 'PENDING',
            paymentsHistory: [],
          },
        },
      });
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { recordId: 'pd-other', amount: 10000 },
      });
      await payDueRecordHandler(req, res);
      assert(
        res.getStatusCode() === 403 && writesCount === 0,
        'Pay Due blocks customer from another customer invoice (403)'
      );
    }

    // A4: Owner customer attempting self-service payment without gateway -> 403 blocked
    {
      resetStore({
        pay_dues: {
          'pd-own': {
            id: 'pd-own',
            billNumber: 'AUR-INV-1',
            customerId: 'cust-1',
            customerEmail: 'c1@example.com',
            totalAmount: 50000,
            amountPaid: 10000,
            balanceDue: 40000,
            status: 'PARTIALLY_PAID',
            paymentsHistory: [],
          },
        },
      });
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { recordId: 'pd-own', amount: 40000, paymentMode: 'UPI' },
      });
      await payDueRecordHandler(req, res);
      assert(
        res.getStatusCode() === 403 && writesCount === 0,
        'Pay Due blocks unverified customer self-service payment when no gateway is configured (403)'
      );
    }

    // A5: Admin recording valid Pay Due settlement -> 200, updates pay_dues + ledgers with customer UID
    {
      resetStore({
        admins: { 'admin-1': { active: true } },
        pay_dues: {
          'pd-own': {
            id: 'pd-own',
            billNumber: 'AUR-INV-1',
            customerId: 'cust-1',
            customerName: 'Patron One',
            customerPhone: '9876543210',
            customerEmail: 'c1@example.com',
            totalAmount: 50000,
            amountPaid: 10000,
            balanceDue: 40000,
            status: 'PARTIALLY_PAID',
            paymentsHistory: [],
          },
        },
        ledgers: {
          'led-init': { id: 'led-init', customerId: 'cust-1', debit: 50000, credit: 10000, balance: 40000 },
        },
      });
      mockToken = { uid: 'admin-1', email: 'admin@aurelle.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer adm' },
        body: { recordId: 'pd-own', amount: 40000, paymentMode: 'UPI', clientRequestId: 'req-dup-1' },
      });
      await payDueRecordHandler(req, res);
      const d = res.getData();
      assert(
        res.getStatusCode() === 200 &&
          d?.record?.amountPaid === 50000 &&
          d?.record?.balanceDue === 0 &&
          d?.record?.status === 'PAID' &&
          d?.ledgerEntry?.customerId === 'cust-1' &&
          d?.ledgerEntry?.credit === 40000 &&
          d?.ledgerEntry?.balance === 0,
        'Admin Pay Due settlement atomically updates invoice & customer ledger with target customerId (200)'
      );

      // A6: Duplicate clientRequestId rejected -> 409
      const { req: reqDup, res: resDup } = createMockReqRes({
        headers: { Authorization: 'Bearer adm' },
        body: { recordId: 'pd-own', amount: 1000, paymentMode: 'UPI', clientRequestId: 'req-dup-1' },
      });
      // Simulate invoice with remaining balance to verify duplicate check directly
      getCollMap('pay_dues').set('pd-own', {
        ...getCollMap('pay_dues').get('pd-own'),
        balanceDue: 1000,
        amountPaid: 49000,
        status: 'PARTIALLY_PAID',
      });
      await payDueRecordHandler(reqDup, resDup);
      assert(resDup.getStatusCode() === 409, 'Pay Due prevents duplicate payment via clientRequestId (409)');
    }

    // ------------------------------------------------------------------
    // SECTION B: /api/verify-scheme-payment
    // ------------------------------------------------------------------
    console.log('\n--- Scheme Installment Persistence Tests (/api/verify-scheme-payment) ---');

    // B1: Unauthenticated request rejected -> 401
    {
      resetStore();
      const { req, res } = createMockReqRes({
        body: { enrollmentId: 'enr-1', paidAmount: 10000, transactionRef: 'UTR123456' },
      });
      await verifySchemePaymentHandler(req, res);
      assert(res.getStatusCode() === 401 && writesCount === 0, 'Scheme payment rejects unauthenticated request (401)');
    }

    // B2: Non-owner customer rejected -> 403
    {
      resetStore({
        scheme_enrollments: {
          'enr-2': {
            id: 'enr-2',
            schemeName: 'Swarna Nidhi Savings Scheme',
            customerId: 'cust-2',
            customerEmail: 'c2@example.com',
            monthlyAmount: 10000,
            tenureMonths: 11,
            installmentsPaid: 0,
            status: 'ACTIVE',
            paymentsHistory: [],
          },
        },
      });
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { enrollmentId: 'enr-2', paidAmount: 10000, transactionRef: 'UTR99999' },
      });
      await verifySchemePaymentHandler(req, res);
      assert(res.getStatusCode() === 403 && writesCount === 0, 'Scheme payment blocks non-owner customer (403)');
    }

    // B3: Owner customer without configured gateway blocked -> 403
    {
      resetStore({
        scheme_enrollments: {
          'enr-1': {
            id: 'enr-1',
            schemeName: 'Swarna Nidhi Savings Scheme',
            customerId: 'cust-1',
            customerEmail: 'c1@example.com',
            monthlyAmount: 10000,
            tenureMonths: 11,
            installmentsPaid: 0,
            status: 'ACTIVE',
            paymentsHistory: [],
          },
        },
      });
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { enrollmentId: 'enr-1', paidAmount: 10000, transactionRef: 'UTR123456' },
      });
      await verifySchemePaymentHandler(req, res);
      assert(
        res.getStatusCode() === 403 && writesCount === 0,
        'Scheme payment blocks unverified customer remittance without gateway (403)'
      );
    }

    // B4: Admin tampered amount rejected -> 400
    {
      resetStore({
        admins: { 'admin-1': { active: true } },
        scheme_enrollments: {
          'enr-1': {
            id: 'enr-1',
            schemeName: 'Swarna Nidhi Savings Scheme',
            customerId: 'cust-1',
            customerEmail: 'c1@example.com',
            monthlyAmount: 10000,
            tenureMonths: 11,
            installmentsPaid: 0,
            status: 'ACTIVE',
            paymentsHistory: [],
          },
        },
      });
      mockToken = { uid: 'admin-1', email: 'admin@aurelle.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer adm' },
        body: { enrollmentId: 'enr-1', paidAmount: 1, transactionRef: 'ADM-UTR-001' },
      });
      await verifySchemePaymentHandler(req, res);
      assert(
        res.getStatusCode() === 400 && writesCount === 0,
        'Scheme payment rejects amount mismatch against server monthlyAmount (400)'
      );
    }

    // B5: Admin valid settlement + duplicate UTR protection -> 200 then 409
    {
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer adm' },
        body: { enrollmentId: 'enr-1', paidAmount: 10000, transactionRef: 'ADM-UTR-001', paymentMode: 'UPI' },
      });
      await verifySchemePaymentHandler(req, res);
      const d = res.getData();
      assert(
        res.getStatusCode() === 200 &&
          d?.enrollment?.installmentsPaid === 1 &&
          d?.receipt?.amount === 10000 &&
          d?.ledgerEntry?.customerId === 'cust-1' &&
          d?.ledgerEntry?.credit === 10000 &&
          d?.ledgerEntry?.type === 'SCHEME_INSTALLMENT',
        'Admin scheme installment persists updated folio + customer ledger credit atomically (200)'
      );

      const { req: reqDup, res: resDup } = createMockReqRes({
        headers: { Authorization: 'Bearer adm' },
        body: { enrollmentId: 'enr-1', paidAmount: 10000, transactionRef: 'adm-utr-001', paymentMode: 'UPI' },
      });
      await verifySchemePaymentHandler(reqDup, resDup);
      assert(
        resDup.getStatusCode() === 409,
        'Scheme payment blocks duplicate transactionRef regardless of case (409)'
      );
    }

    // ------------------------------------------------------------------
    // SECTION C: /api/schemes/enroll
    // ------------------------------------------------------------------
    console.log('\n--- Scheme Enrollment & Ledger Audit Tests (/api/schemes/enroll) ---');

    // C1: Unauthenticated -> 401
    {
      resetStore();
      const { req, res } = createMockReqRes({
        body: { schemeId: 'swarna-nidhi-11', monthlyAmount: 10000, customerName: 'Test', customerPhone: '9876543210' },
      });
      await schemeEnrollHandler(req, res);
      assert(res.getStatusCode() === 401 && writesCount === 0, 'Scheme enroll rejects unauthenticated request (401)');
    }

    // C2: Unknown schemeId -> 400
    {
      resetStore();
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { schemeId: 'fake-scheme', monthlyAmount: 10000, customerName: 'Test', customerPhone: '9876543210' },
      });
      await schemeEnrollHandler(req, res);
      assert(res.getStatusCode() === 400 && writesCount === 0, 'Scheme enroll rejects unknown schemeId (400)');
    }

    // C3: Tampered monthlyAmount -> 400
    {
      resetStore();
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: { schemeId: 'swarna-nidhi-11', monthlyAmount: 1, customerName: 'Test', customerPhone: '9876543210' },
      });
      await schemeEnrollHandler(req, res);
      assert(res.getStatusCode() === 400 && writesCount === 0, 'Scheme enroll rejects invalid monthlyAmount (400)');
    }

    // C4: Valid customer enrollment -> 200, binds token UID/email, installmentsPaid: 0, zero-credit ledger entry, dup blocked
    {
      resetStore();
      mockToken = { uid: 'cust-1', email: 'c1@example.com', email_verified: true };
      const { req, res } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: {
          schemeId: 'swarna-nidhi-11',
          monthlyAmount: 10000,
          customerName: 'Patron One',
          customerPhone: '9876543210',
          clientRequestId: 'enr-lock-1',
        },
      });
      await schemeEnrollHandler(req, res);
      const d = res.getData();
      assert(
        res.getStatusCode() === 200 &&
          d?.enrollment?.customerId === 'cust-1' &&
          d?.enrollment?.customerEmail === 'c1@example.com' &&
          d?.enrollment?.installmentsPaid === 0 &&
          Array.isArray(d?.enrollment?.paymentsHistory) &&
          d.enrollment.paymentsHistory.length === 0 &&
          d?.ledgerEntry?.customerId === 'cust-1' &&
          d?.ledgerEntry?.credit === 0 &&
          d?.ledgerEntry?.debit === 0,
        'Scheme enroll creates folio (installmentsPaid: 0) + zero-credit ledger audit entry without faking payment (200)'
      );

      const { req: reqDup, res: resDup } = createMockReqRes({
        headers: { Authorization: 'Bearer tok' },
        body: {
          schemeId: 'swarna-nidhi-11',
          monthlyAmount: 10000,
          customerName: 'Patron One',
          customerPhone: '9876543210',
          clientRequestId: 'enr-lock-1',
        },
      });
      await schemeEnrollHandler(reqDup, resDup);
      assert(resDup.getStatusCode() === 409, 'Scheme enroll prevents duplicate enrollment via clientRequestId (409)');
    }
  } finally {
    Object.defineProperty(originalAuthVerify.owner, 'verifyIdToken', originalAuthVerify.descriptor);
    Object.defineProperty(originalDbCollection.owner, 'collection', originalDbCollection.descriptor);
    Object.defineProperty(originalDbRunTx.owner, 'runTransaction', originalDbRunTx.descriptor);
  }

  console.log('\n======================================================================');
  console.log(`  Test Run Complete. Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
