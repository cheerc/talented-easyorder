import { getAuth, type User } from 'firebase/auth';
import { STUDENT_CODE_REGEX } from '../domain/student';
import {
  Timestamp,
  collection,
  deleteField,
  doc,
  documentId,
  getDocFromServer,
  getDocsFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import {
  FACE_ACTIVE_BINDING_STATES,
  FACE_LIVE_PENDING_LIMIT,
  FACE_RECENT_EVENTS_LIMIT,
  FACE_SCHEMA_VERSION,
  FACE_SHA256_HEX_REGEX,
  FACE_STAFF_BINDING_BUSINESS_LIMIT,
  FACE_STAFF_BINDING_PROBE_LIMIT,
  FACE_STUDENT_BINDINGS_LIMIT,
  FACE_STUDENT_BINDINGS_PROBE_LIMIT,
  FACE_STUDENT_DAY_ORDERS_LIMIT,
  FACE_STUDENT_DAY_ORDERS_PROBE_LIMIT,
  FACE_SWEEP_PAGE_LIMIT,
  FaceBridgeDecodeError,
  decodeFaceBinding,
  decodeFaceDevice,
  decodeFaceOrderEvent,
  decodeFaceStation,
  isValidFaceId,
  isValidStudentUuid,
  type FaceBindingRecord,
  type FaceBindingState,
  type FaceDeviceRecord,
  type FaceOrderEventRecord,
  type FaceResultCode,
  type FaceStationRecord,
} from '../domain/faceBridge';
import { decodeCloudDayRecord, type CloudDayRecord } from './cloudDayVendorRepository';
import { decodeCloudOrderTransaction, type CloudOrderTransactionRecord } from './cloudOrderRepository';
import { decodeCloudStudentRecord, type CloudStudentRecord } from './cloudStudentRepository';
import {
  dataHeadPath,
  dayPath,
  faceBindingPath,
  faceDevicePath,
  faceOrderEventPath,
  faceStationPath,
  studentPath,
} from './firestorePaths';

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

export interface UnbindBindingInput {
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
  state: Extract<FaceBindingState, 'bound' | 'pending' | 'removed'>;
  studentId: string | null;
  bindingRevision: number;
}

export interface FaceEventPageCursor {
  seconds: number;
  nanoseconds: number;
  eventId: string;
}

export interface FaceEventPage {
  events: FaceOrderEventRecord[];
  nextCursor: FaceEventPageCursor | null;
  hasMore: boolean;
}

export interface ClaimOrderEventInput {
  eventId: string;
  commandId: string;
  transactionId: string;
  studentFingerprint: string;
  bindingRevision: number;
  datasetId: string;
  leaseEpoch: number;
}

export type ClaimOrderEventResult =
  | { status: 'claimed' }
  | { status: 'already-claimed'; event: FaceOrderEventRecord }
  | { status: 'already-final'; event: FaceOrderEventRecord }
  | { status: 'not-found' };

export type WriteEventResultInput = {
  eventId: string;
  leaseEpoch: number;
} & (
  | {
      state: 'accepted';
      code: 'ORDERED';
      commandId: string;
      transactionId: string;
    }
  | {
      state: 'uncertain';
      code: 'OUTCOME_UNKNOWN';
      commandId: null;
      transactionId: null;
    }
  | {
      state: 'rejected';
      code: Exclude<FaceResultCode, 'ORDERED' | 'OUTCOME_UNKNOWN'>;
      commandId: null;
      transactionId: null;
    }
);

export type WriteEventResultOutcome =
  | { status: 'written' }
  | { status: 'already-final'; event: FaceOrderEventRecord }
  | { status: 'already-uncertain'; event: FaceOrderEventRecord }
  | { status: 'conflict-claimed'; event: FaceOrderEventRecord }
  | { status: 'not-found' };

export interface FaceStudentDayOrdersResult {
  transactions: CloudOrderTransactionRecord[];
  overflow: boolean;
}

export interface FaceStudentBindingsResult {
  bindings: FaceBindingRecord[];
  overflow: boolean;
}

export interface FaceDataHeadSnapshot {
  datasetId: string;
  goLiveDate: string;
  maintenance: boolean;
  seq: number;
}

export interface SubscribePendingEventsInput {
  createdAfterMs: number;
  cursor?: FaceEventPageCursor | null;
  pageSize?: number;
}

export interface ListSweepEventsInput {
  state: 'pending' | 'uncertain';
  cursor?: FaceEventPageCursor | null;
  pageSize?: number;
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
  if (code === 'UNSUPPORTED_SCHEMA') {
    const message = error instanceof Error && error.message ? error.message : '資料格式異常，請聯絡維護者';
    return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', message);
  }
  if (code.includes('permission-denied')) {
    return new FaceBridgeRepositoryError('LEASE_LOST', '目前無法讀取刷臉綁定資料：可能有其他人已登入，或登入已失效。請重新登入後再試。');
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

function classifyBridgeWriteError(error: unknown): FaceBridgeRepositoryError {
  if (error instanceof FaceBridgeRepositoryError) return error;
  if (error instanceof FaceBridgeDecodeError) {
    return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', `${error.message}，請聯絡維護者`);
  }
  const code = errorCodeOf(error);
  if (code.includes('not-found')) {
    return new FaceBridgeRepositoryError('NOT_FOUND', '找不到對應的刷臉事件或工作站資料');
  }
  if (code.includes('permission-denied')) {
    return new FaceBridgeRepositoryError('LEASE_LOST', '目前無法寫入刷臉橋接資料：登入狀態已失效或條件不符');
  }
  if (code.includes('aborted')) {
    return new FaceBridgeRepositoryError('REVISION_CONFLICT', '刷臉橋接寫入發生並行衝突，請重新確認伺服器狀態');
  }
  if (code.includes('unauthenticated')) {
    return new FaceBridgeRepositoryError('UNAUTHORIZED', '請重新登入 Google 操作員帳號');
  }
  if (code.includes('resource-exhausted')) {
    return new FaceBridgeRepositoryError('QUOTA_EXCEEDED', '目前寫入次數已達服務限制，請稍後再試');
  }
  if (code.includes('unavailable') || code.includes('deadline-exceeded') || code.includes('cancelled')) {
    return new FaceBridgeRepositoryError('OFFLINE', '無法連線寫入刷臉橋接資料，請檢查網路後重試');
  }
  return new FaceBridgeRepositoryError('UNKNOWN_RESULT', '無法從伺服器確認刷臉橋接寫入結果');
}

function assertRevisionAndEpoch(enrollmentId: string, expectedBindingRevision: number, leaseEpoch: number): void {
  if (!isValidFaceId(enrollmentId)) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉註冊識別格式不正確');
  }
  if (!Number.isSafeInteger(expectedBindingRevision) || expectedBindingRevision < 1) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '綁定版本不正確');
  }
  if (!Number.isSafeInteger(leaseEpoch) || leaseEpoch < 0) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '操作階段資訊不正確');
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
  deniedOnCommit: boolean,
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
    if (!deniedOnCommit) {
      return new FaceBridgeRepositoryError('UNKNOWN_RESULT', '儲存刷臉綁定變更時發生並行衝突，請重新載入確認最新狀態');
    }
    // Binding revision matched and student exists, so commandHolder(leaseEpoch) rejected it (stale epoch / lost lease).
    return new FaceBridgeRepositoryError('LEASE_LOST', '無法儲存變更：可能有其他人已登入，或登入已失效。請重新登入後再試。');
  } catch (probeError) {
    if (probeError instanceof FaceBridgeRepositoryError) return probeError;
    if (probeError instanceof FaceBridgeDecodeError) {
      return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', `${probeError.message}，請聯絡維護者`);
    }
    const probeCode = errorCodeOf(probeError);
    if (probeCode.includes('permission-denied')) {
      return new FaceBridgeRepositoryError('LEASE_LOST', '無法儲存變更：可能有其他人已登入，或登入已失效。請重新登入後再試。');
    }
    if (probeCode.includes('unauthenticated')) {
      return new FaceBridgeRepositoryError('UNAUTHORIZED', '請重新登入 Google 操作員帳號');
    }
    if (probeCode.includes('resource-exhausted')) {
      return new FaceBridgeRepositoryError('QUOTA_EXCEEDED', '目前讀取次數已達服務限制，請稍後再試');
    }
    if (probeCode.includes('unavailable') || probeCode.includes('deadline-exceeded') || probeCode.includes('cancelled')) {
      return new FaceBridgeRepositoryError('OFFLINE', '無法連線確認刷臉綁定資料，請檢查網路後重試');
    }
    return new FaceBridgeRepositoryError('UNKNOWN_RESULT', '無法從伺服器確認刷臉綁定變更結果，請重新載入確認最新狀態');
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
  if (error instanceof FaceBridgeDecodeError) {
    return new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', `${error.message}，請聯絡維護者`);
  }
  const code = errorCodeOf(error);
  if (code.includes('not-found')) {
    return new FaceBridgeRepositoryError('NOT_FOUND', '找不到這筆刷臉註冊紀錄，可能已被移除。');
  }
  if (code.includes('permission-denied')) {
    return diagnoseDeniedBindingUpdate(db, enrollmentId, expectedBindingRevision, targetStudentId, true);
  }
  if (code.includes('aborted')) {
    return diagnoseDeniedBindingUpdate(db, enrollmentId, expectedBindingRevision, targetStudentId, false);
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
 * Server-confirmed single-attempt transaction for staff binding updates.
 * Never queues writes offline (Web SDK transactions fail immediately when offline),
 * completes all reads before writing, verifies the exact `expectedBindingRevision`
 * seen by the operator, and writes `expectedBindingRevision + 1` with `leaseEpoch`
 * so Firestore Rules remain the authority and revisions are never auto-retried.
 */
async function commitStaffBindingUpdate(
  db: Firestore,
  enrollmentId: string,
  expectedBindingRevision: number,
  leaseEpoch: number,
  targetStudentId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  const bindingRef = doc(db, faceBindingPath(enrollmentId));
  const studentRef = targetStudentId !== null ? doc(db, studentPath(targetStudentId)) : null;

  // Preflight server read ensures the SDK SyncEngine is online (disableNetwork / offline fails
  // closed immediately as OFFLINE) before starting the single-attempt server transaction.
  const preflightSnap = await getDocFromServer(bindingRef);
  assertServerConfirmed(preflightSnap);
  if (!preflightSnap.exists()) {
    throw new FaceBridgeRepositoryError('NOT_FOUND', '找不到這筆刷臉註冊紀錄，可能已被移除。');
  }
  const preflight = decodeFaceBinding(preflightSnap.id, preflightSnap.data());
  if (preflight.state === 'removed') {
    throw new FaceBridgeRepositoryError('REVISION_CONFLICT', '這筆刷臉註冊已被移除，請重新確認清單內容。');
  }
  if (preflight.bindingRevision !== expectedBindingRevision) {
    throw new FaceBridgeRepositoryError(
      'REVISION_CONFLICT',
      '這筆刷臉註冊的資料在確認期間已有變動，請重新確認最新內容後再操作。',
    );
  }

  await runTransaction(db, async tx => {
    const bindingSnap = await tx.get(bindingRef);
    const studentSnap = studentRef ? await tx.get(studentRef) : null;

    if (!bindingSnap.exists()) {
      throw new FaceBridgeRepositoryError('NOT_FOUND', '找不到這筆刷臉註冊紀錄，可能已被移除。');
    }
    const current = decodeFaceBinding(bindingSnap.id, bindingSnap.data());
    if (current.state === 'removed') {
      throw new FaceBridgeRepositoryError('REVISION_CONFLICT', '這筆刷臉註冊已被移除，請重新確認清單內容。');
    }
    if (current.bindingRevision !== expectedBindingRevision) {
      throw new FaceBridgeRepositoryError(
        'REVISION_CONFLICT',
        '這筆刷臉註冊的資料在確認期間已有變動，請重新確認最新內容後再操作。',
      );
    }
    if (studentSnap && !studentSnap.exists()) {
      throw new FaceBridgeRepositoryError('STUDENT_NOT_FOUND', '找不到所選的學生帳戶，請重新載入名單。');
    }

    let snapshotFields: { studentCode?: string } = {};
    if (studentSnap) {
      const studentCode: unknown = studentSnap.data()?.studentCode;
      if (typeof studentCode !== 'string' || !STUDENT_CODE_REGEX.test(studentCode)) {
        throw new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', '所選學生的帳號編號格式異常。');
      }
      snapshotFields = { studentCode };
    }

    tx.update(bindingRef, {
      ...payload,
      ...snapshotFields,
      bindingRevision: expectedBindingRevision + 1,
      decisionLeaseEpoch: leaseEpoch,
      decidedAt: serverTimestamp(),
    });
  }, { maxAttempts: 1 });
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
    await commitStaffBindingUpdate(
      db,
      input.enrollmentId,
      input.expectedBindingRevision,
      input.leaseEpoch,
      input.studentId,
      {
        state: 'bound',
        studentId: input.studentId,
      },
    );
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
 * Unbinds a face binding (`bound`/legacy `revoked` → `pending`, `studentId` cleared) using the exact
 * `expectedBindingRevision` and current `leaseEpoch`. Never auto-retries with a newer revision.
 */
export async function unbindBinding(
  db: Firestore,
  input: UnbindBindingInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceBindingMutationResult> {
  try {
    assertAuthenticated(options);
    assertRevisionAndEpoch(input.enrollmentId, input.expectedBindingRevision, input.leaseEpoch);
    const nextRevision = input.expectedBindingRevision + 1;
    await commitStaffBindingUpdate(
      db,
      input.enrollmentId,
      input.expectedBindingRevision,
      input.leaseEpoch,
      null,
      {
        state: 'pending',
        studentId: null,
        studentCode: deleteField(),
      },
    );
    return {
      enrollmentId: input.enrollmentId,
      state: 'pending',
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
    await commitStaffBindingUpdate(
      db,
      input.enrollmentId,
      input.expectedBindingRevision,
      input.leaseEpoch,
      null,
      {
        state: 'removed',
        label: '',
        codeHint: '',
        studentId: null,
        studentCode: deleteField(),
      },
    );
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

const DATE_ID_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function assertLeaseEpoch(leaseEpoch: number): void {
  if (!Number.isSafeInteger(leaseEpoch) || leaseEpoch < 0) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '操作階段資訊不正確');
  }
}

function assertDateId(dayId: string): void {
  if (typeof dayId !== 'string' || !DATE_ID_REGEX.test(dayId)) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '營業日格式不正確');
  }
}

function extractEventCursor(docSnap: QueryDocumentSnapshot): FaceEventPageCursor {
  const rawCreatedAt = docSnap.data().createdAt;
  if (!(rawCreatedAt instanceof Timestamp)) {
    throw new FaceBridgeDecodeError('createdAt 必須是伺服器時間戳記');
  }
  return {
    seconds: rawCreatedAt.seconds,
    nanoseconds: rawCreatedAt.nanoseconds,
    eventId: docSnap.id,
  };
}

function validateCursor(cursor: FaceEventPageCursor | null | undefined): FaceEventPageCursor | null {
  if (cursor === undefined || cursor === null) return null;
  if (!Number.isSafeInteger(cursor.seconds)
    || !Number.isSafeInteger(cursor.nanoseconds)
    || cursor.nanoseconds < 0
    || cursor.nanoseconds >= 1_000_000_000
    || !isValidFaceId(cursor.eventId)) {
    throw new FaceBridgeRepositoryError('INVALID_INPUT', '事件分頁游標格式不正確');
  }
  return cursor;
}

function decodeDataHeadSnapshot(value: unknown): FaceDataHeadSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new FaceBridgeDecodeError('雲端資料狀態格式異常');
  }
  const record = value as Record<string, unknown>;
  const keys = ['schemaVersion', 'datasetId', 'seq', 'lastCommandId', 'maintenance', 'goLiveDate', 'updatedAt'];
  const actualKeys = Object.keys(record);
  if (actualKeys.length !== keys.length
    || !keys.every(k => Object.prototype.hasOwnProperty.call(record, k))
    || record.schemaVersion !== 1
    || typeof record.datasetId !== 'string'
    || record.datasetId.length === 0
    || typeof record.seq !== 'number'
    || !Number.isSafeInteger(record.seq)
    || record.seq < 0
    || (record.lastCommandId !== null && typeof record.lastCommandId !== 'string')
    || typeof record.maintenance !== 'boolean'
    || typeof record.goLiveDate !== 'string'
    || !DATE_ID_REGEX.test(record.goLiveDate)
    || !(record.updatedAt instanceof Timestamp)) {
    throw new FaceBridgeDecodeError('雲端資料狀態格式異常');
  }
  return {
    datasetId: record.datasetId,
    goLiveDate: record.goLiveDate,
    maintenance: record.maintenance,
    seq: record.seq,
  };
}

export async function readDevice(
  db: Firestore,
  deviceUid: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceDeviceRecord | null> {
  try {
    assertAuthenticated(options);
    if (typeof deviceUid !== 'string' || deviceUid.length === 0 || deviceUid.includes('/')) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉裝置識別格式不正確');
    }
    const snapshot = await getDocFromServer(doc(db, faceDevicePath(deviceUid)));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeFaceDevice(snapshot.id, snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readStation(
  db: Firestore,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceStationRecord | null> {
  try {
    assertAuthenticated(options);
    const snapshot = await getDocFromServer(doc(db, faceStationPath()));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeFaceStation(snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readOrderEvent(
  db: Firestore,
  eventId: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceOrderEventRecord | null> {
  try {
    assertAuthenticated(options);
    if (!isValidFaceId(eventId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉事件識別格式不正確');
    }
    const snapshot = await getDocFromServer(doc(db, faceOrderEventPath(eventId)));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeFaceOrderEvent(snapshot.id, snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Online-only server-confirmed heartbeat write (Spec §3.3 / §3.5 / §3.10).
 * Uses a single-attempt transaction (never queues offline in the SDK mutation queue),
 * then reads back `faceStation/current` from server to capture the server-assigned `heartbeatAt`.
 */
export async function writeHeartbeat(
  db: Firestore,
  leaseEpoch: number,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceStationRecord> {
  try {
    assertAuthenticated(options);
    assertLeaseEpoch(leaseEpoch);
    const stationRef = doc(db, faceStationPath());
    // Preflight server read enforces online-only SyncEngine check (disableNetwork fails closed as OFFLINE
    // before any transaction RPC is sent), matching P2's online-only write policy.
    const preflight = await getDocFromServer(stationRef);
    assertServerConfirmed(preflight);
    await runTransaction(db, async tx => {
      tx.set(stationRef, {
        schemaVersion: FACE_SCHEMA_VERSION,
        heartbeatAt: serverTimestamp(),
        leaseEpoch,
      });
    }, { maxAttempts: 1 });
    const snapshot = await getDocFromServer(stationRef);
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) {
      throw new FaceBridgeRepositoryError('UNKNOWN_RESULT', '無法從伺服器讀回刷臉工作站心跳');
    }
    const station = decodeFaceStation(snapshot.data());
    if (station.leaseEpoch !== leaseEpoch) {
      throw new FaceBridgeRepositoryError('LEASE_LOST', '寫入心跳期間操作階段已變更，請重新確認登入狀態');
    }
    return station;
  } catch (error) {
    throw classifyBridgeWriteError(error);
  }
}

/**
 * Online-only single-attempt durable claim transaction (Spec §3.5 step 4).
 * Preflights `getDocFromServer` so offline / `disableNetwork` fails closed immediately as OFFLINE,
 * then reads `faceOrderEvents/{eventId}` inside the transaction and writes `claim` only when
 * `state === 'pending' && claim === null`. Only a server-confirmed `{ status: 'claimed' }`
 * outcome grants one-shot dispatch authority; any thrown error or non-claimed return does not.
 */
export async function claimOrderEvent(
  db: Firestore,
  input: ClaimOrderEventInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<ClaimOrderEventResult> {
  try {
    assertAuthenticated(options);
    if (!isValidFaceId(input.eventId)
      || !isValidStudentUuid(input.commandId)
      || !isValidStudentUuid(input.transactionId)
      || typeof input.studentFingerprint !== 'string'
      || !FACE_SHA256_HEX_REGEX.test(input.studentFingerprint)
      || !Number.isSafeInteger(input.bindingRevision)
      || input.bindingRevision < 1
      || typeof input.datasetId !== 'string'
      || input.datasetId.length === 0) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉事件 claim 欄位格式不正確');
    }
    assertLeaseEpoch(input.leaseEpoch);
    const eventRef = doc(db, faceOrderEventPath(input.eventId));
    const preflight = await getDocFromServer(eventRef);
    assertServerConfirmed(preflight);
    if (!preflight.exists()) {
      return { status: 'not-found' };
    }
    const preflightEvent = decodeFaceOrderEvent(preflight.id, preflight.data());
    if (preflightEvent.state !== 'pending') {
      return { status: 'already-final', event: preflightEvent };
    }
    if (preflightEvent.claim !== null) {
      return { status: 'already-claimed', event: preflightEvent };
    }
    if (preflightEvent.bindingRevision !== input.bindingRevision) {
      throw new FaceBridgeRepositoryError('REVISION_CONFLICT', '刷臉事件綁定版本與請求不符');
    }
    return await runTransaction(db, async tx => {
      const snapshot = await tx.get(eventRef);
      if (!snapshot.exists()) {
        return { status: 'not-found' as const };
      }
      const current = decodeFaceOrderEvent(snapshot.id, snapshot.data());
      if (current.state !== 'pending') {
        return { status: 'already-final' as const, event: current };
      }
      if (current.claim !== null) {
        return { status: 'already-claimed' as const, event: current };
      }
      if (current.bindingRevision !== input.bindingRevision) {
        throw new FaceBridgeRepositoryError('REVISION_CONFLICT', '刷臉事件綁定版本與請求不符');
      }
      tx.update(eventRef, {
        claim: {
          commandId: input.commandId,
          transactionId: input.transactionId,
          studentFingerprint: input.studentFingerprint,
          bindingRevision: input.bindingRevision,
          datasetId: input.datasetId,
          leaseEpoch: input.leaseEpoch,
          claimedAt: serverTimestamp(),
        },
      });
      return { status: 'claimed' as const };
    }, { maxAttempts: 1 });
  } catch (error) {
    throw classifyBridgeWriteError(error);
  }
}

/**
 * Online-only single-attempt event result writer (Spec §3.4 / §3.5).
 * Preflights `getDocFromServer` so offline / `disableNetwork` fails closed immediately as OFFLINE,
 * then enforces state transition invariants inside the transaction under real Firestore Rules:
 * - `rejected` only from unclaimed `pending` (returns `conflict-claimed` if already claimed);
 * - `uncertain` only from claimed `pending`;
 * - `accepted` only from claimed `pending`/`uncertain` with matching IDs (Rules verifies receipt).
 */
export async function writeEventResult(
  db: Firestore,
  input: WriteEventResultInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<WriteEventResultOutcome> {
  try {
    assertAuthenticated(options);
    if (!isValidFaceId(input.eventId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '刷臉事件識別格式不正確');
    }
    assertLeaseEpoch(input.leaseEpoch);
    if (input.state === 'accepted') {
      if (!isValidStudentUuid(input.commandId) || !isValidStudentUuid(input.transactionId)) {
        throw new FaceBridgeRepositoryError('INVALID_INPUT', '已接受事件結果缺少合法命令或交易編號');
      }
    }
    const eventRef = doc(db, faceOrderEventPath(input.eventId));
    const preflight = await getDocFromServer(eventRef);
    assertServerConfirmed(preflight);
    if (!preflight.exists()) {
      return { status: 'not-found' };
    }
    const preflightEvent = decodeFaceOrderEvent(preflight.id, preflight.data());
    if (input.state === 'rejected') {
      if (preflightEvent.claim !== null) return { status: 'conflict-claimed', event: preflightEvent };
      if (preflightEvent.state !== 'pending') return { status: 'already-final', event: preflightEvent };
    } else if (input.state === 'uncertain') {
      if (preflightEvent.claim === null) {
        throw new FaceBridgeRepositoryError('INVALID_INPUT', '未 claim 的事件不可標記為不確定');
      }
      if (preflightEvent.state === 'uncertain') return { status: 'already-uncertain', event: preflightEvent };
      if (preflightEvent.state !== 'pending') return { status: 'already-final', event: preflightEvent };
    } else {
      if (preflightEvent.claim === null) {
        throw new FaceBridgeRepositoryError('INVALID_INPUT', '未 claim 的事件不可標記為已接受');
      }
      if (preflightEvent.state === 'accepted' || preflightEvent.state === 'rejected') {
        return { status: 'already-final', event: preflightEvent };
      }
      if (preflightEvent.claim.commandId !== input.commandId || preflightEvent.claim.transactionId !== input.transactionId) {
        throw new FaceBridgeRepositoryError('INVALID_INPUT', '結果命令或交易編號與 claim 不相符');
      }
    }
    return await runTransaction(db, async tx => {
      const snapshot = await tx.get(eventRef);
      if (!snapshot.exists()) {
        return { status: 'not-found' as const };
      }
      const current = decodeFaceOrderEvent(snapshot.id, snapshot.data());
      if (input.state === 'rejected') {
        if (current.claim !== null) {
          return { status: 'conflict-claimed' as const, event: current };
        }
        if (current.state !== 'pending') {
          return { status: 'already-final' as const, event: current };
        }
      } else if (input.state === 'uncertain') {
        if (current.claim === null) {
          throw new FaceBridgeRepositoryError('INVALID_INPUT', '未 claim 的事件不可標記為不確定');
        }
        if (current.state === 'uncertain') {
          return { status: 'already-uncertain' as const, event: current };
        }
        if (current.state !== 'pending') {
          return { status: 'already-final' as const, event: current };
        }
      } else {
        if (current.claim === null) {
          throw new FaceBridgeRepositoryError('INVALID_INPUT', '未 claim 的事件不可標記為已接受');
        }
        if (current.state === 'accepted' || current.state === 'rejected') {
          return { status: 'already-final' as const, event: current };
        }
        if (current.claim.commandId !== input.commandId || current.claim.transactionId !== input.transactionId) {
          throw new FaceBridgeRepositoryError('INVALID_INPUT', '結果命令或交易編號與 claim 不相符');
        }
      }

      tx.update(eventRef, {
        state: input.state,
        result: {
          code: input.code,
          commandId: input.commandId,
          transactionId: input.transactionId,
          leaseEpoch: input.leaseEpoch,
          handledAt: serverTimestamp(),
        },
      });
      return { status: 'written' as const };
    }, { maxAttempts: 1 });
  } catch (error) {
    throw classifyBridgeWriteError(error);
  }
}

/**
 * Reads a student's transactions for a single business day using the existing composite index
 * `(studentId ASC, businessDate ASC, createdAt ASC, __name__ ASC)` with `limit(51)` (Spec §3.5 step 3).
 * Must be called AFTER reading the student's current revision.
 */
export async function readStudentDayOrders(
  db: Firestore,
  studentId: string,
  businessDate: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceStudentDayOrdersResult> {
  try {
    assertAuthenticated(options);
    if (!isValidStudentUuid(studentId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '學生帳戶識別格式不正確');
    }
    assertDateId(businessDate);
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'transactions'),
        where('studentId', '==', studentId),
        where('businessDate', '==', businessDate),
        orderBy('createdAt', 'asc'),
        orderBy(documentId(), 'asc'),
        limit(FACE_STUDENT_DAY_ORDERS_PROBE_LIMIT),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);
    if (snapshot.size > FACE_STUDENT_DAY_ORDERS_LIMIT) {
      return { transactions: [], overflow: true };
    }
    const transactions: CloudOrderTransactionRecord[] = [];
    for (const docSnap of snapshot.docs) {
      transactions.push(
        decodeCloudOrderTransaction(docSnap.id, docSnap.data(), businessDate, Number.MAX_SAFE_INTEGER),
      );
    }
    return { transactions, overflow: false };
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Reads face bindings for a single student from the server using the single-field equality query
 * `where('studentId', '==', studentId)` with `limit(101)` (Spec §3.5 step 3, contract v3).
 * Returning 101 rows sets `overflow: true` so the consumer fails closed (`REJECTED_OTHER`).
 */
export async function readStudentBindings(
  db: Firestore,
  studentId: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceStudentBindingsResult> {
  try {
    assertAuthenticated(options);
    if (!isValidStudentUuid(studentId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '學生帳戶識別格式不正確');
    }
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'faceBindings'),
        where('studentId', '==', studentId),
        limit(FACE_STUDENT_BINDINGS_PROBE_LIMIT),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);
    if (snapshot.size > FACE_STUDENT_BINDINGS_LIMIT) {
      return { bindings: [], overflow: true };
    }
    const bindings: FaceBindingRecord[] = [];
    for (const docSnap of snapshot.docs) {
      bindings.push(decodeFaceBinding(docSnap.id, docSnap.data()));
    }
    return { bindings, overflow: false };
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readDayForFaceOrder(
  db: Firestore,
  dayId: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<CloudDayRecord | null> {
  try {
    assertAuthenticated(options);
    assertDateId(dayId);
    const snapshot = await getDocFromServer(doc(db, dayPath(dayId)));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeCloudDayRecord(dayId, snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readStudentForFaceOrder(
  db: Firestore,
  studentId: string,
  options: FaceBridgeRepositoryOptions = {},
): Promise<CloudStudentRecord | null> {
  try {
    assertAuthenticated(options);
    if (!isValidStudentUuid(studentId)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '學生帳戶識別格式不正確');
    }
    const snapshot = await getDocFromServer(doc(db, studentPath(studentId)));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) return null;
    return decodeCloudStudentRecord(studentId, snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

export async function readDataHeadForFaceOrder(
  db: Firestore,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceDataHeadSnapshot> {
  try {
    assertAuthenticated(options);
    const snapshot = await getDocFromServer(doc(db, dataHeadPath()));
    assertServerConfirmed(snapshot);
    if (!snapshot.exists()) {
      throw new FaceBridgeRepositoryError('UNSUPPORTED_SCHEMA', '雲端資料狀態尚未初始化，請聯絡維護者');
    }
    return decodeDataHeadSnapshot(snapshot.data());
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Live server-confirmed subscription for recent pending events (Spec §3.5).
 * Skips cache-only and pending-write snapshots so only server-confirmed events are emitted.
 */
export function subscribePendingEvents(
  db: Firestore,
  input: SubscribePendingEventsInput,
  onPage: (page: FaceEventPage) => void,
  onError: (error: FaceBridgeRepositoryError) => void,
  options: FaceBridgeRepositoryOptions = {},
): () => void {
  try {
    assertAuthenticated(options);
    if (!Number.isFinite(input.createdAfterMs)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '事件查詢起始時間不正確');
    }
    const pageSize = input.pageSize ?? FACE_LIVE_PENDING_LIMIT;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > FACE_LIVE_PENDING_LIMIT) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', `即時待處理事件分頁上限為 ${FACE_LIVE_PENDING_LIMIT}`);
    }
    const cursor = validateCursor(input.cursor);
    const q = query(
      collection(db, 'faceOrderEvents'),
      where('state', '==', 'pending'),
      where('createdAt', '>=', Timestamp.fromMillis(input.createdAfterMs)),
      orderBy('createdAt', 'asc'),
      orderBy(documentId(), 'asc'),
      ...(cursor ? [startAfter(new Timestamp(cursor.seconds, cursor.nanoseconds), cursor.eventId)] : []),
      limit(pageSize),
    );
    return onSnapshot(
      q,
      { includeMetadataChanges: true },
      snapshot => {
        if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return;
        for (const docSnap of snapshot.docs) {
          if (docSnap.metadata.fromCache || docSnap.metadata.hasPendingWrites) return;
        }
        try {
          const events = snapshot.docs.map(docSnap => decodeFaceOrderEvent(docSnap.id, docSnap.data()));
          const lastDoc = snapshot.docs.at(-1);
          const nextCursor = lastDoc ? extractEventCursor(lastDoc) : null;
          onPage({
            events,
            nextCursor,
            hasMore: snapshot.size === pageSize,
          });
        } catch (decodeError) {
          onError(classifyReadError(decodeError));
        }
      },
      error => {
        onError(classifyReadError(error));
      },
    );
  } catch (error) {
    onError(classifyReadError(error));
    return () => {};
  }
}

/**
 * Server-only bounded page read for recent pending events (Spec §3.5 cursor progression).
 */
export async function listPendingEventsPage(
  db: Firestore,
  input: SubscribePendingEventsInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceEventPage> {
  try {
    assertAuthenticated(options);
    if (!Number.isFinite(input.createdAfterMs)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '事件查詢起始時間不正確');
    }
    const pageSize = input.pageSize ?? FACE_LIVE_PENDING_LIMIT;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > FACE_LIVE_PENDING_LIMIT) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', `待處理事件分頁上限為 ${FACE_LIVE_PENDING_LIMIT}`);
    }
    const cursor = validateCursor(input.cursor);
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'faceOrderEvents'),
        where('state', '==', 'pending'),
        where('createdAt', '>=', Timestamp.fromMillis(input.createdAfterMs)),
        orderBy('createdAt', 'asc'),
        orderBy(documentId(), 'asc'),
        ...(cursor ? [startAfter(new Timestamp(cursor.seconds, cursor.nanoseconds), cursor.eventId)] : []),
        limit(pageSize),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);
    const events = snapshot.docs.map(docSnap => decodeFaceOrderEvent(docSnap.id, docSnap.data()));
    const lastDoc = snapshot.docs.at(-1);
    return {
      events,
      nextCursor: lastDoc ? extractEventCursor(lastDoc) : null,
      hasMore: snapshot.size === pageSize,
    };
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Server-only bounded historical sweep page read for `pending` or `uncertain` events (Spec §3.5).
 * Ordered stably by `(createdAt ASC, __name__ ASC)` with `limit <= 5`.
 */
export async function listSweepEventsPage(
  db: Firestore,
  input: ListSweepEventsInput,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceEventPage> {
  try {
    assertAuthenticated(options);
    if (input.state !== 'pending' && input.state !== 'uncertain') {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '歷史輪巡狀態僅限 pending 或 uncertain');
    }
    const pageSize = input.pageSize ?? FACE_SWEEP_PAGE_LIMIT;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > FACE_SWEEP_PAGE_LIMIT) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', `歷史輪巡每頁上限為 ${FACE_SWEEP_PAGE_LIMIT}`);
    }
    const cursor = validateCursor(input.cursor);
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'faceOrderEvents'),
        where('state', '==', input.state),
        orderBy('createdAt', 'asc'),
        orderBy(documentId(), 'asc'),
        ...(cursor ? [startAfter(new Timestamp(cursor.seconds, cursor.nanoseconds), cursor.eventId)] : []),
        limit(pageSize),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);
    const events = snapshot.docs.map(docSnap => decodeFaceOrderEvent(docSnap.id, docSnap.data()));
    const lastDoc = snapshot.docs.at(-1);
    return {
      events,
      nextCursor: lastDoc ? extractEventCursor(lastDoc) : null,
      hasMore: snapshot.size === pageSize,
    };
  } catch (error) {
    throw classifyReadError(error);
  }
}

/**
 * Manual server-only read for up to 20 Taipei-today face order events (newest first; Spec §2 / Plan §P4).
 * Uses the automatic single-field `createdAt DESC` index (no composite index required) and never opens a live listener.
 */
export async function listTodayRecentEvents(
  db: Firestore,
  taipeiDate: string,
  maxEvents: number = FACE_RECENT_EVENTS_LIMIT,
  options: FaceBridgeRepositoryOptions = {},
): Promise<FaceOrderEventRecord[]> {
  try {
    assertAuthenticated(options);
    assertDateId(taipeiDate);
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > FACE_RECENT_EVENTS_LIMIT) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', `今日刷臉事件查詢上限為 ${FACE_RECENT_EVENTS_LIMIT} 筆`);
    }
    const startMs = Date.parse(`${taipeiDate}T00:00:00+08:00`);
    if (!Number.isFinite(startMs)) {
      throw new FaceBridgeRepositoryError('INVALID_INPUT', '營業日格式不正確');
    }
    const endMs = startMs + 24 * 60 * 60 * 1000;
    const snapshot = await getDocsFromServer(
      query(
        collection(db, 'faceOrderEvents'),
        where('createdAt', '>=', Timestamp.fromMillis(startMs)),
        where('createdAt', '<', Timestamp.fromMillis(endMs)),
        orderBy('createdAt', 'desc'),
        limit(maxEvents),
      ),
    );
    assertServerConfirmed(snapshot);
    for (const docSnap of snapshot.docs) assertServerConfirmed(docSnap);
    return snapshot.docs.map(docSnap => decodeFaceOrderEvent(docSnap.id, docSnap.data()));
  } catch (error) {
    throw classifyReadError(error);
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
    unbindBinding: (input: UnbindBindingInput) => unbindBinding(db, input, options),
    removeBinding: (input: RemoveBindingInput) => removeBinding(db, input, options),
    readDevice: (deviceUid: string) => readDevice(db, deviceUid, options),
    readStation: () => readStation(db, options),
    readOrderEvent: (eventId: string) => readOrderEvent(db, eventId, options),
    writeHeartbeat: (leaseEpoch: number) => writeHeartbeat(db, leaseEpoch, options),
    claimOrderEvent: (input: ClaimOrderEventInput) => claimOrderEvent(db, input, options),
    writeEventResult: (input: WriteEventResultInput) => writeEventResult(db, input, options),
    readStudentDayOrders: (studentId: string, businessDate: string) => readStudentDayOrders(db, studentId, businessDate, options),
    readStudentBindings: (studentId: string) => readStudentBindings(db, studentId, options),
    readDayForFaceOrder: (dayId: string) => readDayForFaceOrder(db, dayId, options),
    readStudentForFaceOrder: (studentId: string) => readStudentForFaceOrder(db, studentId, options),
    readDataHeadForFaceOrder: () => readDataHeadForFaceOrder(db, options),
    subscribePendingEvents: (
      input: SubscribePendingEventsInput,
      onPage: (page: FaceEventPage) => void,
      onError: (error: FaceBridgeRepositoryError) => void,
    ) => subscribePendingEvents(db, input, onPage, onError, options),
    listPendingEventsPage: (input: SubscribePendingEventsInput) => listPendingEventsPage(db, input, options),
    listSweepEventsPage: (input: ListSweepEventsInput) => listSweepEventsPage(db, input, options),
    listTodayRecentEvents: (taipeiDate: string, maxEvents?: number) => listTodayRecentEvents(db, taipeiDate, maxEvents, options),
  };
}
