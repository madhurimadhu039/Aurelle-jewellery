// scheme-ledger-sync.test.mjs
// Standalone security & synchronization tests for Join Scheme and Customer Ledger Firestore integration:
//   - Strict UID isolation for scheme enrollments (no email/phone fallback or demo leakage in Firebase mode)
//   - Admin vs customer access isolation and enrollment sorting
//   - Account switching & logout cache cleanup for schemes and ledgers
//   - Firestore-backed enrollment lookup without localStorage dependency
//   - Ledger empty-result clearing, summary calculation, and admin customer UID resolution
//   - firestore.rules check preventing direct customer creation on /scheme_enrollments/{enrollmentId}
//
// ZERO live database writes, ZERO network calls, synthetic test data only.

import fs from 'node:fs';
import {
  calculateLedgerSummary,
  clearSchemeAndLedgerCaches,
  computeNetLedgerBalance,
  ENROLLMENTS_ADMIN_CACHE_KEY,
  ENROLLMENTS_DEMO_STORAGE_KEY,
  filterEnrollmentsForPrincipal,
  getUserEnrollmentsCacheKey,
  getUserLedgerCacheKey,
  isEnrollmentOwnedByUid,
  isValidAuthenticatedUid,
  LEDGER_STORAGE_KEY,
  resolveCustomerUidFromRecords,
} from './src/services/schemeLedgerSync.ts';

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
  };
}

let passed = 0;
let failed = 0;

function assert(condition, label) {
  if (condition) {
    console.log(`  [PASS] ${label}`);
    passed += 1;
  } else {
    console.error(`  [FAIL] ${label}`);
    failed += 1;
  }
}

