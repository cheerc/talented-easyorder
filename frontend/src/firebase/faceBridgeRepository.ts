import { getAuth, type User } from 'firebase/auth';
import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  limit,
  query,
  serverTimestamp,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import {
  FACE_ACTIVE_BINDING_STATES,
  FACE_STAFF_BINDING_BUSINESS_LIMIT,
  FACE_STAFF_BINDING_PROBE_LIMIT,
  FaceBridgeDecodeError,
  decodeFaceBinding,
  isValidFaceId,
  isValidStudentUuid,
  type FaceBindingRecord,
  type FaceBindingState,
} from '../domain/faceBridge';
import { faceBindingPath, studentPath } from './firestorePaths';

export type FaceBridgeCurrentUser = Pick<User, 'uid' | 'email' | 'emailVerified' | 'providerData'>;

export interface FaceBridgeRepositoryOptions {
  currentUser?: () => FaceBridgeCurrentUser | null;
}

export type FaceBridgeErrorCode =
  | 'UNAUTHORIZED'
  | 'LEASE_LOST'
  | 'REVISION_CONFLICT'
  | 'NOT_FOUND'
  | 'STUDENT_NOT_FOUND'
  | 'LIMIT_EXCEEDED'
  | 'INCOMPLETE_SNAPSHOT'
  | 'UNSUPPORTED_SCHEMA'
  | 'INVALID_INPUT'
  | 'OFFLINE'
  | 'QUOTA_EXCEEDED'
  | 'UNKNOWN_RESULT';

export class FaceBridgeRepositoryError extends Error {
  readonly code: FaceBridgeErrorCode;

  constructor(code: FaceBridgeErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'FaceBridgeRepositoryError';
  }
}

export interface BindEnrollmentInput {
  enrollmentId: string;
  studentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface RevokeBindingInput {
  enrollmentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface RemoveBindingInput {
  enrollmentId: string;
  expectedBindingRevision: number;
  leaseEpoch: number;
}

export interface FaceBindingMutationResult {
  enrollmentId: string;
  state: Exclude<FaceBindingState, 'pending'>;
  studentId: string | null;
  bindingRevision: number;
}

function getCurrentUser(): FaceBridgeCurrentUser | null {
  try {
    return getAuth().currentUser;
  } catch {
    return null;
  }
}

function assertAuthenticated(options: FaceBridgeRepositoryOptions): void {
  const user = options.currentUser ? options.currentUser() : getCurrentUser();
  if (!user
    || !user.uid
    || !user.email
    || user.emailVerified !== true
    || !user.providerData.some(provider => provider.providerId === 'google.com')) {
    throw new FaceBridgeRepositoryError('UNAUTHORIZED', '需要已驗證的 Google 操作員身分');
  }
}

function assertServerConfirmed(snapshot: { metadata: { fromCache: boolean; hasPendingWrites: boolean } }): void {
  if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) {
    throw new FaceBridgeRepositoryError('INCOMPLETE_SNAPSHOT', '刷臉綁定資料含快取或未確認的本機寫入，請重新載入');
  }
}

function errorCodeOf(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

function classifyReadError(error: unknown): FaceBridgeRepositoryError {
  if (error instanceof FaceBridgeRepositoryError) return error;
  if (error instanceof FaceBridgeDecodeError) {
    return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', `${error.message}，請聯絡維護者`);
  }
  const code = errorCodeOf(error);
  if (code.includes('permission-denied')) {
    return new FaceBridgeRepositoryError('LEASE_LOST', '目前沒有有效的櫃台使用權，無法讀取刷臉綁定資料。請確認登入狀態或重新取得使用權。');
  }
  if (code.includes('unauthenticated')) {
    return new FaceBridgeRepositoryError('UNAUTHORIZED', '請重新登入 Google 操作員帳號');
  }
  if (code.includes('resource-exhausted')) {
    return new FaceBridgeRepositoryError('QUOTA_EXCEEDED', '目前讀取次數已達服務限制，請稍後再試');
  }
  if (code.includes('unavailable') || code.includes('deadline-exceeded') || code.includes('cancelled')) {
    return new FaceBridgeRepositoryError('OFFLINE', '無法連線確認刷臉綁定資料，請檢查網路後重試');
  }
  return new FaceBridgeRepositoryError('UNKNOWN_RESULT', '無法從伺服器確認刷臉綁定資料');
}

function assertRevisionAndEpoch(enrollmentId: string, expectedBindingRevision: number, leaseEpoch: number): void {
  if (!isValidFaceId(enrollmentId)) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉註冊識別格式不正確');
  }
  if (!Number.isSafeInteger(expectedBindingRevision) || expectedBindingRevision < 1) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '綁定版本不正確');
  }
  if (!Number.isSafeInteger(leaseEpoch) || leaseEpoch < 0) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '櫃台使用權資訊不正確');
  }
}

