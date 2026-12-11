import { 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  signOut, 
  onAuthStateChanged,
  sendPasswordResetEmail,
  updateProfile as fbUpdateProfile,
  User as FirebaseUser
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../lib/firebase';
import { UserProfile } from '../types';
import { LAST_AUTH_UID_STORAGE_KEY, PAY_DUES_STORAGE_KEY } from './payDueVerification';
import { clearAllCartWishlistCaches } from './cartWishlistSync';
import { clearSchemeAndLedgerCaches } from './schemeLedgerSync';
import { clearExistingSubmissionsCaches } from './existingJewellerySync';

const AUTH_USER_KEY = 'aurelle_auth_user_cache';

function syncPayDueCacheForUid(nextUid: string | null): void {
  try {
    const previousUid = localStorage.getItem(LAST_AUTH_UID_STORAGE_KEY);
    if (!nextUid) {
      localStorage.removeItem(PAY_DUES_STORAGE_KEY);
      localStorage.removeItem(LAST_AUTH_UID_STORAGE_KEY);
      if (previousUid) {
        clearAllCartWishlistCaches(localStorage, previousUid);
        clearSchemeAndLedgerCaches(localStorage, previousUid, { isFirebaseConfigured });
        clearExistingSubmissionsCaches(localStorage, previousUid, { isFirebaseConfigured });
      }
      return;
    }

    if (previousUid && previousUid !== nextUid) {
      localStorage.removeItem(PAY_DUES_STORAGE_KEY);
      clearAllCartWishlistCaches(localStorage, previousUid);
      clearSchemeAndLedgerCaches(localStorage, previousUid, { isFirebaseConfigured });
      clearExistingSubmissionsCaches(localStorage, previousUid, { isFirebaseConfigured });
    }
    localStorage.setItem(LAST_AUTH_UID_STORAGE_KEY, nextUid);
  } catch {}
}

/**
 * Format raw Firebase Authentication errors into clear, patron-friendly messages
 */
export function formatAuthError(error: any): string {
  if (!error) return 'An unexpected authentication error occurred. Please try again.';

  const code = error.code || (typeof error.message === 'string' && error.message.match(/auth\/[a-z0-9-]+/i)?.[0]);

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
      return 'Incorrect email address or password. Please verify your credentials and try again.';
    case 'auth/user-not-found':
      return 'No patron account was found for this email address. Please register a new account.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists. Please sign in instead.';
    case 'auth/weak-password':
      return 'Password is too weak. Please use a password with at least 6 characters.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/network-request-failed':
      return 'Network connection issue. Please verify your internet connection and try again.';
    case 'auth/too-many-requests':
      return 'Access temporarily blocked due to multiple failed sign-in attempts. Please try again in a few moments or reset your password.';
    case 'auth/user-disabled':
      return 'This patron account has been deactivated. Please contact the Aurelle Concierge for assistance.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is currently not enabled in Firebase configuration.';
    default:
      if (typeof error.message === 'string') {
        const cleaned = error.message.replace(/^Firebase:\s*Error\s*\((auth\/[^)]+)\)\.?/i, '').trim();
        return cleaned || 'Authentication failed. Please verify your credentials.';
      }
      return 'Authentication failed. Please verify your credentials.';
  }
}

