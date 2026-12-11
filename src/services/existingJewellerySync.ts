import type {
  ExistingJewelleryAttachment,
  ExistingJewellerySubmission,
} from '../types';

export const EXISTING_SUBMISSIONS_DEMO_KEY = 'aurelle_existing_submissions';
export const EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY = 'aurelle_existing_submissions_admin';
export const MAX_ATTACHMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_ATTACHMENTS_PER_SUBMISSION = 5;

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf',
]);

export const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'heic',
  'heif',
  'pdf',
]);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export function isValidSubmissionAuthUid(uid?: string | null): uid is string {
  return typeof uid === 'string' && uid.trim().length > 0 && uid.trim() !== 'patron-guest-demo';
}

export function getUserSubmissionsCacheKey(uid: string): string {
  return `${EXISTING_SUBMISSIONS_DEMO_KEY}_${uid}`;
}

export function getSubmissionOwnerUid(
  sub?: { customerId?: string | null; customerUid?: string | null } | null
): string {
  if (!sub) return '';
  if (typeof sub.customerId === 'string' && sub.customerId.trim()) {
    return sub.customerId.trim();
  }
  if (typeof sub.customerUid === 'string' && sub.customerUid.trim()) {
    return sub.customerUid.trim();
  }
  return '';
}

export function isSubmissionOwnedByUid(
  sub: (Pick<ExistingJewellerySubmission, 'customerId'> & { customerUid?: string; isSampleData?: boolean }) | null | undefined,
  authUid?: string | null
): boolean {
  if (!sub || sub.isSampleData === true) return false;
  if (!isValidSubmissionAuthUid(authUid)) return false;
  return getSubmissionOwnerUid(sub) === authUid.trim();
}

export function sortSubmissionsNewestFirst(
  records: ExistingJewellerySubmission[]
): ExistingJewellerySubmission[] {
  return [...records].sort((a, b) => {
    const aCreated = Date.parse((a as any).createdAt || a.submittedAt || '') || 0;
    const bCreated = Date.parse((b as any).createdAt || b.submittedAt || '') || 0;
    if (bCreated !== aCreated) return bCreated - aCreated;
    return (b.id || '').localeCompare(a.id || '');
  });
}

/**
 * Filters Existing Jewellery submissions strictly by principal role and authenticated UID.
 * - Firebase mode: strips any demo/sample entries and restricts customers strictly to their own customerId.
 * - Offline/demo mode: preserves local demo submissions separately.
 */
export function filterSubmissionsForPrincipal(
  records: ExistingJewellerySubmission[],
  options: {
    isFirebaseConfigured: boolean;
    isAdmin: boolean;
    authUid?: string | null;
  }
): ExistingJewellerySubmission[] {
  const { isFirebaseConfigured, isAdmin, authUid } = options;

  if (!isFirebaseConfigured) {
    return sortSubmissionsNewestFirst(records);
  }

  const nonDemo = records.filter((sub) => {
    if (!sub || (sub as any).isSampleData === true) return false;
    // Also reject unowned legacy demo specimen entries in Firebase mode
    return Boolean(getSubmissionOwnerUid(sub));
  });

  if (isAdmin) {
    return sortSubmissionsNewestFirst(nonDemo);
  }

  if (!isValidSubmissionAuthUid(authUid)) {
    return [];
  }

  const cleanUid = authUid.trim();
  return sortSubmissionsNewestFirst(
    nonDemo.filter((sub) => getSubmissionOwnerUid(sub) === cleanUid)
  );
}

export function readStoredSubmissions(
  storage: StorageLike | undefined,
  storageKey: string
): ExistingJewellerySubmission[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeStoredSubmissions(
  storage: StorageLike | undefined,
  storageKey: string,
  entries: ExistingJewellerySubmission[]
): void {
  if (!storage) return;
  try {
    storage.setItem(storageKey, JSON.stringify(entries));
  } catch {}
}

/**
 * Clears UID-scoped and admin Existing Jewellery caches on logout or account switch.
 */
export function clearExistingSubmissionsCaches(
  storage: StorageLike | undefined,
  uid?: string | null,
  options?: { isFirebaseConfigured?: boolean }
): void {
  if (!storage) return;
  try {
    storage.removeItem(EXISTING_SUBMISSIONS_ADMIN_CACHE_KEY);

    if (options?.isFirebaseConfigured !== false) {
      storage.removeItem(EXISTING_SUBMISSIONS_DEMO_KEY);
    }

    if (uid && uid.trim()) {
      storage.removeItem(getUserSubmissionsCacheKey(uid.trim()));
    }

    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(`${EXISTING_SUBMISSIONS_DEMO_KEY}_`)) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach((k) => storage.removeItem(k));
    }
  } catch {}
}

export function stripUndefinedSubmissionFields<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

export function mergeUpdatedSubmissionStatus(
  list: ExistingJewellerySubmission[],
  id: string,
  newStatus: ExistingJewellerySubmission['status'],
  staffNotes?: string
): ExistingJewellerySubmission[] {
  return list.map((sub) => {
    if (sub.id !== id) return sub;
    return {
      ...sub,
      status: newStatus,
      ...(staffNotes !== undefined ? { staffNotes } : {}),
    };
  });
}

