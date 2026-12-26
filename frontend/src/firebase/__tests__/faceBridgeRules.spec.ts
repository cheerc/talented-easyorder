// @ts-expect-error Node-only file access reads firestore.rules and the contract fixture in Emulator tests.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path access locates firestore.rules and the contract fixture.
import path from 'node:path';
// @ts-expect-error Node-only crypto verifies the RFC 4122 UUIDv5 and SHA-256 fixture vectors.
import { createHash } from 'node:crypto';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type DocumentData,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_FACE_BRIDGE === 'true';
if (required && !emulatorHost) {
  throw new Error('FaceOrder bridge Rules suite requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
}
const describeWithEmulator = emulatorHost ? describe : describe.skip;
const [emulatorName = '127.0.0.1', emulatorPortText = '8080'] = (emulatorHost ?? '').split(':');

const defaultRulesPath = path.resolve(process.cwd(), process.cwd().endsWith('frontend') ? '../firestore.rules' : 'firestore.rules');
const rulesPath = process.env.EASYORDER_TEST_RULES_PATH ?? defaultRulesPath;
const fixturePath = path.resolve(
  process.cwd(),
  process.cwd().endsWith('frontend')
    ? 'src/firebase/__tests__/fixtures/faceBridge/contract-v3.json'
    : 'frontend/src/firebase/__tests__/fixtures/faceBridge/contract-v3.json',
);

interface ContractFixture {
  contractVersion: number;
  projectId: string;
  namespaces: { NS_FACE_COMMAND: string; NS_FACE_TRANSACTION: string };
  uuidV5TestVector: {
    eventId: string;
    commandId: string;
    transactionId: string;
    studentId: string;
    studentFingerprint: string;
  };
  constants: Record<string, number>;
  resultCodes: {
    accepted: string[];
    uncertain: string[];
    rejected: string[];
    statesByCode: Record<string, string>;
  };
  samples: {
    faceDevice: Record<string, unknown>;
    faceStation: Record<string, unknown>;
    faceBinding: Record<string, Record<string, unknown>>;
    faceOrderEvent: Record<string, Record<string, unknown>>;
  };
}

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8') as string) as ContractFixture;

// 時限兩側的測試時間都由契約常數推導：時限內留 3 秒給慢機器上的寫入往返，超過 1 秒就要拒絕。
const EVENT_TTL_MS = fixture.constants.FACE_EVENT_TTL_MS!;
const STATION_FRESH_MS = fixture.constants.FACE_STATION_FRESH_MS!;
const INSIDE_MARGIN_MS = 3_000;
const OVERSHOOT_MS = 1_000;

function timeAgo(ms: number): Timestamp {
  return Timestamp.fromMillis(Date.now() - ms);
}

const STAFF_A = { uid: 'face-staff-a', email: 'face-staff-a@example.test', displayName: '合成操作員甲', active: true };
const STAFF_B = { uid: 'face-staff-b', email: 'face-staff-b@example.test', displayName: '合成操作員乙', active: true };
const STAFF_INACTIVE = { uid: 'face-staff-inactive', email: 'face-staff-inactive@example.test', displayName: '停用操作員', active: false };
const STRANGER_GOOGLE = { uid: 'face-stranger-google', email: 'face-stranger@example.test' };

const DEVICE_A = { uid: 'demo-face-device-01', email: 'face-device-01@example.test', active: true, label: 'faceorder-01' };
const DEVICE_B = { uid: 'demo-face-device-02', email: 'face-device-02@example.test', active: true, label: 'faceorder-02' };
const DEVICE_INACTIVE = { uid: 'demo-face-device-inactive', email: 'face-device-inactive@example.test', active: false, label: 'faceorder-off' };
const DEVICE_NO_DOC = { uid: 'demo-face-device-nodoc', email: 'face-device-nodoc@example.test' };

const EPOCH = 1;
const DATASET_ID = 'demo-face-dataset-v1';
const STUDENT_A = '11111111-1111-4111-8111-111111111111';
const STUDENT_B = '22222222-2222-4222-8222-222222222222';
const MISSING_STUDENT = '33333333-3333-4333-8333-333333333333';

const ENROLLMENT_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ENROLLMENT_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const ENROLLMENT_C = 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f';
const EVENT_A = '3f2b8c1e-5d47-4a9b-8e21-6c0f9d7a1b34';
const EVENT_B = '4f3c9d2e-6e58-4b0c-9f32-7d1a0e8b2c45';
const CMD_A = '1bcc397a-fa19-5ecb-94fa-2c6df34fdfd8';
const TX_A = '97f7d09e-9445-5974-a946-c5250e4473e2';
const TX_OTHER = '88e6c98d-8334-5863-9835-b4149d3362d1';
const FINGERPRINT_A = '5bbe5b2a7bc13988e948ea6238f0e792cdd5775ee5caf207f55c7e83132bd1fe';

let env: RulesTestEnvironment;

function staffDb(
  user: { uid: string; email: string },
  claims: { email_verified?: boolean; provider?: string } = {},
): Firestore {
  return env.authenticatedContext(user.uid, {
    email: user.email,
    email_verified: claims.email_verified ?? true,
    firebase: { sign_in_provider: (claims.provider ?? 'google.com') as 'google.com' },
  }).firestore() as unknown as Firestore;
}

function deviceDb(
  user: { uid: string; email: string },
  claims: { email_verified?: boolean; provider?: string } = {},
): Firestore {
  return env.authenticatedContext(user.uid, {
    email: user.email,
    email_verified: claims.email_verified ?? false,
    firebase: { sign_in_provider: (claims.provider ?? 'password') as 'google.com' },
  }).firestore() as unknown as Firestore;
}

function anonymousDb(): Firestore {
  return env.unauthenticatedContext().firestore() as unknown as Firestore;
}

async function admin<T>(run: (db: Firestore) => Promise<T>): Promise<T> {
  let result!: T;
  await env.withSecurityRulesDisabled(async context => {
    result = await run(context.firestore() as unknown as Firestore);
  });
  return result;
}

async function seedBase(): Promise<void> {
  const now = Timestamp.now();
  await admin(async db => {
    await setDoc(doc(db, `operators/${STAFF_A.uid}`), STAFF_A);
    await setDoc(doc(db, `operators/${STAFF_B.uid}`), STAFF_B);
    await setDoc(doc(db, `operators/${STAFF_INACTIVE.uid}`), STAFF_INACTIVE);
    await setDoc(doc(db, 'system/accessLease'), { holderUid: STAFF_A.uid, epoch: EPOCH, updatedAt: now });
    await setDoc(doc(db, 'system/dataHead'), {
      schemaVersion: 1,
      datasetId: DATASET_ID,
      seq: 1,
      lastCommandId: null,
      maintenance: false,
      goLiveDate: '2026-10-01',
      updatedAt: now,
    });
    await setDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), DEVICE_A);
    await setDoc(doc(db, `faceDevices/${DEVICE_B.uid}`), DEVICE_B);
    await setDoc(doc(db, `faceDevices/${DEVICE_INACTIVE.uid}`), DEVICE_INACTIVE);
    await setDoc(doc(db, `students/${STUDENT_A}`), {
      studentId: STUDENT_A,
      studentCode: '001',
      displayName: '合成學員甲',
      aliases: [],
      status: 'active',
      openingBalance: { amount: 0, asOfDate: '2026-10-01', note: '', createdAt: now },
      currentBalance: 100,
      createdAt: now,
      revision: 1,
      lastCommandId: CMD_A,
      updatedAt: now,
    });
    await setDoc(doc(db, `students/${STUDENT_B}`), {
      studentId: STUDENT_B,
      studentCode: '002',
      displayName: '合成學員乙',
      aliases: [],
      status: 'active',
      openingBalance: { amount: 0, asOfDate: '2026-10-01', note: '', createdAt: now },
      currentBalance: 100,
      createdAt: now,
      revision: 1,
      lastCommandId: CMD_A,
      updatedAt: now,
    });
    await setDoc(doc(db, 'faceStation/current'), {
      schemaVersion: 1,
      heartbeatAt: now,
      leaseEpoch: EPOCH,
    });
  });
}

