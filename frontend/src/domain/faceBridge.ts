import { Timestamp } from 'firebase/firestore';
import type { CommandReceipt } from './cloudCommands';

export const FACE_CONTRACT_VERSION = 1 as const;
export const FACE_SCHEMA_VERSION = 1 as const;
export const NS_FACE_COMMAND = 'b9f6ac62-94f8-4563-983c-6800d6635016' as const;
export const NS_FACE_TRANSACTION = '8ccc0676-05ee-4387-97e9-976273878043' as const;
export const FACE_EVENT_TTL_MS = 15_000 as const;
export const FACE_EVENT_SETTLE_MS = 25_000 as const;
export const FACE_HEARTBEAT_INTERVAL_MS = 20_000 as const;
export const FACE_STATION_FRESH_MS = 45_000 as const;
export const FACE_RESULT_WAIT_MS = 25_000 as const;
export const FACE_LIST_LIMIT_MAX = 500 as const;
export const FACE_STAFF_BINDING_BUSINESS_LIMIT = 100 as const;
export const FACE_STAFF_BINDING_PROBE_LIMIT = 101 as const;
export const FACE_ORDER_NOTE = '刷臉訂餐' as const;
export const FACE_LIVE_PENDING_LIMIT = 20 as const;
export const FACE_SWEEP_PAGE_LIMIT = 5 as const;
export const FACE_SWEEP_INTERVAL_MS = 60_000 as const;
export const FACE_STUDENT_DAY_ORDERS_LIMIT = 50 as const;
export const FACE_STUDENT_DAY_ORDERS_PROBE_LIMIT = 51 as const;

export const FACE_ACTIVE_BINDING_STATES = ['pending', 'bound', 'revoked'] as const;
export const FACE_BINDING_STATES = ['pending', 'bound', 'revoked', 'removed'] as const;
export const FACE_EVENT_STATES = ['pending', 'accepted', 'rejected', 'uncertain'] as const;
export const FACE_RESULT_CODES = [
  'ORDERED',
  'ALREADY_ORDERED',
  'BINDING_NOT_BOUND',
  'ACCOUNT_INACTIVE',
  'DAY_NOT_READY',
  'DAY_CLOSED',
  'EXPIRED',
  'DEVICE_INACTIVE',
  'OUTCOME_UNKNOWN',
  'REJECTED_OTHER',
] as const;

export type FaceBindingState = (typeof FACE_BINDING_STATES)[number];
export type FaceVisibleBindingState = (typeof FACE_ACTIVE_BINDING_STATES)[number];
export type FaceEventState = (typeof FACE_EVENT_STATES)[number];
export type FaceResultCode = (typeof FACE_RESULT_CODES)[number];

export const FACE_RESULT_STATE_BY_CODE: Readonly<Record<FaceResultCode, Exclude<FaceEventState, 'pending'>>> = {
  ORDERED: 'accepted',
  ALREADY_ORDERED: 'rejected',
  BINDING_NOT_BOUND: 'rejected',
  ACCOUNT_INACTIVE: 'rejected',
  DAY_NOT_READY: 'rejected',
  DAY_CLOSED: 'rejected',
  EXPIRED: 'rejected',
  DEVICE_INACTIVE: 'rejected',
  OUTCOME_UNKNOWN: 'uncertain',
  REJECTED_OTHER: 'rejected',
};

export const FACE_UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const FACE_COMMAND_UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
export const FACE_SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export interface FaceDeviceRecord {
  uid: string;
  email: string;
  active: boolean;
  label: string;
}

export interface FaceStationRecord {
  schemaVersion: 1;
  heartbeatAtIso: string;
  heartbeatAtMs: number;
  leaseEpoch: number;
}

export interface FaceBindingRecord {
  schemaVersion: 1;
  enrollmentId: string;
  deviceUid: string;
  label: string;
  codeHint: string;
  requestedAtIso: string;
  requestedAtMs: number;
  faceRevision: number;
  bindingRevision: number;
  state: FaceBindingState;
  decisionLeaseEpoch: number | null;
  studentId: string | null;
  decidedAtIso: string | null;
  decidedAtMs: number | null;
}

export interface FaceOrderEventClaim {
  commandId: string;
  transactionId: string;
  studentFingerprint: string;
  bindingRevision: number;
  datasetId: string;
  leaseEpoch: number;
  claimedAtIso: string;
  claimedAtMs: number;
}