export function resolveAttachmentMimeType(file: { name: string; type?: string }): string {
  const rawType = typeof file.type === 'string' ? file.type.trim().toLowerCase() : '';
  if (rawType) {
    return rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  }
  const ext = (file.name.split('.').pop() || '').trim().toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'heic':
      return 'image/heic';
    case 'heif':
      return 'image/heif';
    case 'pdf':
      return 'application/pdf';
    default:
      return '';
  }
}

export function validateAttachmentFiles(
  files: Array<{ name: string; type?: string; size: number }>
): { valid: true } | { valid: false; error: string } {
  if (!Array.isArray(files) || files.length === 0) {
    return { valid: true };
  }

  if (files.length > MAX_ATTACHMENTS_PER_SUBMISSION) {
    return {
      valid: false,
      error: `You can attach up to ${MAX_ATTACHMENTS_PER_SUBMISSION} files per submission.`,
    };
  }

  for (const file of files) {
    const fileName = typeof file?.name === 'string' ? file.name.trim() : '';
    if (!fileName) {
      return { valid: false, error: 'Each attached file must have a valid filename.' };
    }

    const size = Number(file?.size);
    if (!Number.isFinite(size) || size <= 0) {
      return {
        valid: false,
        error: `File "${fileName}" is empty and cannot be uploaded.`,
      };
    }

    if (size > MAX_ATTACHMENT_SIZE_BYTES) {
      return {
        valid: false,
        error: `File "${fileName}" exceeds the 10 MB size limit.`,
      };
    }

    const rawMime = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
    const ext = (fileName.split('.').pop() || '').trim().toLowerCase();

    if (rawMime) {
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(rawMime)) {
        return {
          valid: false,
          error: `Unsupported file type for "${fileName}". Only PNG, JPG, WEBP, HEIC, or PDF files are permitted.`,
        };
      }
    } else if (!ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) {
      return {
        valid: false,
        error: `Unsupported file format for "${fileName}". Only PNG, JPG, WEBP, HEIC, or PDF files are permitted.`,
      };
    }
  }

  return { valid: true };
}

export function sanitizeAttachmentFileName(originalName: string): string {
  const baseName = originalName.replace(/^.*[\\/]/, '').trim() || 'attachment';
  const cleaned = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.');
  return cleaned.slice(0, 96) || 'attachment';
}

export function buildSafeAttachmentStoragePath(
  uid: string,
  submissionId: string,
  originalName: string,
  index = 0
): string {
  if (!isValidSubmissionAuthUid(uid)) {
    throw new Error('Authenticated user UID is required for attachment upload.');
  }
  const cleanSubId = submissionId.trim();
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(cleanSubId)) {
    throw new Error('Valid submission ID is required for attachment storage path.');
  }
  const safeName = sanitizeAttachmentFileName(originalName);
  return `submissions/${uid.trim()}/${cleanSubId}/${Date.now()}-${index}-${safeName}`;
}

export function isAttachmentPathOwnedBySubmission(
  storagePath: string,
  ownerUid?: string | null,
  submissionId?: string | null
): boolean {
  if (typeof storagePath !== 'string' || !storagePath.trim()) return false;
  if (storagePath.includes('..') || storagePath.includes('\\')) return false;

  const segments = storagePath.split('/');
  if (segments.length !== 4 || segments[0] !== 'submissions') {
    return false;
  }

  const [, pathUid, pathSubId, fileName] = segments;
  if (!isValidSubmissionAuthUid(pathUid) || !pathSubId || !fileName) {
    return false;
  }

  if (ownerUid && pathUid !== ownerUid.trim()) {
    return false;
  }
  if (submissionId && pathSubId !== submissionId.trim()) {
    return false;
  }

  return true;
}

export function sanitizeAttachmentMetadata(
  attachment: Partial<ExistingJewelleryAttachment>,
  ownerUid: string,
  submissionId: string
): ExistingJewelleryAttachment | null {
  if (!attachment || typeof attachment !== 'object') return null;
  if (
    typeof attachment.storagePath !== 'string' ||
    !isAttachmentPathOwnedBySubmission(attachment.storagePath, ownerUid, submissionId)
  ) {
    return null;
  }

  const contentType =
    typeof attachment.contentType === 'string'
      ? attachment.contentType.trim().toLowerCase()
      : '';
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(contentType)) {
    return null;
  }

  const sizeBytes = Number(attachment.sizeBytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
    return null;
  }

  const name =
    typeof attachment.name === 'string' && attachment.name.trim()
      ? attachment.name.trim().slice(0, 140)
      : 'attachment';

  const id =
    typeof attachment.id === 'string' && attachment.id.trim()
      ? attachment.id.trim()
      : `att-${Date.now()}`;

  return {
    id,
    name,
    contentType,
    sizeBytes: Math.round(sizeBytes),
    storagePath: attachment.storagePath,
  };
}
