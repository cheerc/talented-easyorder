// @ts-expect-error Node-only file access reads the shared contract-v3.json fixture in unit tests.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path access locates contract-v3.json.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommandReceipt } from '../cloudCommands';
import {
  FACE_CONTRACT_VERSION,
  FACE_EVENT_SETTLE_MS,
  FACE_EVENT_TTL_MS,
  FACE_HEARTBEAT_INTERVAL_MS,
  FACE_ORDER_NOTE,
  FACE_RESULT_WAIT_MS,
  FACE_STATION_FRESH_MS,
  NS_FACE_COMMAND,
  NS_FACE_TRANSACTION,
  FaceBridgeDecodeError,
  computeFaceStudentFingerprint,
  decideFaceOrder,
  estimateServerTime,
  faceCommandIds,
  formatTaipeiDate,
  uuidV5,
  verifyFaceOrderReceipt,
  type FaceBindingRecord,
  type FaceDeviceRecord,
  type FaceOrderDayCandidate,
  type FaceOrderEventClaim,
  type FaceOrderEventRecord,
  type FaceOrderStudentCandidate,
  type FaceOrderTransactionCandidate,
  type FaceServerClockAnchor,
} from '../faceBridge';

declare const process: { cwd: () => string };

const fixturePath = path.resolve(
  process.cwd(),
  process.cwd().endsWith('frontend')
    ? 'src/firebase/__tests__/fixtures/faceBridge/contract-v3.json'
    : 'frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v3.json',
);

interface ContractFixture {
  contractVersion: number;
  constants: Record<string, number>;
  namespaces: {
    NS_FACE_COMMAND: string;
    NS_FACE_TRANSACTION: string;
  };
  uuidV5TestVector: {
    eventId: string;
    commandId: string;
    transactionId: string;
    studentId: string;
    studentFingerprint: string;
  };
}

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8') as string) as ContractFixture;

const EVENT_ID = fixture.uuidV5TestVector.eventId;
const COMMAND_ID = fixture.uuidV5TestVector.commandId;
const TRANSACTION_ID = fixture.uuidV5TestVector.transactionId;
const STUDENT_ID = fixture.uuidV5TestVector.studentId;
const OTHER_STUDENT_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_TRANSACTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_COMMAND_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ENROLLMENT_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const DEVICE_UID = 'demo-face-device-01';
const DATASET_ID = 'demo-face-dataset-v1';

const BASE_MS = Date.parse('2026-12-03T04:00:00.000Z'); // 2026-12-03 12:00:00 Asia/Taipei
const TODAY = '2026-12-03';

function makeDevice(overrides: Partial<FaceDeviceRecord> = {}): FaceDeviceRecord {
  return {
    uid: DEVICE_UID,
    email: 'face-device-01@example.test',
    active: true,
    label: 'faceorder-01',
    ...overrides,
  };
}