/**
 * Read-only diagnostic when a staff binding update fails with `permission-denied`.
 * Never retries the write; inspects server state to tell the operator whether the
 * binding changed while the dialog was open, the target student is missing, or
 * the counter lease is invalid / expired / stale.
 */
async function diagnoseDeniedBindingUpdate(
  db: Firestore,
  enrollmentId: string,
  expectedBindingRevision: number,
  targetStudentId: string | null,
): Promise<FaceBridgeRepositoryError> {
  try {
    const snap = await getDocFromServer(doc(db, faceBindingPath(enrollmentId)));
    assertServerConfirmed(snap);
    if (!snap.exists()) {
      return new FaceBridgeRepositoryError('NOT_FOUND', '找不到這筆刷臉註冊紀錄，可能已被移除。');
    }
    const current = decodeFaceBinding(snap.id, snap.data());
    if (current.state === 'removed') {
      return new FaceBridgeRepositoryError('REVISION_CONFLICT', '這筆刷臉註冊已被移除，請重新確認清單內容。');
    }
    if (current.bindingRevision !== expectedBindingRevision) {
      return new FaceBridgeRepositoryError(
        'REVISION_CONFLICT',
        '這筆刷臉註冊的資料在確認期間已有變動，請重新確認最新內容後再操作。',
      );
    }
    if (targetStudentId !== null) {
      const studentSnap = await getDocFromServer(doc(db, studentPath(targetStudentId)));
      assertServerConfirmed(studentSnap);
      if (!studentSnap.exists()) {
        return new FaceBridgeRepositoryError('STUDENT_NOT_FOUND', '找不到所選的學生帳戶，請重新載入名單。');
      }
    }
    // Binding revision matched and student exists, so commandHolder(leaseEpoch) rejected it (stale epoch / lost lease).
    return new FaceBridgeRepositoryError('LEASE_LOST', '目前沒有有效的櫃台使用權，無法儲存變更。請重新取得使用權後再試。');
  } catch (probeError) {
    if (probeError instanceof FaceBridgeRepositoryError) return probeError;
    if (probeError instanceof FaceBridgeDecodeError) {
      return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', `${probeError.message}，請聯絡維護者`);
    }
    const probeCode = errorCodeOf(probeError);
    if (probeCode.includes('permission-denied')) {
      return new FaceBridgeRepositoryError('LEASE_LOST', '目前沒有有效的櫃台使用權，無法儲存變更。請重新取得使用權後再試。');
    }
    if (probeCode.includes('unauthenticated')) {
      return new FaceBridgeRepositoryError('UNAUTHORIZED', '請重新登入 Google 操作員帳號');
    }
    return new FaceBridgeRepositoryError('LEASE_LOST', '無法儲存變更：櫃台使用權可能已失效或資料已變動，請重新載入確認。');
  }
}

async function classifyWriteError(
  db: Firestore,
  error: unknown,
  enrollmentId: string,
  expectedBindingRevision: number,
  targetStudentId: string | null,
): Promise<FaceBridgeRepositoryError> {
  if (error instanceof FaceBridgeRepositoryError) return error;
  const code = errorCodeOf(error);
  if (code.includes('not-found')) {
    return new FaceBridgeRepositoryError('NOT_FOUND', '找不到這筆刷臉註冊紀錄，可能已被移除。');
  }
  if (code.includes('permission-denied')) {
    return diagnoseDeniedBindingUpdate(db, enrollmentId, expectedBindingRevision, targetStudentId);
  }
  if (code.includes('unauthenticated')) {
    return new FaceBridgeRepositoryError('UNAUTHORIZED', '請重新登入 Google 操作員帳號');
  }
  if (code.includes('resource-exhausted')) {
    return new FaceBridgeRepositoryError('QUOTA_EXCEEDED', '目前寫入次數已達服務限制，請稍後再試');
  }
  if (code.includes('unavailable') || code.includes('deadline-exceeded') || code.includes('cancelled')) {
    return new FaceBridgeRepositoryError('OFFLINE', '無法連線儲存刷臉綁定變更，請重新載入確認最新狀態');
  }
  return new FaceBridgeRepositoryError('UNKNOWN_RESULT', '儲存刷臉綁定變更時發生未預期的錯誤，請重新載入確認最新狀態');
}

/**
 * Lists non-removed face bindings (`pending`, `bound`, `revoked`) from the server (Spec §3.7).
 * Probes with `limit(101)` (business limit 100): returning 101 fails closed with `LIMIT_EXCEEDED`
 * rather than treating a truncated list as complete. `removed` tombstones are excluded before the limit.
 */
