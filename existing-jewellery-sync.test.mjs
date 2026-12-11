// existing-jewellery-sync.test.mjs
// Standalone security & synchronization tests for Existing Jewellery (/existing_jewellery) Firestore integration:
//   - Customer UID ownership isolation (blocks cross-customer & unauthenticated access)
//   - Removal of MOCK_SUBMISSIONS fallback in Firebase production mode (offline demo isolated)
//   - Admin full-collection access & status/notes updates preserving historical fields
//   - UID-scoped cache cleanup on logout & account switching
//   - firestore.rules compatibility check for /existing_jewellery/{submissionId}
//
// ZERO live database writes, ZERO network calls, synthetic test data only.

import fs from 'node:fs';
import {
  buildSafeAttachmentStoragePath,
  clearExistingSubmissionsCaches,
  EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY,
  EXISTING_SUBMISSIONS_DEMO_KEY,
  filterSubmissionsForPrincipal,
  getUserSubmissionsCacheKey,
  isAttachmentPathOwnedBySubmission,
  isSubmissionOwnedByUid,
  isValidSubmissionAuthUid,
  MAX_ATTACHMENT_SIZE_BYTES,
  mergeUpdatedSubmissionStatus,
  sanitizeAttachmentMetadata,
  validateAttachmentFiles,
} from './src/services/existingJewellerySync.ts';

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
  console.log('   Aurelle Jewellery — Existing Jewellery Sync Security Tests         ');
  console.log('======================================================================\n');

  const records = [
    {
      id: 'sub-001', // legacy/mock record lacking customerId
      customerName: 'Demo Patron',
      phone: '9920391822',
      email: 'shared@example.com',
      description: 'Mock Ancestral Choker',
      metalType: 'Yellow Gold',
      purity: '22K',
      estimatedWeightGrams: 42,
      hasBill: true,
      status: 'VERIFIED',
      submittedAt: '2026-10-18',
    },
    {
      id: 'sub-cust-a-1',
      customerId: 'uid-cust-a',
      customerName: 'Customer A',
      phone: '9876543210',
      email: 'shared@example.com',
      billNumber: 'AUR-HIST-101',
      purchaseDate: '2020-05-12',
      description: '22K Temple Bangle Pair',
      metalType: '22K Gold',
      purity: '22K',
      estimatedWeightGrams: 28.5,
      hasBill: true,
      status: 'PENDING',
      submittedAt: '2026-11-01',
      createdAt: '2026-11-01T10:00:00.000Z',
    },
    {
      id: 'sub-cust-b-2',
      customerId: 'uid-cust-b',
      customerName: 'Customer B',
      phone: '9876543210',
      email: 'shared@example.com',
      description: '18K Diamond Ring',
      metalType: '18K Gold',
      purity: '18K',
      estimatedWeightGrams: 8.2,
      hasBill: false,
      status: 'PENDING',
      submittedAt: '2026-12-01',
      createdAt: '2026-12-01T12:00:00.000Z',
    },
  ];

  // 1. Strict Customer UID Ownership (blocks cross-customer, mock fallback, and unauthenticated reads)
  {
    const visibleToA = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'uid-cust-a',
    });
    const visibleToB = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'uid-cust-b',
    });
    const visibleToGuest = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: null,
    });
    const visibleToDemoUid = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: true,
      isAdmin: false,
      authUid: 'patron-guest-demo',
    });

    assert(
      visibleToA.length === 1 &&
        visibleToA[0].id === 'sub-cust-a-1' &&
        visibleToB.length === 1 &&
        visibleToB[0].id === 'sub-cust-b-2' &&
        visibleToGuest.length === 0 &&
        visibleToDemoUid.length === 0 &&
        isSubmissionOwnedByUid(records[1], 'uid-cust-a') &&
        !isSubmissionOwnedByUid(records[1], 'uid-cust-b') &&
        !isSubmissionOwnedByUid(records[0], 'uid-cust-a') &&
        !isValidSubmissionAuthUid('patron-guest-demo'),
      'Customer UID isolation returns only matching owner submissions and excludes mock/other-customer data'
    );
  }

  // 2. Admin access sees all customer submissions newest-first; offline demo remains separate
  {
    const adminFirebaseVisible = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: true,
      isAdmin: true,
      authUid: 'uid-admin-1',
    });
    const offlineDemoVisible = filterSubmissionsForPrincipal(records, {
      isFirebaseConfigured: false,
      isAdmin: false,
      authUid: null,
    });

    assert(
      adminFirebaseVisible.length === 2 &&
        adminFirebaseVisible[0].id === 'sub-cust-b-2' &&
        adminFirebaseVisible[1].id === 'sub-cust-a-1' &&
        offlineDemoVisible.length === 3 &&
        offlineDemoVisible.some((s) => s.id === 'sub-001'),
      'Admin sees all real customer submissions in Firebase mode (newest first); offline demo stays separate'
    );
  }

  // 3. Status update preserves historical fields & updates only targeted record
  {
    const updated = mergeUpdatedSubmissionStatus(
      records,
      'sub-cust-a-1',
      'VERIFIED',
      'Assay Verified: Valuation ₹2,10,000'
    );
    const targetAfter = updated.find((s) => s.id === 'sub-cust-a-1');
    const siblingAfter = updated.find((s) => s.id === 'sub-cust-b-2');

    assert(
      targetAfter?.status === 'VERIFIED' &&
        targetAfter?.staffNotes === 'Assay Verified: Valuation ₹2,10,000' &&
        targetAfter?.billNumber === 'AUR-HIST-101' &&
        targetAfter?.purchaseDate === '2020-05-12' &&
        targetAfter?.customerId === 'uid-cust-a' &&
        siblingAfter?.status === 'PENDING',
      'Admin status update modifies target status/notes while preserving all historical fields and siblings'
    );
  }

  // 4. Logout & account switching clears UID-scoped, admin, and legacy caches
  {
    const storage = createMemoryStorage();
    storage.setItem(getUserSubmissionsCacheKey('uid-cust-a'), JSON.stringify([records[1]]));
    storage.setItem(getUserSubmissionsCacheKey('uid-cust-b'), JSON.stringify([records[2]]));
    storage.setItem(EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY, JSON.stringify(records));
    storage.setItem(EXISTING_SUBMISSIONS_DEMO_KEY, JSON.stringify([records[0]]));

    clearExistingSubmissionsCaches(storage, 'uid-cust-a', { isFirebaseConfigured: true });

    assert(
      storage.getItem(getUserSubmissionsCacheKey('uid-cust-a')) === null &&
        storage.getItem(getUserSubmissionsCacheKey('uid-cust-b')) === null &&
        storage.getItem(EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY) === null &&
        storage.getItem(EXISTING_SUBMISSIONS_DEMO_KEY) === null,
      'Logout and account switching clear all UID-scoped, admin, and legacy Existing Jewellery caches'
    );
  }

  // 5. Verify source wiring and firestore.rules /existing_jewellery ownership
  {
    const rulesText = fs.readFileSync('./firestore.rules', 'utf8');
    const serviceText = fs.readFileSync('./src/services/existingJewelleryService.ts', 'utf8');
    const addPageText = fs.readFileSync('./src/pages/AddExistingPage.tsx', 'utf8');
    const adminPageText = fs.readFileSync('./src/pages/AdminPage.tsx', 'utf8');
    const authServiceText = fs.readFileSync('./src/services/authService.ts', 'utf8');

    const rulesValid =
      rulesText.includes('match /existing_jewellery/{submissionId}') &&
      rulesText.includes("resource.data.get('customerId', '') == request.auth.uid") &&
      rulesText.includes("request.auth.uid == request.resource.data.get('customerId', '')") &&
      rulesText.includes("request.resource.data.get('status', '') == 'PENDING'") &&
      rulesText.includes("!request.resource.data.keys().hasAny(['auditedBy', 'updatedAt', 'staffNotes'])") &&
      rulesText.includes('allow update, delete: if isAdmin();');

    const serviceValid =
      serviceText.includes("collection(db, 'existing_jewellery')") &&
      serviceText.includes("where('customerId', '==', currentUid)") &&
      serviceText.includes("doc(db, 'existing_jewellery', submissionId)") &&
      serviceText.includes("updateDoc(doc(db, 'existing_jewellery', id)");

    const createPayloadSection = serviceText.slice(
      serviceText.indexOf('const firestorePayload = stripUndefinedSubmissionFields('),
      serviceText.indexOf('await setDoc(doc(db, \'existing_jewellery\', submissionId), firestorePayload);')
    );
    const customerCreateOmitsProtectedFields =
      createPayloadSection.includes('customerId: currentUser.uid') &&
      createPayloadSection.includes("status: 'PENDING'") &&
      !createPayloadSection.includes('staffNotes') &&
      !createPayloadSection.includes('auditedBy') &&
      !createPayloadSection.includes('updatedAt');

    const addPageNorm = addPageText.replace(/\s+/g, ' ');
    const uiAndAuthValid =
      !addPageText.includes('MOCK_SUBMISSIONS') &&
      !addPageText.includes("localStorage.getItem('aurelle_existing_submissions')") &&
      addPageText.includes('existingJewelleryService.createSubmission') &&
      addPageNorm.includes('existingJewelleryService .fetchFromFirestore(false)') &&
      !adminPageText.includes('MOCK_SUBMISSIONS') &&
      adminPageText.includes('existingJewelleryService.fetchFromFirestore(true)') &&
      adminPageText.includes('existingJewelleryService.updateSubmissionStatus') &&
      authServiceText.includes('clearExistingSubmissionsCaches');

    assert(
      rulesValid && serviceValid && customerCreateOmitsProtectedFields && uiAndAuthValid,
      'firestore.rules, existingJewelleryService, AddExistingPage, AdminPage, and authService enforce Firestore sync cleanly'
    );
  }

  // 6. Firebase Storage attachment file type & file size validation
  {
    const okFiles = validateAttachmentFiles([
      { name: 'invoice.pdf', type: 'application/pdf', size: 250_000 },
      { name: 'bangle-photo.png', type: 'image/png', size: 2_000_000 },
      { name: 'heirloom.jpg', type: 'image/jpeg', size: MAX_ATTACHMENT_SIZE_BYTES },
    ]);
    const rejectSvg = validateAttachmentFiles([
      { name: 'xss.svg', type: 'image/svg+xml', size: 1024 },
    ]);
    const rejectExe = validateAttachmentFiles([
      { name: 'payload.exe', type: 'application/x-msdownload', size: 4096 },
    ]);
    const rejectOversize = validateAttachmentFiles([
      { name: 'huge.jpg', type: 'image/jpeg', size: MAX_ATTACHMENT_SIZE_BYTES + 1 },
    ]);
    const rejectEmpty = validateAttachmentFiles([
      { name: 'empty.pdf', type: 'application/pdf', size: 0 },
    ]);
    const rejectTooMany = validateAttachmentFiles(
      Array.from({ length: 6 }, (_, i) => ({
        name: `img-${i}.jpg`,
        type: 'image/jpeg',
        size: 1000,
      }))
    );

    assert(
      okFiles.valid &&
        !rejectSvg.valid &&
        !rejectExe.valid &&
        !rejectOversize.valid &&
        !rejectEmpty.valid &&
        !rejectTooMany.valid,
      'Attachment validator allows safe images/PDF up to 10MB and blocks SVG/executables/oversize/empty/>5 files'
    );
  }

  // 7. Firebase Storage intentionally disabled in application code (no uploadBytes/getBlob/deleteObject)
  {
    const serviceText = fs.readFileSync('./src/services/existingJewelleryService.ts', 'utf8');
    const addPageText = fs.readFileSync('./src/pages/AddExistingPage.tsx', 'utf8');
    const adminPageText = fs.readFileSync('./src/pages/AdminPage.tsx', 'utf8');

    const storageDisabledInService =
      !serviceText.includes('firebase/storage') &&
      !serviceText.includes('uploadBytes') &&
      !serviceText.includes('getBlob') &&
      !serviceText.includes('deleteObject') &&
      !serviceText.includes('getDownloadURL');

    const uiNoticeShown =
      addPageText.includes('Photo and bill uploads will be available soon.') &&
      !addPageText.includes('type="file"') &&
      !adminPageText.includes('fetchAttachmentObjectUrl');

    assert(
      storageDisabledInService && uiNoticeShown,
      'Existing Jewellery works without Firebase Storage (no uploadBytes/getBlob/deleteObject, upload control disabled cleanly)'
    );
  }

  console.log('\n======================================================================');
  console.log(`  Test Run Complete. Total: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal Existing Jewellery sync test failure:', err);
  process.exit(1);
});