async function runTests() {
  console.log('======================================================================');
  console.log('   Aurelle Jewellery — Join Scheme & Ledger Sync Security Tests       ');
  console.log('======================================================================\n');

  const sampleRecords = [
    {
      id: 'AUR-SCH-DEMO-901',
      schemeId: 'swarna-nidhi-11',
      schemeName: 'Swarna Nidhi Savings Scheme',
      customerName: 'Demo Patron',
      customerEmail: 'shared@example.com',
      customerPhone: '+91 98765 43210',
      customerId: 'uid-cust-a',
      monthlyAmount: 10000,
      tenureMonths: 11,
      installmentsPaid: 2,
      startDate: '2026-09-01',
      nextDueDate: '2026-11-10',
      maturityDate: '2027-08-01',
      status: 'ACTIVE',
      isSampleData: true,
      paymentsHistory: [],
    },
    {
      id: 'AUR-SCH-A-101',
      schemeId: 'swarna-nidhi-11',
      schemeName: 'Swarna Nidhi Savings Scheme',
      customerName: 'Customer A',
      customerEmail: 'shared@example.com',
      customerPhone: '+91 98765 43210',
      customerId: 'uid-cust-a',
      customerUid: 'uid-cust-a',
      monthlyAmount: 20000,
      tenureMonths: 11,
      installmentsPaid: 1,
      startDate: '2026-10-01',
      nextDueDate: '2026-11-10',
      maturityDate: '2027-09-01',
      status: 'ACTIVE',
      isSampleData: false,
      paymentsHistory: [],
    },
    {
      id: 'AUR-SCH-B-202',
      schemeId: 'ratna-samriddhi-6',
      schemeName: 'Ratna Samriddhi Diamond Scheme',
      customerName: 'Customer B',
      customerEmail: 'shared@example.com',
      customerPhone: '+91 98765 43210',
      customerId: 'uid-cust-b',
      customerUid: 'uid-cust-b',
      monthlyAmount: 25000,
      tenureMonths: 6,
      installmentsPaid: 0,
      startDate: '2026-11-01',
      nextDueDate: '2026-12-10',
      maturityDate: '2027-05-01',
      status: 'ACTIVE',
      isSampleData: false,
      paymentsHistory: [],
    },
  ];

  // 1. Strict UID isolation in Firebase mode (rejects sample data + email/phone fallback collisions)
  {
    const visibleToA = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'uid-cust-a',
      demoUser: {
        uid: 'uid-cust-b', // stale client cache mismatch must never override verified authUid
        name: 'Customer A',
        email: 'shared@example.com',
        phone: '+91 98765 43210',
        role: 'customer',
      },
    });

    const visibleToB = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'uid-cust-b',
    });

    const visibleToGuest = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: null,
    });

    const visibleToDemoPlaceholder = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'patron-guest-demo',
    });

    assert(
      visibleToA.length === 1 &&
        visibleToA[0].id === 'AUR-SCH-A-101' &&
        visibleToB.length === 1 &&
        visibleToB[0].id === 'AUR-SCH-B-202' &&
        visibleToGuest.length === 0 &&
        visibleToDemoPlaceholder.length === 0 &&
        !isEnrollmentOwnedByUid(sampleRecords[0], 'uid-cust-a') &&
        !isEnrollmentOwnedByUid(sampleRecords[1], 'uid-cust-b') &&
        isEnrollmentOwnedByUid(sampleRecords[1], 'uid-cust-a'),
      'Firebase mode isolates scheme enrollments strictly by authenticated UID without email/phone/demo leakage'
    );
  }

  // 2. Admin receives all non-sample enrollments newest-first; demo mode preserves sample record when unauthenticated
  {
    const adminVisible = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: true,
      isAdmin: true,
      authUid: 'uid-admin-1',
    });
    const offlineGuestVisible = filterEnrollmentsForPrincipal(sampleRecords, {
      isFirebaseConfigured: false,
      isAdmin: false,
      authUid: null,
      demoUser: null,
    });

    assert(
      adminVisible.length === 2 &&
        adminVisible[0].id === 'AUR-SCH-B-202' &&
        adminVisible[1].id === 'AUR-SCH-A-101' &&
        offlineGuestVisible.length === 1 &&
        offlineGuestVisible[0].id === 'AUR-SCH-DEMO-901',
      'Verified admin accesses all non-sample enrollments (newest first); offline guest retains specimen only'
    );
  }

  // 3. Logout & account switch clears all scoped Scheme & Ledger caches cleanly
  {
    const storage = createMemoryStorage();
    storage.setItem(getUserEnrollmentsCacheKey('uid-cust-a'), JSON.stringify([sampleRecords[1]]));
    storage.setItem(getUserEnrollmentsCacheKey('uid-cust-b'), JSON.stringify([sampleRecords[2]]));
    storage.setItem(ENROLLMENTS_ADMIN_CACHE_KEY, JSON.stringify(sampleRecords));
    storage.setItem(ENROLLMENTS_DEMO_STORAGE_KEY, JSON.stringify([sampleRecords[0]]));
    storage.setItem(getUserLedgerCacheKey('uid-cust-a'), JSON.stringify([{ id: 'l1', debit: 0, credit: 10000 }]));
    storage.setItem(LEDGER_STORAGE_KEY, JSON.stringify([{ id: 'l2', debit: 50000, credit: 0 }]));

    clearSchemeAndLedgerCaches(storage, 'uid-cust-a', { isFirebaseConfigured: true });

    assert(
      storage.getItem(getUserEnrollmentsCacheKey('uid-cust-a')) === null &&
        storage.getItem(getUserEnrollmentsCacheKey('uid-cust-b')) === null &&
        storage.getItem(ENROLLMENTS_ADMIN_CACHE_KEY) === null &&
        storage.getItem(ENROLLMENTS_DEMO_STORAGE_KEY) === null &&
        storage.getItem(getUserLedgerCacheKey('uid-cust-a')) === null &&
        storage.getItem(LEDGER_STORAGE_KEY) === null,
      'Logout and account switching clear all UID-scoped, admin, and legacy Scheme & Ledger caches'
    );
  }

  // 4. Ledger calculation accuracy & empty-state summary handling
  {
    const ledgerEntries = [
      { debit: 125000, credit: 0 },
      { debit: 0, credit: 50000 },
      { debit: 0, credit: 10000 },
    ];
    const summary = calculateLedgerSummary(ledgerEntries);
    const netBalance = computeNetLedgerBalance(ledgerEntries);
    const emptySummary = calculateLedgerSummary([]);

    assert(
      summary.totalDebit === 125000 &&
        summary.totalCredit === 60000 &&
        summary.netBalance === 65000 &&
        netBalance === 65000 &&
        emptySummary.totalDebit === 0 &&
        emptySummary.totalCredit === 0 &&
        emptySummary.netBalance === 0,
      'Ledger summary and net running balance match purchase/payment/scheme credits and reset cleanly when empty'
    );
  }

  // 5. Customer UID resolution helper safely links admin adjustments / assay credits without guessing ambiguous targets
  {
    const candidates = [
      {
        customerId: 'uid-cust-1',
        customerEmail: 'ananya@example.com',
        customerPhone: '+91 98111 22334',
      },
      {
        customerUid: 'uid-cust-2',
        email: 'rohan@example.com',
        phone: '+91 99222 33445',
      },
      {
        customerId: 'uid-cust-ambig-1',
        email: 'dup@example.com',
      },
      {
        customerId: 'uid-cust-ambig-2',
        email: 'dup@example.com',
      },
    ];

    const byEmail = resolveCustomerUidFromRecords({ email: ' ANANYA@example.com ' }, candidates);
    const byPhone = resolveCustomerUidFromRecords({ phone: '9922233445' }, candidates);
    const ambiguous = resolveCustomerUidFromRecords({ email: 'dup@example.com' }, candidates);
    const explicit = resolveCustomerUidFromRecords({ customerId: 'uid-explicit-99', email: 'dup@example.com' }, candidates);
    const rejectDemo = isValidAuthenticatedUid('patron-guest-demo');

    assert(
      byEmail === 'uid-cust-1' &&
        byPhone === 'uid-cust-2' &&
        ambiguous === '' &&
        explicit === 'uid-explicit-99' &&
        !rejectDemo,
      'Admin UID resolution resolves unique customer UID by email/phone, rejects ambiguous collisions, and rejects guest demo UID'
    );
  }

  // 6. Verify source & firestore.rules security invariants
  {
    const rulesText = fs.readFileSync('./firestore.rules', 'utf8');
    const schemeServiceText = fs.readFileSync('./src/services/schemeService.ts', 'utf8');
    const schemePageText = fs.readFileSync('./src/pages/SchemePage.tsx', 'utf8');
    const ledgerPageText = fs.readFileSync('./src/pages/LedgerPage.tsx', 'utf8');
    const adminPageText = fs.readFileSync('./src/pages/AdminPage.tsx', 'utf8');
    const authServiceText = fs.readFileSync('./src/services/authService.ts', 'utf8');

    const rulesHasLockedEnrollmentCreate =
      rulesText.includes('match /scheme_enrollments/{enrollmentId}') &&
      rulesText.includes('allow create: if isAdmin();') &&
      rulesText.includes('allow update, delete: if isAdmin();') &&
      rulesText.includes('match /ledgers/{ledgerId}') &&
      rulesText.includes("resource.data.get('customerId', '') == request.auth.uid");

    const schemeServiceSynced =
      schemeServiceText.includes('fetchEnrollmentsFromFirestore') &&
      schemeServiceText.includes('lookupEnrollmentForPayment') &&
      schemeServiceText.includes("doc(db, 'scheme_enrollments', enrollmentId)") &&
      schemeServiceText.includes("where('customerId', '==', currentUid)") &&
      !schemeServiceText.includes('console.warn(\'Error syncing scheme to Firestore') &&
      !schemeServiceText.includes('console.warn(\'Error deleting scheme from Firestore');

    const uiWired =
      schemePageText.includes('fetchSchemesFromFirestore') &&
      schemePageText.includes('fetchEnrollmentsFromFirestore') &&
      ledgerPageText.includes('setEntries(Array.isArray(remote) ? remote : [])') &&
      ledgerPageText.includes('calculateBalanceFromEntries(entries)') &&
      !ledgerPageText.includes('if (remote && remote.length > 0)') &&
      adminPageText.includes('fetchEnrollmentsFromFirestore(true)') &&
      adminPageText.includes('fetchSchemesFromFirestore') &&
      adminPageText.includes('ledCustomerId') &&
      authServiceText.includes('clearSchemeAndLedgerCaches');

    assert(
      rulesHasLockedEnrollmentCreate && schemeServiceSynced && uiWired,
      'firestore.rules, schemeService, authService, SchemePage, LedgerPage, and AdminPage enforce Firestore sync & strict UID security'
    );
  }

  console.log('\n======================================================================');
  console.log(`  Test Run Complete. Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal Scheme & Ledger sync test failure:', err);
  process.exit(1);
});