function makeBindingDoc(overrides: Partial<DocumentData> = {}): DocumentData {
  const now = Timestamp.now();
  return {
    schemaVersion: 1,
    enrollmentId: ENROLLMENT_A,
    deviceUid: DEVICE_A.uid,
    label: '合成學員甲',
    codeHint: '001',
    requestedAt: now,
    faceRevision: 1,
    bindingRevision: 2,
    state: 'bound',
    decisionLeaseEpoch: EPOCH,
    studentId: STUDENT_A,
    decidedAt: now,
    ...overrides,
  };
}

function makeEventCreatePayload(overrides: Partial<DocumentData> = {}): DocumentData {
  return {
    schemaVersion: 1,
    eventId: EVENT_A,
    deviceUid: DEVICE_A.uid,
    enrollmentId: ENROLLMENT_A,
    faceRevision: 1,
    bindingRevision: 2,
    action: 'order',
    createdAt: serverTimestamp(),
    state: 'pending',
    claim: null,
    result: null,
    ...overrides,
  };
}

function makeClaimPayload(overrides: Partial<DocumentData> = {}): DocumentData {
  return {
    commandId: CMD_A,
    transactionId: TX_A,
    studentFingerprint: FINGERPRINT_A,
    bindingRevision: 2,
    datasetId: DATASET_ID,
    leaseEpoch: EPOCH,
    claimedAt: serverTimestamp(),
    ...overrides,
  };
}

function makeCommandReceipt(overrides: Partial<DocumentData> = {}): DocumentData {
  const now = Timestamp.now();
  const baseHead = {
    schemaVersion: 1,
    datasetId: DATASET_ID,
    seq: 1,
    lastCommandId: null,
    maintenance: false,
    goLiveDate: '2026-10-01',
    updatedAt: now,
  };
  return {
    commandId: CMD_A,
    kind: 'CreateOrder',
    seq: 2,
    leaseEpoch: EPOCH,
    actor: { uid: STAFF_A.uid, email: STAFF_A.email },
    committedAt: now,
    businessDate: '2026-12-03',
    studentId: STUDENT_A,
    targets: { studentId: STUDENT_A, dayId: '2026-12-03', transactionId: TX_A },
    expectedRevisions: { student: 1, day: 1 },
    before: { head: baseHead },
    after: { head: { ...baseHead, seq: 2, lastCommandId: CMD_A } },
    reason: null,
    cashEffect: { before: 0, after: 0, delta: 0, reasonKind: 'none', refundAmount: 0 },
    payload: {},
    inputFingerprint: '0'.repeat(64),
    ...overrides,
  };
}