export const authService = {
  /**
   * Check whether current user session holds verified Guild Admin authorization
   */
  async checkIsAdmin(user: FirebaseUser | UserProfile | null): Promise<boolean> {
    if (!user || !isFirebaseConfigured || !auth?.currentUser) {
      return false;
    }

    if (user.uid !== auth.currentUser.uid) {
      return false;
    }

    try {
      // 1. Inspect Firebase ID token custom claims
      const tokenResult = await auth.currentUser.getIdTokenResult(true);
      if (tokenResult.claims.role === 'admin' || tokenResult.claims.admin === true) {
        return true;
      }

      // 2. Check Firestore /admins/{uid} registry for active admin status
      if (db) {
        const adminDoc = await getDoc(doc(db, 'admins', auth.currentUser.uid));
        if (adminDoc.exists() && adminDoc.data()?.active === true) {
          return true;
        }
      }
    } catch (err) {
      console.warn('Error checking Firebase admin status:', err);
      return false;
    }

    return false;
  },

  /**
   * Get cached active user or null if not signed in
   */
  getCurrentUser(): UserProfile | null {
    const saved = localStorage.getItem(AUTH_USER_KEY);
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        console.error('Failed to parse cached user profile', e);
      }
    }
    return null;
  },

  /**
   * Customer Registration via Firebase Authentication
   */
  async registerCustomer(
    name: string,
    email: string,
    pass: string,
    phone?: string
  ): Promise<UserProfile> {
    const trimmedEmail = email.trim().toLowerCase();

    if (isFirebaseConfigured && auth) {
      const cred = await createUserWithEmailAndPassword(auth, trimmedEmail, pass);
      await fbUpdateProfile(cred.user, { displayName: name });

      const profile: UserProfile = {
        uid: cred.user.uid,
        name: name || 'Patron',
        email: trimmedEmail,
        phone: phone || '',
        role: 'customer',
      };

      if (db) {
        try {
          await setDoc(doc(db, 'users', cred.user.uid), {
            ...profile,
            createdAt: new Date().toISOString(),
          }, { merge: true });
        } catch (e) {
          console.warn('Could not sync user profile to Firestore:', e);
        }
      }

      syncPayDueCacheForUid(cred.user.uid);
      localStorage.setItem(AUTH_USER_KEY, JSON.stringify(profile));
      return profile;
    }

    // Fallback registration when Firebase keys are pending configuration
    const profile: UserProfile = {
      uid: 'patron-' + Date.now(),
      name,
      email: trimmedEmail,
      phone: phone || '+91 98765 43210',
      role: 'customer',
    };
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(profile));
    return profile;
  },

  /**
   * Customer Login via Firebase Authentication
   */
  async loginCustomer(email: string, pass: string): Promise<UserProfile> {
    const trimmedEmail = email.trim().toLowerCase();

    if (isFirebaseConfigured && auth) {
      const cred = await signInWithEmailAndPassword(auth, trimmedEmail, pass);
      let profile: UserProfile = {
        uid: cred.user.uid,
        name: cred.user.displayName || 'Aurelle Patron',
        email: cred.user.email || trimmedEmail,
        role: 'customer',
      };

      if (db) {
        try {
          const userDoc = await getDoc(doc(db, 'users', cred.user.uid));
          if (userDoc.exists()) {
            profile = { ...profile, ...userDoc.data() as UserProfile };
          }
        } catch (e) {
          console.warn('Error reading Firestore user profile:', e);
        }
      }

      // Check if user is an admin
      const isAdmin = await authService.checkIsAdmin(cred.user);
      profile.role = isAdmin ? 'admin' : 'customer';

      syncPayDueCacheForUid(cred.user.uid);
      localStorage.setItem(AUTH_USER_KEY, JSON.stringify(profile));
      return profile;
    }

    // Fallback authentication when Firebase keys are in sandbox/demo config
    const profile: UserProfile = {
      uid: 'patron-' + Math.abs(trimmedEmail.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0)),
      name: trimmedEmail.split('@')[0].replace('.', ' ').toUpperCase(),
      email: trimmedEmail,
      phone: '+91 98765 43210',
      role: 'customer',
    };
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(profile));
    return profile;
  },

  /**
   * Dedicated Guild Administrator Authentication & Verification
   * Rejects non-admin accounts and unconfigured Firebase environments with Access Denied.
   */
  async loginAdmin(email: string, pass: string): Promise<UserProfile> {
    const trimmedEmail = email.trim().toLowerCase();

    if (!isFirebaseConfigured || !auth) {
      throw new Error('Administrator login is unavailable because Firebase authentication is not configured.');
    }

    const cred = await signInWithEmailAndPassword(auth, trimmedEmail, pass);
    const isAdmin = await authService.checkIsAdmin(cred.user);

    if (!isAdmin) {
      // Sign out immediately if not verified by Firebase claims or active /admins/{uid}
      await signOut(auth);
      localStorage.removeItem(AUTH_USER_KEY);
      throw new Error('Access Denied: This account does not hold Aurelle Guild Administrator privileges.');
    }

    const adminProfile: UserProfile = {
      uid: cred.user.uid,
      name: cred.user.displayName || 'Guild Administrator',
      email: cred.user.email || trimmedEmail,
      role: 'admin',
    };

    syncPayDueCacheForUid(cred.user.uid);
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(adminProfile));
    return adminProfile;
  },

  /**
   * Send Password Reset instructions
   */
  async sendPasswordReset(email: string): Promise<string> {
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      throw new Error('Please enter a valid registered email address');
    }

    if (isFirebaseConfigured && auth) {
      await sendPasswordResetEmail(auth, trimmedEmail);
      return `Password reset instructions have been dispatched to ${trimmedEmail}.`;
    }

    return `Password reset instructions have been generated for ${trimmedEmail}.`;
  },

  /**
   * Update Profile
   */
  async updateProfile(updates: Partial<UserProfile>): Promise<UserProfile> {
    const current = authService.getCurrentUser();
    if (!current) throw new Error('No user is currently signed in');

    // Prevent privilege escalation via client-side update
    const safeUpdates = { ...updates };
    delete (safeUpdates as any).role;
    delete (safeUpdates as any).admin;

    const updated: UserProfile = { ...current, ...safeUpdates };

    if (isFirebaseConfigured && auth?.currentUser && db) {
      try {
        await setDoc(doc(db, 'users', auth.currentUser.uid), safeUpdates, { merge: true });
        if (updates.name) {
          await fbUpdateProfile(auth.currentUser, { displayName: updates.name });
        }
      } catch (e) {
        console.warn('Error updating Firestore user profile:', e);
      }
    }

    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(updated));
    return updated;
  },

  /**
   * Secure Sign Out: Clears user cache and signs out of Firebase
   */
  async logout(): Promise<void> {
    const current = authService.getCurrentUser();
    const uidToClear = auth?.currentUser?.uid || current?.uid || null;
    localStorage.removeItem(AUTH_USER_KEY);
    syncPayDueCacheForUid(null);
    clearAllCartWishlistCaches(localStorage, uidToClear);
    clearSchemeAndLedgerCaches(localStorage, uidToClear, { isFirebaseConfigured });
    clearExistingSubmissionsCaches(localStorage, uidToClear, { isFirebaseConfigured });

    if (auth) {
      try {
        await signOut(auth);
      } catch (e) {
        console.warn('Firebase signOut error:', e);
      }
    }
  },

  /**
   * Subscribe to session and auth state updates
   */
  subscribeToAuth(callback: (user: UserProfile | null, isAdmin: boolean) => void): () => void {
    if (isFirebaseConfigured && auth) {
      return onAuthStateChanged(auth, async (fbUser) => {
        if (!fbUser) {
          syncPayDueCacheForUid(null);
          localStorage.removeItem(AUTH_USER_KEY);
          callback(null, false);
          return;
        }

        syncPayDueCacheForUid(fbUser.uid);

        const isAdmin = await authService.checkIsAdmin(fbUser);
        let profile: UserProfile = {
          uid: fbUser.uid,
          name: fbUser.displayName || (isAdmin ? 'Guild Administrator' : 'Aurelle Patron'),
          email: fbUser.email || '',
          role: isAdmin ? 'admin' : 'customer',
        };

        if (db) {
          try {
            const userDoc = await getDoc(doc(db, 'users', fbUser.uid));
            if (userDoc.exists()) {
              profile = { ...profile, ...userDoc.data() as UserProfile, role: isAdmin ? 'admin' : 'customer' };
            }
          } catch (e) {
            console.warn('Error reading user profile on state change:', e);
          }
        }

        localStorage.setItem(AUTH_USER_KEY, JSON.stringify(profile));
        callback(profile, isAdmin);
      });
    }

    // Default observer for cached session when Firebase is not configured (admin access disabled)
    const current = authService.getCurrentUser();
    const safeUser = current ? { ...current, role: 'customer' as const } : null;
    callback(safeUser, false);

    return () => {};
  },

  /**
   * Format Firebase auth error into user-facing copy
   */
  formatAuthError(error: any): string {
    return formatAuthError(error);
  },
};