export async function listBindings(
  db: Firestore,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingRecord[]> {
  try {
    assertAuthenticated(options);
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'faceBindings'),
        where('state', 'in', [...FACE_ACTIVE_BINDING_STATES]),
        limit(FACE_STAFF_BINDING_PROBE_LIMIT),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);

    if (snapshot.size > FACE_STAFF_BINDING_BUSINESS_LIMIT) {
      throw new FaceBridgeRepositoryError(
        'LIMIT_EXCEEDED',
        `刷臉綁定數量已超過 ${FACE_STAFF_BINDING_BUSINESS_LIMIT} 筆上限，無法顯示完整清單，請先清理不需要的綁定或聯絡維護者。`,
      );
    }

    const bindings: FaceBindingRecord[] = [];
    for (const docSnap of snapshot.docs) {
      const decoded = decodeFaceBinding(docSnap.id, docSnap.data());
      if (decoded.state === 'removed') {
        throw new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', '刷臉綁定查詢結果包含異常狀態，請聯絡維護者');
      }
      bindings.push(decoded);
    }

    bindings.sort((a, b) => (b.requestedAtMs - a.requestedAtMs) || a.enrollmentId.localeCompare(b.enrollmentId));
    return bindings;
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readBinding(
  db: Firestore,
  enrollmentId: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingRecord | null> {
  try {
    assertAuthenticated(options);
    if (!isValidFaceId(enrollmentId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉註冊識別格式不正確');
    }
    const snapshot = await getDocFromServer(doc(db, faceBindingPath(enrollmentId)));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeFaceBinding(snapshot.id, snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Confirms or rebinds a face enrollment to a student using the exact `expectedBindingRevision`
 * seen by the operator and the current `leaseEpoch`. Never auto-retries with a newer revision.
 */
export async function bindEnrollment(
  db: Firestore,
  input: BindEnrollmentInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  try {
    assertAuthenticated(options);
    assertRevisionAndEpoch(input.enrollmentId, input.expectedBindingRevision, input.leaseEpoch);
    if (!isValidStudentUuid(input.studentId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '學生帳戶識別格式不正確');
    }
    const nextRevision = input.expectedBindingRevision + 1;
    await updateDoc(doc(db, faceBindingPath(input.enrollmentId)), {
      state: 'bound',
      studentId: input.studentId,
      bindingRevision: nextRevision,
      decisionLeaseEpoch: input.leaseEpoch,
      decidedAt: serverTimestamp(),
    });
    return {
      enrollmentId: input.enrollmentId,
      state: 'bound',
      studentId: input.studentId,
      bindingRevision: nextRevision,
    };
  } catch (error) {
    throw await classifyWriteError(db, error, input.enrollmentId, input.expectedBindingRevision, input.studentId);
  }
}

/**
 * Revokes a face binding using the exact `expectedBindingRevision` and current `leaseEpoch`.
 * Never auto-retries with a newer revision.
 */
export async function revokeBinding(
  db: Firestore,
  input: RevokeBindingInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  try {
    assertAuthenticated(options);
    assertRevisionAndEpoch(input.enrollmentId, input.expectedBindingRevision, input.leaseEpoch);
    const nextRevision = input.expectedBindingRevision + 1;
    await updateDoc(doc(db, faceBindingPath(input.enrollmentId)), {
      state: 'revoked',
      studentId: null,
      bindingRevision: nextRevision,
      decisionLeaseEpoch: input.leaseEpoch,
      decidedAt: serverTimestamp(),
    });
    return {
      enrollmentId: input.enrollmentId,
      state: 'revoked',
      studentId: null,
      bindingRevision: nextRevision,
    };
  } catch (error) {
    throw await classifyWriteError(db, error, input.enrollmentId, input.expectedBindingRevision, null);
  }
}

/**
 * Marks a face binding as a `removed` tombstone (clearing `label`, `codeHint`, `studentId`)
 * using the exact `expectedBindingRevision` and current `leaseEpoch`. Never auto-retries.
 */
export async function removeBinding(
  db: Firestore,
  input: RemoveBindingInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  try {
    assertAuthenticated(options);
    assertRevisionAndEpoch(input.enrollmentId, input.expectedBindingRevision, input.leaseEpoch);
    const nextRevision = input.expectedBindingRevision + 1;
    await updateDoc(doc(db, faceBindingPath(input.enrollmentId)), {
      state: 'removed',
      label: '',
      codeHint: '',
      studentId: null,
      bindingRevision: nextRevision,
      decisionLeaseEpoch: input.leaseEpoch,
      decidedAt: serverTimestamp(),
    });
    return {
      enrollmentId: input.enrollmentId,
      state: 'removed',
      studentId: null,
      bindingRevision: nextRevision,
    };
  } catch (error) {
    throw await classifyWriteError(db, error, input.enrollmentId, input.expectedBindingRevision, null);
  }
}

export function createFaceBridgeRepository(
  db: Firestore,
  options: FaceBridgeRepositoryOptions = {},
) {
  return {
    listBindings: () => listBindings(db, options),
    readBinding: (enrollmentId: string) => readBinding(db, enrollmentId, options),
    bindEnrollment: (input: BindEnrollmentInput) => bindEnrollment(db, input, options),
    revokeBinding: (input: RevokeBindingInput) => revokeBinding(db, input, options),
    removeBinding: (input: RemoveBindingInput) => removeBinding(db, input, options),
  };
}
