// P2 RED stub: real domain types, constants, and strict decoders are implemented in the GREEN commit.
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

export function decodeFaceDevice(_id: string, _value: unknown): FaceDeviceRecord {
  throw new Error('NOT_IMPLEMENTED');
}

export function decodeFaceStation(_value: unknown): FaceStationRecord {
  throw new Error('NOT_IMPLEMENTED');
}

export function decodeFaceBinding(_id: string, _value: unknown): FaceBindingRecord {
  throw new Error('NOT_IMPLEMENTED');
}

export function decodeFaceOrderEvent(_id: string, _value: unknown): FaceOrderEventRecord {
  throw new Error('NOT_IMPLEMENTED');
}