export interface FaceOrderEventResult {
  code: FaceResultCode;
  commandId: string | null;
  transactionId: string | null;
  leaseEpoch: number;
  handledAtIso: string;
  handledAtMs: number;
}

export interface FaceOrderEventRecord {
  schemaVersion: 1;
  eventId: string;
  deviceUid: string;
  enrollmentId: string;
  faceRevision: number;
  bindingRevision: number;
  action: 'order';
  createdAtIso: string;
  createdAtMs: number;
  state: FaceEventState;
  claim: FaceOrderEventClaim | null;
  result: FaceOrderEventResult | null;
}

export class FaceBridgeDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FaceBridgeDecodeError';
  }
}

type PlainRecord = Record<string, unknown>;

const DEVICE_KEYS = ['uid', 'email', 'active', 'label'] as const;
const STATION_KEYS = ['schemaVersion', 'heartbeatAt', 'leaseEpoch'] as const;
const BINDING_KEYS = [
  'schemaVersion',
  'enrollmentId',
  'deviceUid',
  'label',
  'codeHint',
  'requestedAt',
  'faceRevision',
  'bindingRevision',
  'state',
  'decisionLeaseEpoch',
  'studentId',
  'decidedAt',
] as const;
const EVENT_KEYS = [
  'schemaVersion',
  'eventId',
  'deviceUid',
  'enrollmentId',
  'faceRevision',
  'bindingRevision',
  'action',
  'createdAt',
  'state',
  'claim',
  'result',
] as const;
const CLAIM_KEYS = [
  'commandId',
  'transactionId',
  'studentFingerprint',
  'bindingRevision',
  'datasetId',
  'leaseEpoch',
  'claimedAt',
] as const;
const RESULT_KEYS = ['code', 'commandId', 'transactionId', 'leaseEpoch', 'handledAt'] as const;

