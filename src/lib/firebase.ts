import { app, auth, db } from '../firebase.js';
import { getStorage, FirebaseStorage } from 'firebase/storage';

export const isFirebaseConfigured = Boolean(
  import.meta.env.VITE_FIREBASE_API_KEY && 
  import.meta.env.VITE_FIREBASE_PROJECT_ID
);

let storage: FirebaseStorage | undefined;
try {
  if (app) {
    storage = getStorage(app);
  }
} catch (e) {
  console.warn('Firebase Storage offline:', e);
}

export { app, auth, db, storage };
