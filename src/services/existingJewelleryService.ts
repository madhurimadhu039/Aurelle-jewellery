import {
  collection,
  doc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { MOCK_SUBMISSIONS } from '../data/mockData';
import { ExistingJewellerySubmission } from '../types';
import { authService } from './authService';
import {
  clearExistingSubmissionsCaches,
  EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY,
  EXISTING_SUBMISSIONS_DEMO_KEY,
  filterSubmissionsForPrincipal,
  getUserSubmissionsCacheKey,
  isValidSubmissionAuthUid,
  mergeUpdatedSubmissionStatus,
  readStoredSubmissions,
  sortSubmissionsNewestFirst,
  stripUndefinedSubmissionFields,
  writeStoredSubmissions,
} from './existingJewellerySync';

export const existingJewelleryService = {
  clearCaches(uid?: string | null): void {
    clearExistingSubmissionsCaches(localStorage, uid, { isFirebaseConfigured });
  },

  /**
   * Synchronously reads UID-scoped / admin cache in Firebase mode,
   * or offline demo submissions (with MOCK_SUBMISSIONS fallback) only when Firebase is not configured.
   */
  getSubmissions(isAdmin = false): ExistingJewellerySubmission[] {
    if (!isFirebaseConfigured) {
      const existing = readStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_DEMO_KEY);
      if (existing.length > 0) {
        return sortSubmissionsNewestFirst(existing);
      }
      writeStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_DEMO_KEY, MOCK_SUBMISSIONS);
      return sortSubmissionsNewestFirst(MOCK_SUBMISSIONS);
    }

    const currentUid = auth?.currentUser?.uid || null;
    if (!isValidSubmissionAuthUid(currentUid)) {
      return [];
    }

    const isAdminSession = isAdmin && authService.getCurrentUser()?.role === 'admin';
    const cacheKey = isAdminSession
      ? EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY
      : getUserSubmissionsCacheKey(currentUid);

    const cached = readStoredSubmissions(localStorage, cacheKey);
    return filterSubmissionsForPrincipal(cached, {
      isFirebaseConfigured: true,
      isAdmin: isAdminSession,
      authUid: currentUid,
    });
  },

  /**
   * Synchronizes Existing Jewellery submissions from Firestore (/existing_jewellery).
   * - Admins fetch all customer submissions.
   * - Authenticated customers query strictly where customerId == auth.currentUser.uid.
   * - Never returns or migrates MOCK_SUBMISSIONS in Firebase mode.
   */
  async fetchFromFirestore(isAdmin = false): Promise<ExistingJewellerySubmission[]> {
    if (!isFirebaseConfigured) {
      return existingJewelleryService.getSubmissions(isAdmin);
    }

    try {
      localStorage.removeItem(EXISTING_SUBMISSIONS_DEMO_KEY);
    } catch {}

    const currentUid = auth?.currentUser?.uid || null;
    if (!isValidSubmissionAuthUid(currentUid)) {
      return [];
    }

    const verifiedAdmin = isAdmin
      ? await authService.checkIsAdmin(auth?.currentUser)
      : false;

    if (db) {
      try {
        if (verifiedAdmin) {
          const snap = await getDocs(collection(db, 'existing_jewellery'));
          const remote: ExistingJewellerySubmission[] = [];
          snap.forEach((d) =>
            remote.push({ ...(d.data() as any), id: d.id } as ExistingJewellerySubmission)
          );
          const filtered = filterSubmissionsForPrincipal(remote, {
            isFirebaseConfigured: true,
            isAdmin: true,
            authUid: currentUid,
          });
          writeStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY, filtered);
          return filtered;
        }

        const q = query(
          collection(db, 'existing_jewellery'),
          where('customerId', '==', currentUid)
        );
        const snap = await getDocs(q);
        const remote: ExistingJewellerySubmission[] = [];
        snap.forEach((d) =>
          remote.push({ ...(d.data() as any), id: d.id } as ExistingJewellerySubmission)
        );
        const filtered = filterSubmissionsForPrincipal(remote, {
          isFirebaseConfigured: true,
          isAdmin: false,
          authUid: currentUid,
        });
        writeStoredSubmissions(localStorage, getUserSubmissionsCacheKey(currentUid), filtered);
        return filtered;
      } catch (e) {
        console.warn('Could not read existing jewellery submissions from Firestore:', e);
      }
    }

    const cacheKey = verifiedAdmin
      ? EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY
      : getUserSubmissionsCacheKey(currentUid);
    const cached = readStoredSubmissions(localStorage, cacheKey);
    return filterSubmissionsForPrincipal(cached, {
      isFirebaseConfigured: true,
      isAdmin: verifiedAdmin,
      authUid: currentUid,
    });
  },

  /**
   * Creates a new Existing Jewellery verification submission in Firestore (/existing_jewellery).
   * Firebase Storage attachment uploads are temporarily disabled until Storage is activated.
   */
  async createSubmission(input: {
    customerName: string;
    phone: string;
    email: string;
    billNumber?: string;
    purchaseDate?: string;
    description: string;
    metalType: string;
    purity: string;
    estimatedWeightGrams: number;
    hasBill: boolean;
  }): Promise<ExistingJewellerySubmission> {
    const now = new Date();
    const submittedDate = now.toISOString().split('T')[0];

    if (isFirebaseConfigured) {
      const currentUser = auth?.currentUser;
      if (!currentUser || !isValidSubmissionAuthUid(currentUser.uid)) {
        throw new Error(
          'Please sign in with an authenticated patron account before submitting jewellery for verification.'
        );
      }
      if (!db) {
        throw new Error(
          'Firestore database is currently unavailable. Submission could not be saved.'
        );
      }

      const submissionId = `sub-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;

      const firestorePayload = stripUndefinedSubmissionFields({
        id: submissionId,
        customerId: currentUser.uid,
        customerName: input.customerName.trim() || currentUser.displayName || 'Patron',
        phone: input.phone.trim(),
        email: (currentUser.email || input.email || '').trim().toLowerCase(),
        billNumber: input.billNumber?.trim() || undefined,
        purchaseDate: input.purchaseDate?.trim() || undefined,
        description: input.description.trim(),
        metalType: input.metalType,
        purity: input.purity,
        estimatedWeightGrams: Number(input.estimatedWeightGrams),
        hasBill: Boolean(input.hasBill),
        status: 'PENDING' as const,
        submittedAt: submittedDate,
        createdAt: now.toISOString(),
      });

      try {
        await setDoc(doc(db, 'existing_jewellery', submissionId), firestorePayload);
      } catch (e: any) {
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error(
            'Submission denied: please verify you are signed in with your patron account.'
          );
        }
        throw new Error(
          e?.message || 'Unable to save jewellery submission to Firestore. Please try again.'
        );
      }

      const userCacheKey = getUserSubmissionsCacheKey(currentUser.uid);
      const existingUserCache = readStoredSubmissions(localStorage, userCacheKey).filter(
        (s) => s.id !== submissionId
      );
      writeStoredSubmissions(
        localStorage,
        userCacheKey,
        sortSubmissionsNewestFirst([firestorePayload, ...existingUserCache])
      );

      return firestorePayload;
    }

    // Offline / demo mode fallback (isolated from production Firestore)
    const demoSubmissionId = `sub-${Date.now()}`;
    const demoSubmission: ExistingJewellerySubmission = stripUndefinedSubmissionFields({
      id: demoSubmissionId,
      customerName: input.customerName.trim() || 'Patron',
      phone: input.phone.trim() || '+91 98765 43210',
      email: input.email.trim() || 'patron@example.com',
      billNumber: input.billNumber?.trim() || undefined,
      purchaseDate: input.purchaseDate?.trim() || undefined,
      description: input.description.trim(),
      metalType: input.metalType,
      purity: input.purity,
      estimatedWeightGrams: Number(input.estimatedWeightGrams),
      hasBill: Boolean(input.hasBill),
      status: 'PENDING',
      staffNotes:
        'Submission received by Aurelle Verification Desk. In-boutique assay or physical verification scheduled.',
      submittedAt: submittedDate,
    });

    const existingDemo = existingJewelleryService.getSubmissions(false);
    const updatedDemo = [demoSubmission, ...existingDemo];
    writeStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_DEMO_KEY, updatedDemo);
    return demoSubmission;
  },

  /**
   * Admin-only status / staffNotes update.
   * Preserves all historical document fields via merge/updateDoc.
   */
  async updateSubmissionStatus(
    id: string,
    newStatus: ExistingJewellerySubmission['status'],
    staffNotes?: string
  ): Promise<void> {
    if (isFirebaseConfigured) {
      const verifiedAdmin = await authService.checkIsAdmin(auth?.currentUser);
      if (!verifiedAdmin) {
        throw new Error(
          'Access Denied: Guild Administrator privileges are required to update submission statuses.'
        );
      }
      if (!db) {
        throw new Error(
          'Firestore database is currently unavailable. Submission status could not be updated.'
        );
      }

      const updatePayload = stripUndefinedSubmissionFields({
        status: newStatus,
        staffNotes,
        updatedAt: new Date().toISOString(),
        auditedBy: auth?.currentUser?.email || auth?.currentUser?.uid || undefined,
      });

      try {
        await updateDoc(doc(db, 'existing_jewellery', id), updatePayload);
      } catch (e: any) {
        const code = typeof e?.code === 'string' ? e.code : '';
        if (code === 'permission-denied' || code.includes('permission')) {
          throw new Error('Status update denied: administrator privileges are required.');
        }
        throw new Error(
          e?.message || 'Unable to update jewellery submission status in Firestore.'
        );
      }

      const adminCached = readStoredSubmissions(
        localStorage,
        EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY
      );
      if (adminCached.length > 0) {
        const updatedCache = mergeUpdatedSubmissionStatus(adminCached, id, newStatus, staffNotes);
        writeStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY, updatedCache);
      }
      return;
    }

    // Offline / demo mode fallback
    const existingDemo = existingJewelleryService.getSubmissions(true);
    const updatedDemo = mergeUpdatedSubmissionStatus(existingDemo, id, newStatus, staffNotes);
    writeStoredSubmissions(localStorage, EXISTING_SUBMISSIONS_DEMO_KEY, updatedDemo);
  },
};