function isPlainRecord(value: unknown): value is PlainRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: unknown, keys: readonly string[]): value is PlainRecord {
  if (!isPlainRecord(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function isSafeInt(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && !Object.is(value, -0)
    && value >= min
    && value <= max;
}

function isNonEmptyString(value: unknown, maxLength?: number): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && (maxLength === undefined || value.length <= maxLength);
}

export function isValidFaceId(value: unknown): value is string {
  return typeof value === 'string' && FACE_UUID_V4_REGEX.test(value);
}

export function isValidStudentUuid(value: unknown): value is string {
  return typeof value === 'string' && FACE_COMMAND_UUID_REGEX.test(value);
}

function decodeTimestamp(value: unknown, fieldName: string): { iso: string; ms: number } {
  if (!(value instanceof Timestamp)) {
    throw new FaceBridgeDecodeError(`${fieldName} 必須是伺服器時間戳記`);
  }
  const date = value.toDate();
  const ms = value.toMillis();
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(ms)) {
    throw new FaceBridgeDecodeError(`${fieldName} 時間戳記無效`);
  }
  return { iso: date.toISOString(), ms };
}

function isFaceBindingState(value: unknown): value is FaceBindingState {
  return typeof value === 'string' && (FACE_BINDING_STATES as readonly string[]).includes(value);
}

function isFaceEventState(value: unknown): value is FaceEventState {
  return typeof value === 'string' && (FACE_EVENT_STATES as readonly string[]).includes(value);
}

function isFaceResultCode(value: unknown): value is FaceResultCode {
  return typeof value === 'string' && (FACE_RESULT_CODES as readonly string[]).includes(value);
}

export function decodeFaceDevice(id: string, value: unknown): FaceDeviceRecord {
  if (!isNonEmptyString(id)
    || !hasExactKeys(value, DEVICE_KEYS)
    || value.uid !== id
    || !isNonEmptyString(value.email)
    || typeof value.active !== 'boolean'
    || !isNonEmptyString(value.label, 40)) {
    throw new FaceBridgeDecodeError('刷臉裝置資料格式異常');
  }
  return {
    uid: id,
    email: value.email,
    active: value.active,
    label: value.label,
  };
}

export function decodeFaceStation(value: unknown): FaceStationRecord {
  if (!hasExactKeys(value, STATION_KEYS)
    || value.schemaVersion !== FACE_SCHEMA_VERSION
    || !isSafeInt(value.leaseEpoch, 0)) {
    throw new FaceBridgeDecodeError('刷臉工作站心跳格式異常');
  }
  const heartbeat = decodeTimestamp(value.heartbeatAt, 'heartbeatAt');
  return {
    schemaVersion: 1,
    heartbeatAtIso: heartbeat.iso,
    heartbeatAtMs: heartbeat.ms,
    leaseEpoch: value.leaseEpoch,
  };
}

export function decodeFaceBinding(id: string, value: unknown): FaceBindingRecord {
  if (!isValidFaceId(id)
    || !hasExactKeys(value, BINDING_KEYS)
    || value.schemaVersion !== FACE_SCHEMA_VERSION
    || value.enrollmentId !== id
    || !isNonEmptyString(value.deviceUid)
    || !isSafeInt(value.faceRevision, 1)
    || !isSafeInt(value.bindingRevision, 1)
    || !isFaceBindingState(value.state)) {
    throw new FaceBridgeDecodeError('刷臉綁定資料格式異常');
  }

  const requested = decodeTimestamp(value.requestedAt, 'requestedAt');
  const state = value.state;

  let label: string;
  let codeHint: string;
  let decisionLeaseEpoch: number | null;
  let studentId: string | null;
  let decidedAtIso: string | null;
  let decidedAtMs: number | null;

  if (state === 'pending') {
    if (!isNonEmptyString(value.label, 20)
      || typeof value.codeHint !== 'string' || value.codeHint.length > 32
      || value.decisionLeaseEpoch !== null
      || value.studentId !== null
      || value.decidedAt !== null) {
      throw new FaceBridgeDecodeError('待綁定資料欄位不符合契約');
    }
    label = value.label;
    codeHint = value.codeHint;
    decisionLeaseEpoch = null;
    studentId = null;
    decidedAtIso = null;
    decidedAtMs = null;
  } else if (state === 'bound') {
    if (!isNonEmptyString(value.label, 20)
      || typeof value.codeHint !== 'string' || value.codeHint.length > 32
      || !isSafeInt(value.decisionLeaseEpoch, 0)
      || !isValidStudentUuid(value.studentId)) {
      throw new FaceBridgeDecodeError('已綁定資料欄位不符合契約');
    }
    const decided = decodeTimestamp(value.decidedAt, 'decidedAt');
    label = value.label;
    codeHint = value.codeHint;
    decisionLeaseEpoch = value.decisionLeaseEpoch;
    studentId = value.studentId;
    decidedAtIso = decided.iso;
    decidedAtMs = decided.ms;
  } else if (state === 'revoked') {
    if (!isNonEmptyString(value.label, 20)
      || typeof value.codeHint !== 'string' || value.codeHint.length > 32
      || !isSafeInt(value.decisionLeaseEpoch, 0)
      || value.studentId !== null) {
      throw new FaceBridgeDecodeError('已停用綁定資料欄位不符合契約');
    }
    const decided = decodeTimestamp(value.decidedAt, 'decidedAt');
    label = value.label;
    codeHint = value.codeHint;
    decisionLeaseEpoch = value.decisionLeaseEpoch;
    studentId = null;
    decidedAtIso = decided.iso;
    decidedAtMs = decided.ms;
  } else {
    // state === 'removed' (tombstone): cleared label/codeHint/studentId; either staff-decided or device-removed (both null).
    if (value.label !== '' || value.codeHint !== '' || value.studentId !== null) {
      throw new FaceBridgeDecodeError('已移除綁定資料欄位不符合契約');
    }
    label = '';
    codeHint = '';
    studentId = null;
    if (value.decisionLeaseEpoch === null && value.decidedAt === null) {
      decisionLeaseEpoch = null;
      decidedAtIso = null;
      decidedAtMs = null;
    } else if (isSafeInt(value.decisionLeaseEpoch, 0)) {
      const decided = decodeTimestamp(value.decidedAt, 'decidedAt');
      decisionLeaseEpoch = value.decisionLeaseEpoch;
      decidedAtIso = decided.iso;
      decidedAtMs = decided.ms;
    } else {
      throw new FaceBridgeDecodeError('已移除綁定決策欄位不符合契約');
    }
  }

  return {
    schemaVersion: 1,
    enrollmentId: id,
    deviceUid: value.deviceUid,
    label,
    codeHint,
    requestedAtIso: requested.iso,
    requestedAtMs: requested.ms,
    faceRevision: value.faceRevision,
    bindingRevision: value.bindingRevision,
    state,
    decisionLeaseEpoch,
    studentId,
    decidedAtIso,
    decidedAtMs,
  };
}

function decodeEventClaim(value: unknown, expectedBindingRevision: number): FaceOrderEventClaim {
  if (!hasExactKeys(value, CLAIM_KEYS)
    || !isValidStudentUuid(value.commandId)
    || !isValidStudentUuid(value.transactionId)
    || typeof value.studentFingerprint !== 'string' || !FACE_SHA256_HEX_REGEX.test(value.studentFingerprint)
    || value.bindingRevision !== expectedBindingRevision
    || !isNonEmptyString(value.datasetId)
    || !isSafeInt(value.leaseEpoch, 0)) {
    throw new FaceBridgeDecodeError('刷臉事件 claim 欄位不符合契約');
  }
  const claimed = decodeTimestamp(value.claimedAt, 'claimedAt');
  return {
    commandId: value.commandId,
    transactionId: value.transactionId,
    studentFingerprint: value.studentFingerprint,
    bindingRevision: value.bindingRevision,
    datasetId: value.datasetId,
    leaseEpoch: value.leaseEpoch,
    claimedAtIso: claimed.iso,
    claimedAtMs: claimed.ms,
  };
}

function decodeEventResult(value: unknown): FaceOrderEventResult {
  if (!hasExactKeys(value, RESULT_KEYS)
    || !isFaceResultCode(value.code)
    || (value.commandId !== null && !isValidStudentUuid(value.commandId))
    || (value.transactionId !== null && !isValidStudentUuid(value.transactionId))
    || !isSafeInt(value.leaseEpoch, 0)) {
    throw new FaceBridgeDecodeError('刷臉事件結果欄位不符合契約');
  }
  const handled = decodeTimestamp(value.handledAt, 'handledAt');
  return {
    code: value.code,
    commandId: value.commandId,
    transactionId: value.transactionId,
    leaseEpoch: value.leaseEpoch,
    handledAtIso: handled.iso,
    handledAtMs: handled.ms,
  };
}

export function decodeFaceOrderEvent(id: string, value: unknown): FaceOrderEventRecord {
  if (!isValidFaceId(id)
    || !hasExactKeys(value, EVENT_KEYS)
    || value.schemaVersion !== FACE_SCHEMA_VERSION
    || value.eventId !== id
    || !isNonEmptyString(value.deviceUid)
    || !isValidFaceId(value.enrollmentId)
    || !isSafeInt(value.faceRevision, 1)
    || !isSafeInt(value.bindingRevision, 1)
    || value.action !== 'order'
    || !isFaceEventState(value.state)) {
    throw new FaceBridgeDecodeError('刷臉事件資料格式異常');
  }

  const created = decodeTimestamp(value.createdAt, 'createdAt');
  const claim = value.claim === null ? null : decodeEventClaim(value.claim, value.bindingRevision);
  const result = value.result === null ? null : decodeEventResult(value.result);
  const state = value.state;

  if (state === 'pending') {
    if (result !== null) {
      throw new FaceBridgeDecodeError('待處理事件不可帶有結果');
    }
  } else if (state === 'rejected') {
    if (claim !== null
      || result === null
      || FACE_RESULT_STATE_BY_CODE[result.code] !== 'rejected'
      || result.commandId !== null
      || result.transactionId !== null) {
      throw new FaceBridgeDecodeError('已拒絕事件與結果狀態不相符');
    }
  } else if (state === 'uncertain') {
    if (claim === null
      || result === null
      || result.code !== 'OUTCOME_UNKNOWN'
      || result.commandId !== null
      || result.transactionId !== null) {
      throw new FaceBridgeDecodeError('不確定事件與結果狀態不相符');
    }
  } else {
    // state === 'accepted'
    if (claim === null
      || result === null
      || result.code !== 'ORDERED'
      || result.commandId !== claim.commandId
      || result.transactionId !== claim.transactionId) {
      throw new FaceBridgeDecodeError('已接受事件與 claim 編號不相符');
    }
  }

  return {
    schemaVersion: 1,
    eventId: id,
    deviceUid: value.deviceUid,
    enrollmentId: value.enrollmentId,
    faceRevision: value.faceRevision,
    bindingRevision: value.bindingRevision,
    action: 'order',
    createdAtIso: created.iso,
    createdAtMs: created.ms,
    state,
    claim,
    result,
  };
}

export interface FaceCommandIds {
  commandId: string;
  transactionId: string;
}

export interface FaceServerClockAnchor {
  serverHeartbeatAtMs: number;
  monotonicBeforeRequestMs: number;
  leaseEpoch: number;
}

export interface FaceServerTimeEstimate {
  estimatedServerNowMs: number;
  elapsedSinceAnchorMs: number;
  taipeiDate: string;
}

export type FaceReceiptVerificationReason =
  | 'MISSING_CLAIM'
  | 'CLAIM_ID_MISMATCH'
  | 'DATASET_MISMATCH'
  | 'RECEIPT_KIND_MISMATCH'
  | 'RECEIPT_COMMAND_ID_MISMATCH'
  | 'RECEIPT_TRANSACTION_ID_MISMATCH'
  | 'RECEIPT_STUDENT_INVALID'
  | 'RECEIPT_STUDENT_FINGERPRINT_MISMATCH'
  | 'RECEIPT_DATASET_MISMATCH';

export type FaceReceiptVerificationResult =
  | {
      ok: true;
      commandId: string;
      transactionId: string;
      studentId: string;
      datasetId: string;
    }
  | {
      ok: false;
      reason: FaceReceiptVerificationReason;
    };

export interface VerifyFaceOrderReceiptInput {
  event: FaceOrderEventRecord;
  claim: FaceOrderEventClaim | null;
  receipt: CommandReceipt;
  expectedCommandId: string;
  expectedTransactionId: string;
  currentDatasetId: string;
}

export interface FaceOrderDayCandidate {
  status: 'open' | 'closed' | 'reopened';
  revision: number;
  menu: {
    businessDate: string;
    price: number;
    revision: number;
  } | null;
}

export interface FaceOrderStudentCandidate {
  studentId: string;
  status: 'active' | 'inactive';
  revision: number;
  openingBalance: {
    asOfDate: string;
  };
}

export interface FaceOrderTransactionCandidate {
  status: 'active' | 'voided';
  type: 'order' | 'payment' | 'expense' | 'refund';
  mealKind: 'bento' | 'other' | null;
}

export interface DecideFaceOrderInput {
  event: FaceOrderEventRecord;
  device: FaceDeviceRecord | null;
  binding: FaceBindingRecord | null;
  day: FaceOrderDayCandidate | null;
  student: FaceOrderStudentCandidate | null;
  studentDayTransactions: readonly FaceOrderTransactionCandidate[] | null;
  studentDayTransactionsOverflow?: boolean;
  serverTime: FaceServerTimeEstimate | null;
  goLiveDate?: string | null;
}

export type FaceOrderDecision =
  | {
      kind: 'dispatch';
      dayId: string;
      studentId: string;
      expectedStudentRevision: number;
      expectedDayRevision: number;
      mealKind: 'bento';
      mealPrice: number;
      paidAmount: 0;
      menuRevision: number;
      otherItemName: null;
      note: typeof FACE_ORDER_NOTE;
    }
  | {
      kind: 'reject';
      code: Exclude<FaceResultCode, 'ORDERED' | 'OUTCOME_UNKNOWN'>;
    }
  | {
      kind: 'wait';
      reason:
        | 'ALREADY_FINAL'
        | 'ALREADY_CLAIMED'
        | 'SERVER_TIME_UNAVAILABLE'
        | 'EVENT_TOO_OLD_PENDING_SERVER_EXPIRY'
        | 'TRANSACTIONS_NOT_LOADED';
    };

export async function uuidV5(namespaceUuid: string, name: string): Promise<string> {
  void namespaceUuid;
  void name;
  throw new Error('Not implemented: P3 uuidV5');
}

export async function faceCommandIds(eventId: string): Promise<FaceCommandIds> {
  void eventId;
  throw new Error('Not implemented: P3 faceCommandIds');
}

export async function computeFaceStudentFingerprint(eventId: string, studentId: string): Promise<string> {
  void eventId;
  void studentId;
  throw new Error('Not implemented: P3 computeFaceStudentFingerprint');
}

export function formatTaipeiDate(epochMs: number): string {
  void epochMs;
  throw new Error('Not implemented: P3 formatTaipeiDate');
}

export function estimateServerTime(
  anchor: FaceServerClockAnchor | null,
  monotonicNowMs: number,
  expectedLeaseEpoch?: number,
): FaceServerTimeEstimate | null {
  void anchor;
  void monotonicNowMs;
  void expectedLeaseEpoch;
  throw new Error('Not implemented: P3 estimateServerTime');
}

export async function verifyFaceOrderReceipt(
  input: VerifyFaceOrderReceiptInput,
): Promise<FaceReceiptVerificationResult> {
  void input;
  throw new Error('Not implemented: P3 verifyFaceOrderReceipt');
}

export function decideFaceOrder(input: DecideFaceOrderInput): FaceOrderDecision {
  void input;
  throw new Error('Not implemented: P3 decideFaceOrder');
}