function uuidV5Node(namespace: string, name: string): string {
  const nsBytes = new Uint8Array(namespace.replace(/-/g, '').match(/.{2}/g)!.map(hex => parseInt(hex, 16)));
  const digest = createHash('sha1').update(nsBytes).update(name, 'utf8').digest() as Uint8Array;
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function hydrateFixture(sample: Record<string, unknown>, preservedTimestamp?: Timestamp): DocumentData {
  const out: DocumentData = {};
  for (const [key, value] of Object.entries(sample)) {
    if (value === '__SERVER_TIMESTAMP__') out[key] = serverTimestamp();
    else if (value === '__PRESERVED_TIMESTAMP__') out[key] = preservedTimestamp ?? Timestamp.now();
    else out[key] = value;
  }
  return out;
}

describeWithEmulator('FaceOrder bridge firestore.rules (P1)', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'demo-easyorder',
      firestore: {
        host: emulatorName,
        port: Number(emulatorPortText),
        rules: readFileSync(rulesPath, 'utf8') as string,
      },
    });
  }, 60_000);

  afterAll(async () => {
    await env.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await seedBase();
  });

  describe('1. 平板建立與操作事件 (faceOrderEvents)', () => {
    beforeEach(async () => {
      await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc()));
    });

    it('允許有效裝置建立合法 pending 事件', async () => {
      const db = deviceDb(DEVICE_A);
      await assertSucceeds(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload()));
    });

    it('拒絕缺欄、多欄、非法值、非 serverTimestamp、非法 UUID、版本不符或覆寫／更新／刪除／列舉', async () => {
      const db = deviceDb(DEVICE_A);

      // Missing required field
      const missingAction = makeEventCreatePayload();
      delete missingAction.action;
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), missingAction));

      const missingResult = makeEventCreatePayload();
      delete missingResult.result;
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), missingResult));

      // Extra field (including forbidden student identity fields)
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ studentId: STUDENT_A })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ extra: true })));

      // Wrong deviceUid / schemaVersion / action / state / claim / result / createdAt
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ deviceUid: DEVICE_B.uid })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ schemaVersion: 2 })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ action: 'cancel' })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ state: 'accepted' })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ claim: makeClaimPayload() })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({
        createdAt: Timestamp.fromMillis(Date.now() - 1000),
      })));

      // Invalid eventId (uppercase UUID v4, UUID v5, docId mismatch)
      const upperV4 = EVENT_A.toUpperCase();
      await assertFails(setDoc(doc(db, `faceOrderEvents/${upperV4}`), makeEventCreatePayload({ eventId: upperV4 })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${CMD_A}`), makeEventCreatePayload({ eventId: CMD_A })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ eventId: EVENT_B })));

      // Mismatched faceRevision or bindingRevision
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ faceRevision: 2 })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ bindingRevision: 1 })));

      // Binding not bound (pending / revoked / removed / owned by other device)
      await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), makeBindingDoc({
        enrollmentId: ENROLLMENT_B, state: 'pending', studentId: null, decisionLeaseEpoch: null, decidedAt: null,
      })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ enrollmentId: ENROLLMENT_B })));

      await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), makeBindingDoc({
        enrollmentId: ENROLLMENT_B, deviceUid: DEVICE_B.uid,
      })));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ enrollmentId: ENROLLMENT_B })));

      // Create valid event first, then prove overwrite / update / delete / list are all denied
      await assertSucceeds(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload()));
      await assertFails(setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload()));
      await assertFails(updateDoc(doc(db, `faceOrderEvents/${EVENT_A}`), { state: 'rejected' }));
      await assertFails(deleteDoc(doc(db, `faceOrderEvents/${EVENT_A}`)));
      await assertFails(getDocs(query(collection(db, 'faceOrderEvents'), limit(5))));
      await assertFails(getDocs(query(collection(db, 'faceOrderEvents'), where('deviceUid', '==', DEVICE_A.uid), limit(5))));
    });
  });

  describe('2. 平板讀取事件 (faceOrderEvents)', () => {
    it('允許讀自己的事件與不存在的事件，拒絕讀別台裝置的事件', async () => {
      const now = Timestamp.now();
      await admin(async db => {
        await setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), {
          schemaVersion: 1, eventId: EVENT_A, deviceUid: DEVICE_A.uid, enrollmentId: ENROLLMENT_A,
          faceRevision: 1, bindingRevision: 2, action: 'order', createdAt: now, state: 'pending', claim: null, result: null,
        });
        await setDoc(doc(db, `faceOrderEvents/${EVENT_B}`), {
          schemaVersion: 1, eventId: EVENT_B, deviceUid: DEVICE_B.uid, enrollmentId: ENROLLMENT_B,
          faceRevision: 1, bindingRevision: 2, action: 'order', createdAt: now, state: 'pending', claim: null, result: null,
        });
      });

      const dbA = deviceDb(DEVICE_A);
      const ownSnap = await assertSucceeds(getDoc(doc(dbA, `faceOrderEvents/${EVENT_A}`)));
      expect(ownSnap.exists()).toBe(true);

      const missingSnap = await assertSucceeds(getDoc(doc(dbA, 'faceOrderEvents/5a4b3c2d-1e0f-4a9b-8c7d-6e5f4a3b2c1d')));
      expect(missingSnap.exists()).toBe(false);

      await assertFails(getDoc(doc(dbA, `faceOrderEvents/${EVENT_B}`)));
    });
  });

  describe('3. 平板管理綁定 (faceBindings)', () => {
    it('允許建立 pending、改標籤或升臉版本重設為 pending、改寫 removed tombstone、讀列自己的綁定', async () => {
      const dbA = deviceDb(DEVICE_A);
      const refA = doc(dbA, `faceBindings/${ENROLLMENT_A}`);

      // Create pending
      await assertSucceeds(setDoc(refA, {
        schemaVersion: 1,
        enrollmentId: ENROLLMENT_A,
        deviceUid: DEVICE_A.uid,
        label: '合成學員甲',
        codeHint: '001',
        requestedAt: serverTimestamp(),
        faceRevision: 1,
        bindingRevision: 1,
        state: 'pending',
        decisionLeaseEpoch: null,
        studentId: null,
        decidedAt: null,
      }));
      const created = await assertSucceeds(getDoc(refA));
      expect(created.exists()).toBe(true);

      // Staff binds it (rev 2)
      const sDb = staffDb(STAFF_A);
      await assertSucceeds(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_A}`), {
        state: 'bound',
        studentId: STUDENT_A,
        studentCode: '001',
        bindingRevision: 2,
        decisionLeaseEpoch: EPOCH,
        decidedAt: serverTimestamp(),
      }));

      // Device updates label & jumps faceRevision 1 -> 3 -> must reset to pending and clear staff fields
      await assertSucceeds(updateDoc(refA, {
        label: '合成學員甲新名',
        codeHint: '001A',
        studentCode: deleteField(),
        faceRevision: 3,
        bindingRevision: 3,
        state: 'pending',
        decisionLeaseEpoch: null,
        studentId: null,
        decidedAt: null,
        requestedAt: serverTimestamp(),
      }));

      // Device lists own bindings within limit(500)
      const listSnap = await assertSucceeds(getDocs(query(collection(dbA, 'faceBindings'), where('deviceUid', '==', DEVICE_A.uid), limit(500))));
      expect(listSnap.size).toBe(1);

      // Device removes binding -> tombstone
      await assertSucceeds(updateDoc(refA, {
        label: '',
        codeHint: '',
        bindingRevision: 4,
        state: 'removed',
        decisionLeaseEpoch: null,
        studentId: null,
        decidedAt: null,
      }));

      // Tombstone cannot be revived or modified again
      await assertFails(updateDoc(refA, {
        label: '復活嘗試',
        codeHint: '001',
        faceRevision: 4,
        bindingRevision: 5,
        state: 'pending',
        requestedAt: serverTimestamp(),
      }));
    });

    it('拒絕平板自設 bound/studentId、未重設改臉、臉版本倒退、改 deviceUid、實體刪除、越權讀列或超限 list', async () => {
      const dbA = deviceDb(DEVICE_A);
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc());
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), makeBindingDoc({ enrollmentId: ENROLLMENT_B, deviceUid: DEVICE_B.uid }));
      });

      const newId = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f';
      // Create with state=bound or non-null studentId or bindingRevision != 1
      await assertFails(setDoc(doc(dbA, `faceBindings/${newId}`), {
        schemaVersion: 1, enrollmentId: newId, deviceUid: DEVICE_A.uid, label: '甲', codeHint: '',
        requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 1, state: 'bound',
        decisionLeaseEpoch: null, studentId: STUDENT_A, decidedAt: null,
      }));
      await assertFails(setDoc(doc(dbA, `faceBindings/${newId}`), {
        schemaVersion: 1, enrollmentId: newId, deviceUid: DEVICE_A.uid, label: '甲', codeHint: '',
        requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 2, state: 'pending',
        decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));
      // Label length > 20 or empty on pending, codeHint > 32
      await assertFails(setDoc(doc(dbA, `faceBindings/${newId}`), {
        schemaVersion: 1, enrollmentId: newId, deviceUid: DEVICE_A.uid, label: '甲'.repeat(21), codeHint: '',
        requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 1, state: 'pending',
        decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));
      await assertFails(setDoc(doc(dbA, `faceBindings/${newId}`), {
        schemaVersion: 1, enrollmentId: newId, deviceUid: DEVICE_A.uid, label: '甲', codeHint: 'x'.repeat(33),
        requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 1, state: 'pending',
        decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));

      // Update bound without resetting to pending
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`), {
        faceRevision: 2, bindingRevision: 3, requestedAt: serverTimestamp(),
      }));
      // Update keeping studentId non-null
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`), {
        label: '改名', bindingRevision: 3, state: 'pending', decisionLeaseEpoch: null, decidedAt: null, requestedAt: serverTimestamp(),
      }));
      // Face revision rollback
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { faceRevision: 3 }));
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`), {
        faceRevision: 2, bindingRevision: 3, state: 'pending', decisionLeaseEpoch: null, studentId: null, decidedAt: null, requestedAt: serverTimestamp(),
      }));
      // Change deviceUid
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`), {
        deviceUid: DEVICE_B.uid, bindingRevision: 3, state: 'pending', decisionLeaseEpoch: null, studentId: null, decidedAt: null, requestedAt: serverTimestamp(),
      }));
      // Non-empty label on removed tombstone
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`), {
        label: '未清空', codeHint: '', bindingRevision: 3, state: 'removed', decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));
      // Physical delete
      await assertFails(deleteDoc(doc(dbA, `faceBindings/${ENROLLMENT_A}`)));

      // Cross-device read/update/list & missing/excessive list limit
      await assertFails(getDoc(doc(dbA, `faceBindings/${ENROLLMENT_B}`)));
      await assertFails(updateDoc(doc(dbA, `faceBindings/${ENROLLMENT_B}`), {
        label: '', codeHint: '', bindingRevision: 3, state: 'removed', decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));
      await assertFails(getDocs(query(collection(dbA, 'faceBindings'), limit(5))));
      await assertFails(getDocs(query(collection(dbA, 'faceBindings'), where('deviceUid', '==', DEVICE_B.uid), limit(5))));
      await assertFails(getDocs(query(collection(dbA, 'faceBindings'), where('deviceUid', '==', DEVICE_A.uid))));
      await assertFails(getDocs(query(collection(dbA, 'faceBindings'), where('deviceUid', '==', DEVICE_A.uid), limit(501))));
    });
  });

  describe('4. 平板讀寫心跳 (faceStation/current)', () => {
    it('允許有效裝置讀取 faceStation/current，拒絕寫入、刪除與列舉', async () => {
      const dbA = deviceDb(DEVICE_A);
      const snap = await assertSucceeds(getDoc(doc(dbA, 'faceStation/current')));
      expect(snap.exists()).toBe(true);

      await assertFails(setDoc(doc(dbA, 'faceStation/current'), {
        schemaVersion: 1, heartbeatAt: serverTimestamp(), leaseEpoch: EPOCH,
      }));
      await assertFails(updateDoc(doc(dbA, 'faceStation/current'), { heartbeatAt: serverTimestamp() }));
      await assertFails(deleteDoc(doc(dbA, 'faceStation/current')));
      await assertFails(getDocs(query(collection(dbA, 'faceStation'), limit(5))));
      await assertFails(getDoc(doc(dbA, 'faceStation/other')));
    });
  });

  describe('5. 平板隔離：既有集合與別台裝置讀寫全拒', () => {
    it('逐一證明平板對所有既有集合與他人 faceDevices 的讀寫均被拒（即使加入 operators 白名單）', async () => {
      const now = Timestamp.now();
      await admin(async db => {
        // Even if someone mistakenly puts the tablet UID into operators, sign_in_provider == 'password' still fails staff rules.
        await setDoc(doc(db, `operators/${DEVICE_A.uid}`), {
          uid: DEVICE_A.uid, email: DEVICE_A.email, displayName: '誤加平板', active: true,
        });
        await setDoc(doc(db, 'studentCodes/001'), { studentId: STUDENT_A, lastCommandId: CMD_A, updatedAt: now });
        await setDoc(doc(db, 'days/2026-12-03'), { status: 'open', revision: 1, updatedAt: now });
        await setDoc(doc(db, 'days/2026-12-03/settlements/1'), { revision: 1, updatedAt: now });
        await setDoc(doc(db, 'backfillDays/2026-12-02'), { dayId: '2026-12-02', commandId: CMD_A });
        await setDoc(doc(db, 'postCloseEntries/entry-1'), { entryId: 'entry-1', commandId: CMD_A });
        await setDoc(doc(db, `transactions/${TX_A}`), { transactionId: TX_A, studentId: STUDENT_A, updatedAt: now });
        await setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt());
        await setDoc(doc(db, 'accessEvents/1'), { kind: 'acquire', holderUid: STAFF_A.uid, at: now });
        await setDoc(doc(db, 'vendors/vendor-1'), { vendorId: 'vendor-1', name: '合成便當', updatedAt: now });
      });

      const dbA = deviceDb(DEVICE_A);
      // Own faceDevice doc is readable, never writable/deletable; other device and list denied.
      await assertSucceeds(getDoc(doc(dbA, `faceDevices/${DEVICE_A.uid}`)));
      await assertFails(updateDoc(doc(dbA, `faceDevices/${DEVICE_A.uid}`), { active: false }));
      await assertFails(deleteDoc(doc(dbA, `faceDevices/${DEVICE_A.uid}`)));
      await assertFails(setDoc(doc(dbA, 'faceDevices/new-device'), { uid: 'new-device', email: 'x@example.test', active: true, label: 'x' }));
      await assertFails(getDoc(doc(dbA, `faceDevices/${DEVICE_B.uid}`)));
      await assertFails(getDocs(query(collection(dbA, 'faceDevices'), limit(5))));

      const forbiddenDocs = [
        `students/${STUDENT_A}`,
        'studentCodes/001',
        'days/2026-12-03',
        'days/2026-12-03/settlements/1',
        'backfillDays/2026-12-02',
        'postCloseEntries/entry-1',
        `transactions/${TX_A}`,
        `commands/${CMD_A}`,
        'system/dataHead',
        'system/accessLease',
        `operators/${STAFF_A.uid}`,
        `operators/${DEVICE_A.uid}`,
        'accessEvents/1',
        'vendors/vendor-1',
      ];
      for (const docPath of forbiddenDocs) {
        await assertFails(getDoc(doc(dbA, docPath)));
        await assertFails(setDoc(doc(dbA, docPath), { probe: true }));
        await assertFails(updateDoc(doc(dbA, docPath), { probe: true }));
        await assertFails(deleteDoc(doc(dbA, docPath)));
      }

      const forbiddenCollections = [
        'students',
        'studentCodes',
        'days',
        'days/2026-12-03/settlements',
        'backfillDays',
        'postCloseEntries',
        'transactions',
        'commands',
        'operators',
        'accessEvents',
        'vendors',
      ];
      for (const colPath of forbiddenCollections) {
        await assertFails(getDocs(query(collection(dbA, colPath), limit(5))));
      }
    });
  });

  describe('6. 非法裝置身分全拒', () => {
    it('active: false、無 faceDevices 文件、email 不符、Google 冒充裝置與匿名帳號均被拒', async () => {
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({ deviceUid: DEVICE_INACTIVE.uid }));
        // Also seed a faceDevices doc matching a Google staff UID to prove provider separation.
        await setDoc(doc(db, `faceDevices/${STRANGER_GOOGLE.uid}`), {
          uid: STRANGER_GOOGLE.uid, email: STRANGER_GOOGLE.email, active: true, label: 'fake-google-device',
        });
      });

      const badDbs: Array<{ label: string; db: Firestore; uid: string }> = [
        { label: 'inactive device', db: deviceDb(DEVICE_INACTIVE), uid: DEVICE_INACTIVE.uid },
        { label: 'password without faceDevices doc', db: deviceDb(DEVICE_NO_DOC), uid: DEVICE_NO_DOC.uid },
        { label: 'email mismatch', db: deviceDb({ uid: DEVICE_A.uid, email: 'wrong@example.test' }), uid: DEVICE_A.uid },
        { label: 'Google masquerading as device', db: staffDb(STRANGER_GOOGLE), uid: STRANGER_GOOGLE.uid },
        { label: 'unauthenticated', db: anonymousDb(), uid: DEVICE_A.uid },
      ];

      for (const actor of badDbs) {
        await assertFails(getDoc(doc(actor.db, `faceDevices/${actor.uid}`)));
        await assertFails(getDoc(doc(actor.db, 'faceStation/current')));
        await assertFails(getDoc(doc(actor.db, `faceBindings/${ENROLLMENT_A}`)));
        await assertFails(setDoc(doc(actor.db, `faceBindings/${ENROLLMENT_B}`), {
          schemaVersion: 1, enrollmentId: ENROLLMENT_B, deviceUid: actor.uid, label: '甲', codeHint: '001',
          requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 1, state: 'pending',
          decisionLeaseEpoch: null, studentId: null, decidedAt: null,
        }));
        await assertFails(setDoc(doc(actor.db, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ deviceUid: actor.uid })));
      }

      // Active staff (Google provider) also cannot use device-only create paths even if listed in faceDevices
      await admin(db => setDoc(doc(db, `faceDevices/${STAFF_A.uid}`), {
        uid: STAFF_A.uid, email: STAFF_A.email, active: true, label: 'staff-as-device',
      }));
      const sDb = staffDb(STAFF_A);
      await assertFails(setDoc(doc(sDb, `faceBindings/${ENROLLMENT_B}`), {
        schemaVersion: 1, enrollmentId: ENROLLMENT_B, deviceUid: STAFF_A.uid, label: '甲', codeHint: '001',
        requestedAt: serverTimestamp(), faceRevision: 1, bindingRevision: 1, state: 'pending',
        decisionLeaseEpoch: null, studentId: null, decidedAt: null,
      }));
      await assertFails(setDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ deviceUid: STAFF_A.uid })));
    });
  });

  describe('7. 櫃台持有人操作裝置、心跳與綁定', () => {
    it('允許 get 裝置、寫新鮮心跳、get／list 綁定（含 Spec §3.7 排除 removed 查詢形狀）、確認／改綁／撤銷／移除', async () => {
      const sDb = staffDb(STAFF_A);
      // get device (not list)
      await assertSucceeds(getDoc(doc(sDb, `faceDevices/${DEVICE_A.uid}`)));
      await assertFails(getDocs(query(collection(sDb, 'faceDevices'), limit(5))));
      await assertFails(updateDoc(doc(sDb, `faceDevices/${DEVICE_A.uid}`), { active: false }));

      // Create & update heartbeat
      await admin(db => deleteDoc(doc(db, 'faceStation/current')));
      await assertSucceeds(setDoc(doc(sDb, 'faceStation/current'), {
        schemaVersion: 1, heartbeatAt: serverTimestamp(), leaseEpoch: EPOCH,
      }));
      await assertSucceeds(updateDoc(doc(sDb, 'faceStation/current'), {
        heartbeatAt: serverTimestamp(), leaseEpoch: EPOCH,
      }));
      await assertSucceeds(getDoc(doc(sDb, 'faceStation/current')));
      await assertFails(getDocs(query(collection(sDb, 'faceStation'), limit(5))));
      await assertFails(deleteDoc(doc(sDb, 'faceStation/current')));

      // Seed pending + removed bindings to verify staff get, list(500), and Spec §3.7 non-removed query
      const now = Timestamp.now();
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({
          state: 'pending', bindingRevision: 1, studentId: null, decisionLeaseEpoch: null, decidedAt: null, requestedAt: now,
        }));
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), makeBindingDoc({
          enrollmentId: ENROLLMENT_B, state: 'removed', label: '', codeHint: '', bindingRevision: 2, studentId: null, decisionLeaseEpoch: EPOCH, decidedAt: now, requestedAt: now,
        }));
      });

      await assertSucceeds(getDoc(doc(sDb, `faceBindings/${ENROLLMENT_A}`)));
      await assertSucceeds(getDocs(query(collection(sDb, 'faceBindings'), limit(500))));
      // Spec §3.7 staff non-removed query shape (state in ['pending', 'bound', 'revoked'], limit(101))
      const activeList = await assertSucceeds(getDocs(query(
        collection(sDb, 'faceBindings'),
        where('state', 'in', ['pending', 'bound', 'revoked']),
        limit(101),
      )));
      expect(activeList.docs.map(d => d.id)).toEqual([ENROLLMENT_A]);

      // Deny missing limit or limit 501
      await assertFails(getDocs(collection(sDb, 'faceBindings')));
      await assertFails(getDocs(query(collection(sDb, 'faceBindings'), limit(501))));

      // Confirm (rev 1 -> 2), rebind (rev 2 -> 3), unbind (rev 3 -> 4), remove (rev 4 -> 5)
      const refA = doc(sDb, `faceBindings/${ENROLLMENT_A}`);
      await assertSucceeds(updateDoc(refA, {
        state: 'bound', studentId: STUDENT_A, studentCode: '001', bindingRevision: 2, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertSucceeds(updateDoc(refA, {
        state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertSucceeds(updateDoc(refA, {
        state: 'pending', studentId: null, studentCode: deleteField(), bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertSucceeds(updateDoc(refA, {
        state: 'removed', label: '', codeHint: '', studentId: null, bindingRevision: 5, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
    });

    it('平板不能寫入帳號編號，但可重設帶編號的綁定', async () => {
      const db = deviceDb(DEVICE_A);
      const ref = doc(db, `faceBindings/${ENROLLMENT_A}`);
      const pending = makeBindingDoc({ state: 'pending', faceRevision: 1, bindingRevision: 1,
        studentId: null, decisionLeaseEpoch: null, decidedAt: null, requestedAt: serverTimestamp() });
      await assertFails(setDoc(ref, { ...pending, studentCode: '001' }));
      await admin(adminDb => setDoc(doc(adminDb, ref.path), makeBindingDoc({ studentCode: '001' })));
      const reset = { ...pending, faceRevision: 2, bindingRevision: 3 };
      await assertFails(setDoc(ref, { ...reset, studentCode: '001' }));
      await assertSucceeds(setDoc(ref, reset));
    });

    it('櫃台只能寫入現行帳號編號，且可補上舊綁定的快照', async () => {
      const path = `faceBindings/${ENROLLMENT_A}`;
      const sDb = staffDb(STAFF_A);
      const ref = doc(sDb, path);
      await admin(db => setDoc(doc(db, path), makeBindingDoc()));
      await admin(db => updateDoc(doc(db, `students/${STUDENT_A}`), { studentCode: '012' }));
      const decision = {
        state: 'bound', studentId: STUDENT_A, bindingRevision: 3,
        decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      };
      await assertFails(updateDoc(ref, decision));
      for (const studentCode of ['001', '002', '1', '', null, 12, '0001']) {
        await assertFails(updateDoc(ref, { ...decision, studentCode }));
      }
      await assertFails(updateDoc(doc(staffDb(STAFF_B), path), { ...decision, studentCode: '012' }));
      await assertFails(updateDoc(ref, { ...decision, studentCode: '012', decisionLeaseEpoch: EPOCH - 1 }));
      await assertSucceeds(updateDoc(ref, { ...decision, studentCode: '012' }));

      const unbind = {
        state: 'pending', studentId: null, bindingRevision: 4,
        decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      };
      const remove = { ...unbind, state: 'removed', label: '', codeHint: '' };
      await assertFails(updateDoc(ref, unbind));
      await assertFails(updateDoc(ref, remove));
      await assertSucceeds(updateDoc(ref, { ...remove, studentCode: deleteField() }));
    });

    it('P1：不能綁到已刪除的帳號；同編號的新帳號可以綁（唯一差別是帳號狀態）', async () => {
      const STUDENT_C = '44444444-4444-4444-8444-444444444444';
      const sDb = staffDb(STAFF_A);
      const ref = doc(sDb, `faceBindings/${ENROLLMENT_A}`);
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({
          state: 'pending', bindingRevision: 1, studentId: null, decisionLeaseEpoch: null, decidedAt: null,
        }));
        await updateDoc(doc(db, `students/${STUDENT_B}`), { status: 'deleted', currentBalance: 0 });
        const student = (await getDoc(doc(db, `students/${STUDENT_B}`))).data()!;
        await setDoc(doc(db, `students/${STUDENT_C}`), { ...student, studentId: STUDENT_C, status: 'active', displayName: '合成學員丙' });
      });
      const bind = (studentId: string, bindingRevision: number) => updateDoc(ref, {
        state: 'bound', studentId, studentCode: '002', bindingRevision, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      });
      await assertFails(bind(STUDENT_B, 2));
      await assertSucceeds(bind(STUDENT_C, 2));
      // Positive control: the same decision on the old account is accepted once it is not deleted.
      await admin(db => updateDoc(doc(db, `students/${STUDENT_B}`), { status: 'active' }));
      await assertSucceeds(bind(STUDENT_B, 3));
      await admin(db => updateDoc(doc(db, `students/${STUDENT_B}`), { status: 'deleted' }));
      await assertSucceeds(bind(STUDENT_C, 4));
      await assertFails(bind(STUDENT_B, 5));
    });

    it('拒絕舊版本、篡改平板欄位、綁不存在學生、tombstone 復用、舊 epoch 心跳與綁定決策、舊臉版本事件', async () => {
      const sDb = staffDb(STAFF_A);
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({ faceRevision: 2, bindingRevision: 2 }));
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), makeBindingDoc({
          enrollmentId: ENROLLMENT_B, state: 'removed', label: '', codeHint: '', studentId: null, bindingRevision: 3,
        }));
      });

      const refA = doc(sDb, `faceBindings/${ENROLLMENT_A}`);
      // Stale / skipped bindingRevision
      await assertFails(updateDoc(refA, {
        state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 2, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(refA, {
        state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Tamper device fields (label / codeHint / faceRevision / requestedAt)
      await assertFails(updateDoc(refA, {
        label: '櫃台篡改', state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(refA, {
        codeHint: '999', state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(refA, {
        faceRevision: 3, state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(refA, {
        requestedAt: serverTimestamp(), state: 'bound', studentId: STUDENT_B, studentCode: '002', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Non-existent student
      await assertFails(updateDoc(refA, {
        state: 'bound', studentId: MISSING_STUDENT, studentCode: '001', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Contract v2: staff may no longer write `revoked` (even with a null studentId); unbind to `pending` must clear studentId
      await assertFails(updateDoc(refA, {
        state: 'revoked', studentId: null, bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertFails(updateDoc(refA, {
        state: 'pending', studentId: STUDENT_A, bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Unbind must not tamper label (device-owned fields stay unchanged)
      await assertFails(updateDoc(refA, {
        state: 'pending', studentId: null, label: '櫃台篡改', bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Revive removed tombstone
      await assertFails(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_B}`), {
        state: 'bound', studentId: STUDENT_A, studentCode: '001', bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // Physical delete
      await assertFails(deleteDoc(refA));

      // Device event using stale faceRevision (1 vs binding's 2) denied
      await assertFails(setDoc(doc(deviceDb(DEVICE_A), `faceOrderEvents/${EVENT_A}`), makeEventCreatePayload({ faceRevision: 1, bindingRevision: 2 })));

      // Same-UID old epoch denied on heartbeat and binding decision
      await admin(db => updateDoc(doc(db, 'system/accessLease'), { epoch: EPOCH + 1, updatedAt: Timestamp.now() }));
      await assertFails(setDoc(doc(sDb, 'faceStation/current'), {
        schemaVersion: 1, heartbeatAt: serverTimestamp(), leaseEpoch: EPOCH,
      }));
      await assertFails(updateDoc(refA, {
        state: 'pending', studentId: null, bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
    });

    it('契約 v2：舊 revoked 文件仍可由櫃台改綁、取消綁定（→ pending）或移除，且不能自行復活 removed', async () => {
      const sDb = staffDb(STAFF_A);
      const legacy = (enrollmentId: string) => makeBindingDoc({
        enrollmentId, state: 'revoked', studentId: null, bindingRevision: 3, decisionLeaseEpoch: EPOCH, decidedAt: Timestamp.now(),
      });
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), legacy(ENROLLMENT_A));
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), legacy(ENROLLMENT_B));
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_C}`), legacy(ENROLLMENT_C));
      });
      await assertSucceeds(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_A}`), {
        state: 'bound', studentId: STUDENT_A, studentCode: '001', bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertSucceeds(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_B}`), {
        state: 'pending', studentId: null, bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      await assertSucceeds(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_C}`), {
        state: 'removed', label: '', codeHint: '', studentId: null, bindingRevision: 4, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
      // A removed tombstone can never be revived to pending/bound by staff (version ABA guard)
      await assertFails(updateDoc(doc(sDb, `faceBindings/${ENROLLMENT_C}`), {
        state: 'pending', studentId: null, bindingRevision: 5, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
      }));
    });
  });

  describe('8. Claim 與結果狀態機 (faceOrderEvents)', () => {
    const setEventAge = (ms: number) =>
      admin(db => updateDoc(doc(db, `faceOrderEvents/${EVENT_A}`), { createdAt: timeAgo(ms) }));
    const setHeartbeatAge = (ms: number) =>
      admin(db => updateDoc(doc(db, 'faceStation/current'), { heartbeatAt: timeAgo(ms) }));

    beforeEach(async () => {
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc());
        await setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), {
          schemaVersion: 1,
          eventId: EVENT_A,
          deviceUid: DEVICE_A.uid,
          enrollmentId: ENROLLMENT_A,
          faceRevision: 1,
          bindingRevision: 2,
          action: 'order',
          createdAt: Timestamp.now(),
          state: 'pending',
          claim: null,
          result: null,
        });
      });
    });

    it('允許 staff list（含 §3.5 查詢形狀與 limit 檢查）、單次 runTransaction claim、uncertain 轉 accepted（含新 epoch 對帳）', async () => {
      const sDb = staffDb(STAFF_A);
      // Staff list checks
      await assertSucceeds(getDocs(query(collection(sDb, 'faceOrderEvents'), limit(500))));
      await assertSucceeds(getDocs(query(
        collection(sDb, 'faceOrderEvents'),
        where('state', '==', 'pending'),
        orderBy('createdAt', 'asc'),
        limit(20),
      )));
      await assertFails(getDocs(collection(sDb, 'faceOrderEvents')));
      await assertFails(getDocs(query(collection(sDb, 'faceOrderEvents'), limit(501))));

      // Claim via real runTransaction (read event -> update claim only)
      await assertSucceeds(runTransaction(sDb, async tx => {
        const ref = doc(sDb, `faceOrderEvents/${EVENT_A}`);
        const snap = await tx.get(ref);
        expect(snap.exists()).toBe(true);
        expect(snap.data()?.claim).toBeNull();
        tx.update(ref, { claim: makeClaimPayload() });
      }));

      // Second claim attempt denied
      await assertFails(updateDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), {
        claim: makeClaimPayload({ leaseEpoch: EPOCH }),
      }));

      // Cannot write rejected once claimed
      await assertFails(updateDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), {
        state: 'rejected',
        result: { code: 'ALREADY_ORDERED', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // pending (with claim) -> uncertain
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), {
        state: 'uncertain',
        result: { code: 'OUTCOME_UNKNOWN', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // New holder / new epoch takes over and reconciles uncertain -> accepted with matching CreateOrder receipt
      const newEpoch = EPOCH + 1;
      await admin(async db => {
        await setDoc(doc(db, 'system/accessLease'), { holderUid: STAFF_B.uid, epoch: newEpoch, updatedAt: Timestamp.now() });
        await setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt());
      });

      const sDbB = staffDb(STAFF_B);
      await assertSucceeds(updateDoc(doc(sDbB, `faceOrderEvents/${EVENT_A}`), {
        state: 'accepted',
        result: {
          code: 'ORDERED',
          commandId: CMD_A,
          transactionId: TX_A,
          leaseEpoch: newEpoch,
          handledAt: serverTimestamp(),
        },
      }));

      // Terminal accepted cannot be modified or deleted
      await assertFails(updateDoc(doc(sDbB, `faceOrderEvents/${EVENT_A}`), {
        state: 'uncertain',
        result: { code: 'OUTCOME_UNKNOWN', commandId: null, transactionId: null, leaseEpoch: newEpoch, handledAt: serverTimestamp() },
      }));
      await assertFails(deleteDoc(doc(sDbB, `faceOrderEvents/${EVENT_A}`)));
    });

    it('claim 的事件時限兩側：超過 TTL 拒絕，時限內接受', async () => {
      const eventRef = doc(staffDb(STAFF_A), `faceOrderEvents/${EVENT_A}`);
      await setEventAge(EVENT_TTL_MS + OVERSHOOT_MS);
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await setEventAge(EVENT_TTL_MS - INSIDE_MARGIN_MS);
      await assertSucceeds(updateDoc(eventRef, { claim: makeClaimPayload() }));
    });

    it('claim 的櫃台心跳時限兩側：超過新鮮窗拒絕，窗內接受', async () => {
      const eventRef = doc(staffDb(STAFF_A), `faceOrderEvents/${EVENT_A}`);
      await setHeartbeatAge(STATION_FRESH_MS + OVERSHOOT_MS);
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await setHeartbeatAge(STATION_FRESH_MS - INSIDE_MARGIN_MS);
      await assertSucceeds(updateDoc(eventRef, { claim: makeClaimPayload() }));
    });

    it('EXPIRED 結果時限兩側：時限內不可寫，超過 TTL 可寫', async () => {
      const eventRef = doc(staffDb(STAFF_A), `faceOrderEvents/${EVENT_A}`);
      const expire = () => updateDoc(eventRef, {
        state: 'rejected',
        result: { code: 'EXPIRED', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      });
      await setEventAge(EVENT_TTL_MS - INSIDE_MARGIN_MS);
      await assertFails(expire());
      await setEventAge(EVENT_TTL_MS + OVERSHOOT_MS);
      await assertSucceeds(expire());
    });

    it('允許未 claim 寫 rejected，拒絕終態再改', async () => {
      const sDb = staffDb(STAFF_A);
      // Non-EXPIRED rejection on unclaimed pending allowed
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), {
        state: 'rejected',
        result: { code: 'ALREADY_ORDERED', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Terminal rejected cannot be updated
      await assertFails(updateDoc(doc(sDb, `faceOrderEvents/${EVENT_A}`), {
        state: 'rejected',
        result: { code: 'DAY_CLOSED', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));
    });

    it('拒絕停用裝置／不符綁定／錯 epoch 心跳／錯 dataset／維護模式下的 claim', async () => {
      const sDb = staffDb(STAFF_A);
      const eventRef = doc(sDb, `faceOrderEvents/${EVENT_A}`);

      // Inactive device
      await admin(db => updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: false }));
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await admin(db => updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: true }));

      // Revoked binding / bumped faceRevision
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'revoked', studentId: null }));
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({ faceRevision: 2 })));
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc()));

      // Wrong station epoch
      await admin(db => updateDoc(doc(db, 'faceStation/current'), { heartbeatAt: Timestamp.now(), leaseEpoch: EPOCH + 1 }));
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await admin(db => updateDoc(doc(db, 'faceStation/current'), { heartbeatAt: Timestamp.now(), leaseEpoch: EPOCH }));

      // Wrong datasetId or maintenance=true
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload({ datasetId: 'other-dataset' }) }));
      await admin(db => updateDoc(doc(db, 'system/dataHead'), { maintenance: true }));
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload() }));
      await admin(db => updateDoc(doc(db, 'system/dataHead'), { maintenance: false }));

      // Claim + result in single write denied
      await assertFails(updateDoc(eventRef, {
        claim: makeClaimPayload(),
        state: 'uncertain',
        result: { code: 'OUTCOME_UNKNOWN', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Same-UID old epoch claim denied
      await admin(async db => {
        await updateDoc(doc(db, 'system/accessLease'), { epoch: EPOCH + 1, updatedAt: Timestamp.now() });
        await updateDoc(doc(db, 'faceStation/current'), { leaseEpoch: EPOCH + 1, heartbeatAt: Timestamp.now() });
      });
      await assertFails(updateDoc(eventRef, { claim: makeClaimPayload({ leaseEpoch: EPOCH }) }));
    });

    it('拒絕無 receipt、非 CreateOrder、不同交易、跨資料集、無 claim、改請求／改 claim、同 UID 舊 epoch 結果', async () => {
      const sDb = staffDb(STAFF_A);
      const eventRef = doc(sDb, `faceOrderEvents/${EVENT_A}`);

      // Without claim: accepted and uncertain both denied
      await admin(db => setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt()));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));
      await assertFails(updateDoc(eventRef, {
        state: 'uncertain',
        result: { code: 'OUTCOME_UNKNOWN', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Now claim the event
      await assertSucceeds(updateDoc(eventRef, { claim: makeClaimPayload() }));

      // Missing receipt -> accepted denied
      await admin(db => deleteDoc(doc(db, `commands/${CMD_A}`)));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Non-CreateOrder receipt -> denied
      await admin(db => setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt({ kind: 'CreatePayment' })));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Valid CreateOrder but different transactionId -> denied
      await admin(db => setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt({
        targets: { studentId: STUDENT_A, dayId: '2026-12-03', transactionId: TX_OTHER },
      })));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Cross-dataset receipt -> denied
      const otherHead = {
        schemaVersion: 1, datasetId: 'other-dataset', seq: 1, lastCommandId: null,
        maintenance: false, goLiveDate: '2026-10-01', updatedAt: Timestamp.now(),
      };
      await admin(db => setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt({
        before: { head: otherHead },
        after: { head: { ...otherHead, seq: 2, lastCommandId: CMD_A } },
      })));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Restore valid matching receipt
      await admin(db => setDoc(doc(db, `commands/${CMD_A}`), makeCommandReceipt()));

      // Mutate request field or claim alongside result -> denied
      await assertFails(updateDoc(eventRef, {
        enrollmentId: ENROLLMENT_B,
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));
      await assertFails(updateDoc(eventRef, {
        claim: makeClaimPayload({ transactionId: TX_OTHER }),
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Same-UID old epoch result write -> denied
      await admin(db => updateDoc(doc(db, 'system/accessLease'), { epoch: EPOCH + 1, updatedAt: Timestamp.now() }));
      await assertFails(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
      }));

      // Positive control: current epoch accepted succeeds
      await assertSucceeds(updateDoc(eventRef, {
        state: 'accepted',
        result: { code: 'ORDERED', commandId: CMD_A, transactionId: TX_A, leaseEpoch: EPOCH + 1, handledAt: serverTimestamp() },
      }));
    });
  });

  describe('9. 非持有人操作員、過期租約與未核准 Google 帳號全拒', () => {
    it('對四個橋接集合的寫入（與讀取）一律拒絕', async () => {
      await admin(async db => {
        await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc({
          state: 'pending', bindingRevision: 1, studentId: null, decisionLeaseEpoch: null, decidedAt: null,
        }));
        await setDoc(doc(db, `faceOrderEvents/${EVENT_A}`), {
          schemaVersion: 1, eventId: EVENT_A, deviceUid: DEVICE_A.uid, enrollmentId: ENROLLMENT_A,
          faceRevision: 1, bindingRevision: 2, action: 'order', createdAt: Timestamp.now(), state: 'pending', claim: null, result: null,
        });
      });

      const attemptAll = async (db: Firestore) => {
        await assertFails(getDoc(doc(db, `faceDevices/${DEVICE_A.uid}`)));
        await assertFails(updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: false }));
        await assertFails(getDoc(doc(db, 'faceStation/current')));
        await assertFails(setDoc(doc(db, 'faceStation/current'), {
          schemaVersion: 1, heartbeatAt: serverTimestamp(), leaseEpoch: EPOCH,
        }));
        await assertFails(getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`)));
        await assertFails(updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
          state: 'bound', studentId: STUDENT_A, studentCode: '001', bindingRevision: 2, decisionLeaseEpoch: EPOCH, decidedAt: serverTimestamp(),
        }));
        await assertFails(getDoc(doc(db, `faceOrderEvents/${EVENT_A}`)));
        await assertFails(updateDoc(doc(db, `faceOrderEvents/${EVENT_A}`), {
          state: 'rejected',
          result: { code: 'DAY_CLOSED', commandId: null, transactionId: null, leaseEpoch: EPOCH, handledAt: serverTimestamp() },
        }));
      };

      // Approved non-holder
      await attemptAll(staffDb(STAFF_B));
      // Inactive operator
      await attemptAll(staffDb(STAFF_INACTIVE));
      // Unapproved Google user
      await attemptAll(staffDb(STRANGER_GOOGLE));
      // Expired lease holder (>5 minutes old)
      await admin(db => updateDoc(doc(db, 'system/accessLease'), { updatedAt: Timestamp.fromMillis(Date.now() - 6 * 60_000) }));
      await attemptAll(staffDb(STAFF_A));
    });
  });

  describe('10. 契約 fixture (contract-v3.json) 驗證與四種樣本接受', () => {
    it('契約常數、UUIDv5 測試向量、指紋與結果碼表與 spec 一致', () => {
      expect(fixture.contractVersion).toBe(3);
      expect(fixture.projectId).toBe('demo-easyorder');
      expect(uuidV5Node(fixture.namespaces.NS_FACE_COMMAND, fixture.uuidV5TestVector.eventId))
        .toBe(fixture.uuidV5TestVector.commandId);
      expect(uuidV5Node(fixture.namespaces.NS_FACE_TRANSACTION, fixture.uuidV5TestVector.eventId))
        .toBe(fixture.uuidV5TestVector.transactionId);
      const expectedFingerprint = createHash('sha256')
        .update(`${fixture.uuidV5TestVector.eventId}:${fixture.uuidV5TestVector.studentId}`, 'utf8')
        .digest('hex') as string;
      expect(fixture.uuidV5TestVector.studentFingerprint).toBe(expectedFingerprint);
      expect(fixture.constants.FACE_EVENT_TTL_MS).toBe(10_000);
      expect(fixture.constants.FACE_EVENT_SETTLE_MS).toBe(25_000);
      expect(fixture.constants.FACE_HEARTBEAT_INTERVAL_MS).toBe(20_000);
      expect(fixture.constants.FACE_STATION_FRESH_MS).toBe(45_000);
      expect(fixture.constants.FACE_RESULT_WAIT_MS).toBe(10_000);
      expect(Object.keys(fixture.resultCodes.statesByCode).sort()).toEqual([
        ...fixture.resultCodes.accepted,
        ...fixture.resultCodes.uncertain,
        ...fixture.resultCodes.rejected,
      ].sort());
    });

    it('舊 fixture 綁定可建立事件與 claim，但櫃台不能新寫缺少快照的綁定', async () => {
      const sample = fixture.samples.faceBinding.boundWithoutStudentCode!;
      const refPath = `faceBindings/${sample.enrollmentId as string}`;
      const devSample = fixture.samples.faceDevice as { uid: string; email: string; active: boolean; label: string };
      const sDb = staffDb(STAFF_A);
      const dDb = deviceDb(devSample);
      await admin(db => setDoc(doc(db, `faceDevices/${devSample.uid}`), devSample));
      await assertSucceeds(setDoc(doc(sDb, 'faceStation/current'), hydrateFixture(fixture.samples.faceStation)));
      const ref = doc(dDb, refPath);
      await assertSucceeds(setDoc(ref, hydrateFixture({ ...fixture.samples.faceBinding.pending!, codeHint: sample.codeHint })));
      const requestedAt = (await getDoc(ref)).data()!.requestedAt as Timestamp;
      await assertFails(setDoc(doc(sDb, refPath), hydrateFixture(sample, requestedAt)));
      await admin(db => setDoc(doc(db, refPath), hydrateFixture(sample, requestedAt)));
      const event = fixture.samples.faceOrderEvent.pending!;
      const eventPath = `faceOrderEvents/${event.eventId as string}`;
      await assertSucceeds(setDoc(doc(dDb, eventPath), hydrateFixture(event)));
      await assertSucceeds(updateDoc(doc(sDb, eventPath), { claim: hydrateFixture(fixture.samples.faceOrderEvent.claim!) }));
    });

    it('fixture 的四種合法樣本（faceDevice、faceStation、faceBinding、faceOrderEvent）皆被真 Rules 接受', async () => {
      await admin(db => updateDoc(doc(db, `students/${STUDENT_A}`), { studentCode: '012' }));
      // Seed faceDevice sample
      const devSample = fixture.samples.faceDevice as { uid: string; email: string; active: boolean; label: string };
      await admin(db => setDoc(doc(db, `faceDevices/${devSample.uid}`), devSample));

      const sDb = staffDb(STAFF_A);
      const dDb = deviceDb(devSample);

      // 1. faceDevice read by device and staff
      await assertSucceeds(getDoc(doc(dDb, `faceDevices/${devSample.uid}`)));
      await assertSucceeds(getDoc(doc(sDb, `faceDevices/${devSample.uid}`)));

      // 2. faceStation write by staff & read by device
      await assertSucceeds(setDoc(doc(sDb, 'faceStation/current'), hydrateFixture(fixture.samples.faceStation)));
      await assertSucceeds(getDoc(doc(dDb, 'faceStation/current')));

      // 3. faceBinding lifecycle: device pending -> staff bound -> device creates event -> staff claim -> uncertain -> accepted
      const pendingBinding = fixture.samples.faceBinding.pending!;
      const enrollmentId = pendingBinding.enrollmentId as string;
      await assertSucceeds(setDoc(doc(dDb, `faceBindings/${enrollmentId}`), hydrateFixture(pendingBinding)));
      const storedBinding = await assertSucceeds(getDoc(doc(sDb, `faceBindings/${enrollmentId}`)));
      const requestedAt = storedBinding.data()!.requestedAt as Timestamp;

      await assertSucceeds(setDoc(doc(sDb, `faceBindings/${enrollmentId}`), hydrateFixture(fixture.samples.faceBinding.bound!, requestedAt)));

      // 4. faceOrderEvent lifecycle using exact fixture samples
      const pendingEvent = fixture.samples.faceOrderEvent.pending!;
      const eventId = pendingEvent.eventId as string;
      await assertSucceeds(setDoc(doc(dDb, `faceOrderEvents/${eventId}`), hydrateFixture(pendingEvent)));
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${eventId}`), {
        claim: hydrateFixture(fixture.samples.faceOrderEvent.claim!),
      }));
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${eventId}`), {
        state: 'uncertain',
        result: hydrateFixture(fixture.samples.faceOrderEvent.resultUncertain!),
      }));
      await admin(db => setDoc(doc(db, `commands/${fixture.uuidV5TestVector.commandId}`), makeCommandReceipt()));
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${eventId}`), {
        state: 'accepted',
        result: hydrateFixture(fixture.samples.faceOrderEvent.resultAccepted!),
      }));

      // Also verify rejected result sample on a second fresh event, plus unboundByStaff & removedByStaff binding samples
      const rejectEventId = '6b5c4d3e-2f1a-4b0c-8d9e-7f6a5b4c3d2e';
      await assertSucceeds(setDoc(doc(dDb, `faceOrderEvents/${rejectEventId}`), hydrateFixture({
        ...pendingEvent,
        eventId: rejectEventId,
      })));
      await assertSucceeds(updateDoc(doc(sDb, `faceOrderEvents/${rejectEventId}`), {
        state: 'rejected',
        result: hydrateFixture(fixture.samples.faceOrderEvent.resultRejected!),
      }));

      await assertSucceeds(setDoc(doc(sDb, `faceBindings/${enrollmentId}`), hydrateFixture(fixture.samples.faceBinding.unboundByStaff!, requestedAt)));
      await assertSucceeds(setDoc(doc(sDb, `faceBindings/${enrollmentId}`), hydrateFixture(fixture.samples.faceBinding.removedByStaff!, requestedAt)));

      // Verify removedByDevice sample on a fresh enrollment
      const devRemoveId = '7c6d5e4f-3a2b-4c1d-9e0f-8a7b6c5d4e3f';
      await assertSucceeds(setDoc(doc(dDb, `faceBindings/${devRemoveId}`), hydrateFixture({
        ...pendingBinding,
        enrollmentId: devRemoveId,
      })));
      const storedDevRemove = await assertSucceeds(getDoc(doc(dDb, `faceBindings/${devRemoveId}`)));
      const devReqAt = storedDevRemove.data()!.requestedAt as Timestamp;
      await assertSucceeds(setDoc(doc(dDb, `faceBindings/${devRemoveId}`), hydrateFixture({
        ...fixture.samples.faceBinding.removedByDevice!,
        enrollmentId: devRemoveId,
      }, devReqAt)));
    });
  });
});