function makeBinding(overrides: Partial<FaceBindingRecord> = {}): FaceBindingRecord {
  return {
    schemaVersion: 1,
    enrollmentId: ENROLLMENT_ID,
    deviceUid: DEVICE_UID,
    label: '合成學員甲',
    codeHint: '001',
    requestedAtIso: new Date(BASE_MS - 60_000).toISOString(),
    requestedAtMs: BASE_MS - 60_000,
    faceRevision: 1,
    bindingRevision: 2,
    state: 'bound',
    decisionLeaseEpoch: 1,
    studentId: STUDENT_ID,
    studentCode: null,
    decidedAtIso: new Date(BASE_MS - 30_000).toISOString(),
    decidedAtMs: BASE_MS - 30_000,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<FaceOrderEventRecord> = {}): FaceOrderEventRecord {
  return {
    schemaVersion: 1,
    eventId: EVENT_ID,
    deviceUid: DEVICE_UID,
    enrollmentId: ENROLLMENT_ID,
    faceRevision: 1,
    bindingRevision: 2,
    action: 'order',
    createdAtIso: new Date(BASE_MS).toISOString(),
    createdAtMs: BASE_MS,
    state: 'pending',
    claim: null,
    result: null,
    ...overrides,
  };
}

function makeClaim(overrides: Partial<FaceOrderEventClaim> = {}): FaceOrderEventClaim {
  return {
    commandId: COMMAND_ID,
    transactionId: TRANSACTION_ID,
    studentFingerprint: fixture.uuidV5TestVector.studentFingerprint,
    bindingRevision: 2,
    datasetId: DATASET_ID,
    leaseEpoch: 1,
    claimedAtIso: new Date(BASE_MS + 1000).toISOString(),
    claimedAtMs: BASE_MS + 1000,
    ...overrides,
  };
}

function makeDay(overrides: Partial<FaceOrderDayCandidate> = {}): FaceOrderDayCandidate {
  return {
    status: 'open',
    revision: 3,
    menu: {
      businessDate: TODAY,
      price: 100,
      revision: 2,
    },
    ...overrides,
  };
}

function makeStudent(overrides: Partial<FaceOrderStudentCandidate> = {}): FaceOrderStudentCandidate {
  return {
    studentId: STUDENT_ID,
    status: 'active',
    revision: 4,
    openingBalance: {
      asOfDate: '2026-12-01',
    },
    ...overrides,
  };
}

function makeReceipt(overrides: Partial<CommandReceipt> = {}): CommandReceipt {
  return {
    commandId: COMMAND_ID,
    seq: 10,
    committedAt: new Date(BASE_MS + 1500).toISOString(),
    kind: 'CreateOrder',
    targets: {
      transactionId: TRANSACTION_ID,
      studentId: STUDENT_ID,
      dayId: TODAY,
    },
    result: {
      head: { datasetId: DATASET_ID, seq: 10 },
      transaction: { transactionId: TRANSACTION_ID, studentId: STUDENT_ID },
    },
    ...overrides,
  };
}

describe('P3 FaceOrder bridge domain primitives', () => {
  describe('deterministic UUIDv5 and studentFingerprint (contract-v3.json vectors)', () => {
    it('keeps contract version and timing constants equal to contract-v3.json (event TTL and tablet wait are 10 s)', () => {
      expect(FACE_CONTRACT_VERSION).toBe(3);
      expect(fixture.contractVersion).toBe(3);
      expect(FACE_EVENT_TTL_MS).toBe(10_000);
      expect(FACE_RESULT_WAIT_MS).toBe(10_000);
      expect(fixture.constants).toMatchObject({
        FACE_EVENT_TTL_MS,
        FACE_RESULT_WAIT_MS,
        FACE_EVENT_SETTLE_MS,
        FACE_HEARTBEAT_INTERVAL_MS,
        FACE_STATION_FRESH_MS,
      });
    });

    it('matches the contract-v3.json UUIDv5 and SHA-256 fingerprint test vectors exactly', async () => {
      expect(NS_FACE_COMMAND).toBe(fixture.namespaces.NS_FACE_COMMAND);
      expect(NS_FACE_TRANSACTION).toBe(fixture.namespaces.NS_FACE_TRANSACTION);

      expect(await uuidV5(NS_FACE_COMMAND, EVENT_ID)).toBe(COMMAND_ID);
      expect(await uuidV5(NS_FACE_TRANSACTION, EVENT_ID)).toBe(TRANSACTION_ID);

      const ids = await faceCommandIds(EVENT_ID);
      expect(ids).toEqual({ commandId: COMMAND_ID, transactionId: TRANSACTION_ID });

      const fp = await computeFaceStudentFingerprint(EVENT_ID, STUDENT_ID);
      expect(fp).toBe(fixture.uuidV5TestVector.studentFingerprint);
      expect(fp).toMatch(/^[0-9a-f]{64}$/);
    });

    it('rejects non-v4 or uppercase eventId and invalid namespaces/studentIds fail-closed', async () => {
      await expect(uuidV5('not-a-uuid', EVENT_ID)).rejects.toThrow(FaceBridgeDecodeError);
      await expect(faceCommandIds(EVENT_ID.toUpperCase())).rejects.toThrow(FaceBridgeDecodeError);
      await expect(faceCommandIds(COMMAND_ID)).rejects.toThrow(FaceBridgeDecodeError); // v5, not v4
      await expect(computeFaceStudentFingerprint(EVENT_ID, 'not-a-student-uuid')).rejects.toThrow(FaceBridgeDecodeError);
    });
  });

  describe('server clock estimation and Taipei calendar date', () => {
    it('computes conservative server time upper bound from pre-request monotonic anchor and fails closed past 45s or epoch mismatch', () => {
      const anchor: FaceServerClockAnchor = {
        serverHeartbeatAtMs: BASE_MS,
        monotonicBeforeRequestMs: 10_000,
        leaseEpoch: 2,
      };
      const est = estimateServerTime(anchor, 15_500, 2);
      expect(est).toEqual({
        estimatedServerNowMs: BASE_MS + 5_500,
        elapsedSinceAnchorMs: 5_500,
        taipeiDate: '2026-12-03',
      });

      // Exact 45s boundary still fresh; >45s fails closed
      expect(estimateServerTime(anchor, 10_000 + FACE_STATION_FRESH_MS, 2)).not.toBeNull();
      expect(estimateServerTime(anchor, 10_000 + FACE_STATION_FRESH_MS + 1, 2)).toBeNull();

      // Missing anchor, negative elapsed, or wrong epoch fails closed
      expect(estimateServerTime(null, 15_500, 2)).toBeNull();
      expect(estimateServerTime(anchor, 9_999, 2)).toBeNull();
      expect(estimateServerTime(anchor, 15_500, 3)).toBeNull();

      // UTC late evening crosses into next Taipei calendar day (UTC+8)
      expect(formatTaipeiDate(Date.parse('2026-12-03T16:00:00.000Z'))).toBe('2026-12-04');
      expect(formatTaipeiDate(Date.parse('2026-12-03T15:59:59.000Z'))).toBe('2026-12-03');
    });
  });

  describe('verifyFaceOrderReceipt', () => {
    it('accepts a matching CreateOrder receipt correlated by UUIDv5 IDs, student fingerprint, and dataset', async () => {
      const result = await verifyFaceOrderReceipt({
        event: makeEvent({ claim: makeClaim() }),
        claim: makeClaim(),
        receipt: makeReceipt(),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      });
      expect(result).toEqual({
        ok: true,
        commandId: COMMAND_ID,
        transactionId: TRANSACTION_ID,
        studentId: STUDENT_ID,
        datasetId: DATASET_ID,
      });
    });

    it('rejects missing claim, wrong kind, wrong commandId, same-commandId wrong transactionId, same-commandId wrong studentId, and dataset mismatch', async () => {
      const claim = makeClaim();
      const event = makeEvent({ claim });

      // Missing claim
      expect(await verifyFaceOrderReceipt({
        event: makeEvent({ claim: null }),
        claim: null,
        receipt: makeReceipt(),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'MISSING_CLAIM' });

      // Wrong kind
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({ kind: 'CreatePayment' }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_KIND_MISMATCH' });

      // Wrong commandId
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({ commandId: OTHER_COMMAND_ID }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_COMMAND_ID_MISMATCH' });

      // Same commandId but wrong transactionId (Plan §P3 case 3 negative!)
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({
          commandId: COMMAND_ID,
          targets: { transactionId: OTHER_TRANSACTION_ID, studentId: STUDENT_ID, dayId: TODAY },
        }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_TRANSACTION_ID_MISMATCH' });

      // Same commandId + same transactionId but wrong studentId (fingerprint mismatch!)
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({
          commandId: COMMAND_ID,
          targets: { transactionId: TRANSACTION_ID, studentId: OTHER_STUDENT_ID, dayId: TODAY },
        }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_STUDENT_FINGERPRINT_MISMATCH' });

      // Invalid studentId
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({
          commandId: COMMAND_ID,
          targets: { transactionId: TRANSACTION_ID, studentId: 'not-a-uuid', dayId: TODAY },
        }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_STUDENT_INVALID' });

      // Current scope dataset mismatch
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt(),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: 'other-dataset',
      })).toEqual({ ok: false, reason: 'DATASET_MISMATCH' });

      // Receipt head dataset mismatch
      expect(await verifyFaceOrderReceipt({
        event,
        claim,
        receipt: makeReceipt({
          result: { head: { datasetId: 'other-dataset', seq: 10 } },
        }),
        expectedCommandId: COMMAND_ID,
        expectedTransactionId: TRANSACTION_ID,
        currentDatasetId: DATASET_ID,
      })).toEqual({ ok: false, reason: 'RECEIPT_DATASET_MISMATCH' });
    });
  });

  describe('decideFaceOrder pure decision table', () => {
    const freshServerTime = {
      estimatedServerNowMs: BASE_MS + 2_000,
      elapsedSinceAnchorMs: 2_000,
      taipeiDate: TODAY,
    };

    it('returns dispatch input for a valid pending unclaimed event within TTL', () => {
      const decision = decideFaceOrder({
        event: makeEvent(),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: [makeBinding()],
        serverTime: freshServerTime,
        goLiveDate: '2026-12-01',
      });
      expect(decision).toEqual({
        kind: 'dispatch',
        dayId: TODAY,
        studentId: STUDENT_ID,
        expectedStudentRevision: 4,
        expectedDayRevision: 3,
        mealKind: 'bento',
        mealPrice: 100,
        paidAmount: 0,
        menuRevision: 2,
        otherItemName: null,
        note: FACE_ORDER_NOTE,
      });
    });

    it('waits (never dispatches or rejects) for already claimed, already final, missing server time, or cross-day event not yet past 15s', () => {
      expect(decideFaceOrder({
        event: makeEvent({ claim: makeClaim() }),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: [makeBinding()],
        serverTime: freshServerTime,
      })).toEqual({ kind: 'wait', reason: 'ALREADY_CLAIMED' });

      expect(decideFaceOrder({
        event: makeEvent({
          state: 'accepted',
          claim: makeClaim(),
          result: {
            code: 'ORDERED',
            commandId: COMMAND_ID,
            transactionId: TRANSACTION_ID,
            leaseEpoch: 1,
            handledAtIso: new Date(BASE_MS + 1000).toISOString(),
            handledAtMs: BASE_MS + 1000,
          },
        }),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: [makeBinding()],
        serverTime: freshServerTime,
      })).toEqual({ kind: 'wait', reason: 'ALREADY_FINAL' });

      expect(decideFaceOrder({
        event: makeEvent(),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: [makeBinding()],
        serverTime: null,
      })).toEqual({ kind: 'wait', reason: 'SERVER_TIME_UNAVAILABLE' });

      // Created at 23:59:55 Taipei, checked at 00:00:02 next Taipei day (age 7s <= 15s): must NOT dispatch, wait for 15s expiry
      const beforeMidnightUtc = Date.parse('2026-12-03T15:59:55.000Z'); // 2026-12-03 23:59:55+08
      const afterMidnightUtc = Date.parse('2026-12-03T16:00:02.000Z');  // 2026-12-04 00:00:02+08
      expect(decideFaceOrder({
        event: makeEvent({ createdAtMs: beforeMidnightUtc, createdAtIso: new Date(beforeMidnightUtc).toISOString() }),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: [makeBinding()],
        serverTime: { estimatedServerNowMs: afterMidnightUtc, elapsedSinceAnchorMs: 1000, taipeiDate: '2026-12-04' },
      })).toEqual({ kind: 'wait', reason: 'EVENT_TOO_OLD_PENDING_SERVER_EXPIRY' });

      expect(decideFaceOrder({
        event: makeEvent(),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [],
        studentBindings: null,
        serverTime: freshServerTime,
      })).toEqual({ kind: 'wait', reason: 'BINDINGS_NOT_LOADED' });
    });

    it('rejects every Spec §3.5 / §3.6 precondition with the exact result code', () => {
      const base = {
        event: makeEvent(),
        device: makeDevice(),
        binding: makeBinding(),
        day: makeDay(),
        student: makeStudent(),
        studentDayTransactions: [] as FaceOrderTransactionCandidate[],
        studentBindings: [makeBinding()],
        serverTime: freshServerTime,
        goLiveDate: '2026-12-01',
      };

      // TTL expired (>15s)
      expect(decideFaceOrder({
        ...base,
        serverTime: { estimatedServerNowMs: BASE_MS + FACE_EVENT_TTL_MS + 1, elapsedSinceAnchorMs: 1000, taipeiDate: TODAY },
      })).toEqual({ kind: 'reject', code: 'EXPIRED' });

      // Device missing or inactive
      expect(decideFaceOrder({ ...base, device: null })).toEqual({ kind: 'reject', code: 'DEVICE_INACTIVE' });
      expect(decideFaceOrder({ ...base, device: makeDevice({ active: false }) })).toEqual({ kind: 'reject', code: 'DEVICE_INACTIVE' });

      // Binding missing / pending / revoked / removed / wrong device / stale faceRevision / stale bindingRevision
      expect(decideFaceOrder({ ...base, binding: null })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ state: 'pending', studentId: null }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ state: 'revoked', studentId: null }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ state: 'removed', label: '', codeHint: '', studentId: null }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ deviceUid: 'other-device' }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ faceRevision: 2 }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
      expect(decideFaceOrder({ ...base, binding: makeBinding({ bindingRevision: 3 }) })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });

      // Day missing / closed / no menu / before goLiveDate
      expect(decideFaceOrder({ ...base, day: null })).toEqual({ kind: 'reject', code: 'DAY_NOT_READY' });
      expect(decideFaceOrder({ ...base, day: makeDay({ status: 'closed' }) })).toEqual({ kind: 'reject', code: 'DAY_CLOSED' });
      expect(decideFaceOrder({ ...base, day: makeDay({ menu: null }) })).toEqual({ kind: 'reject', code: 'DAY_NOT_READY' });
      expect(decideFaceOrder({ ...base, goLiveDate: '2026-12-10' })).toEqual({ kind: 'reject', code: 'DAY_NOT_READY' });

      // Student missing / inactive / future openingBalance.asOfDate
      expect(decideFaceOrder({ ...base, student: null })).toEqual({ kind: 'reject', code: 'REJECTED_OTHER' });
      expect(decideFaceOrder({ ...base, student: makeStudent({ status: 'inactive' }) })).toEqual({ kind: 'reject', code: 'ACCOUNT_INACTIVE' });
      expect(decideFaceOrder({ ...base, student: makeStudent({ openingBalance: { asOfDate: '2026-12-05' } }) })).toEqual({ kind: 'reject', code: 'DAY_NOT_READY' });

      // Active bento blocks; overflow (>50) fails closed; voided bento, other meal, payment do NOT block
      expect(decideFaceOrder({
        ...base,
        studentDayTransactions: [{ status: 'active', type: 'order', mealKind: 'bento' }],
      })).toEqual({ kind: 'reject', code: 'ALREADY_ORDERED' });

      expect(decideFaceOrder({
        ...base,
        studentDayTransactions: [],
        studentDayTransactionsOverflow: true,
      })).toEqual({ kind: 'reject', code: 'REJECTED_OTHER' });

      expect(decideFaceOrder({
        ...base,
        studentDayTransactions: [
          { status: 'voided', type: 'order', mealKind: 'bento' },
          { status: 'active', type: 'order', mealKind: 'other' },
          { status: 'active', type: 'payment', mealKind: null },
        ],
      }).kind).toBe('dispatch');

      // Spec v3 D1: shared account allows activeBentoCount < bound face count; non-bound faces ignored;
      // overflow (>100) fails closed as REJECTED_OTHER; missing/non-bound own binding rejects BINDING_NOT_BOUND.
      const siblingBound = makeBinding({ enrollmentId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e' });
      const siblingPending = makeBinding({ enrollmentId: 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f', state: 'pending', studentId: null });
      expect(decideFaceOrder({
        ...base,
        studentBindings: [makeBinding(), siblingBound, siblingPending],
        studentDayTransactions: [{ status: 'active', type: 'order', mealKind: 'bento' }],
      }).kind).toBe('dispatch');

      expect(decideFaceOrder({
        ...base,
        studentBindings: [makeBinding(), siblingBound, siblingPending],
        studentDayTransactions: [
          { status: 'active', type: 'order', mealKind: 'bento' },
          { status: 'active', type: 'order', mealKind: 'bento' },
        ],
      })).toEqual({ kind: 'reject', code: 'ALREADY_ORDERED' });

      expect(decideFaceOrder({
        ...base,
        studentBindings: [],
        studentBindingsOverflow: true,
      })).toEqual({ kind: 'reject', code: 'REJECTED_OTHER' });

      expect(decideFaceOrder({
        ...base,
        studentBindings: [siblingBound],
      })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });

      expect(decideFaceOrder({
        ...base,
        studentBindings: [makeBinding({ state: 'pending', studentId: null })],
      })).toEqual({ kind: 'reject', code: 'BINDING_NOT_BOUND' });
    });
  });
});
