// @ts-expect-error Node-only file access reads firestore.rules and the contract fixture in Emulator tests.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path access locates firestore.rules and the contract fixture.
import path from 'node:path';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  Timestamp,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  FACE_STAFF_BINDING_BUSINESS_LIMIT,
  FaceBridgeDecodeError,
  decodeFaceBinding,
  decodeFaceDevice,
  decodeFaceOrderEvent,
  decodeFaceStation,
} from '../../domain/faceBridge';
import {
  FaceBridgeRepositoryError,
  bindEnrollment,
  createFaceBridgeRepository,
  listBindings,
  listTodayRecentEvents,
  readBinding,
  readStudentBindings,
  removeBinding,
  unbindBinding,
  type FaceBridgeCurrentUser,
} from '../faceBridgeRepository';

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_FACE_BRIDGE === 'true';
if (required && !emulatorHost) {
  throw new Error('FaceOrder bridge repository suite requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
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
  samples: {
    faceDevice: Record<string, unknown>;
    faceStation: Record<string, unknown>;
    faceBinding: Record<string, Record<string, unknown>>;
    faceOrderEvent: Record<string, Record<string, unknown>>;
  };
}

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8') as string) as ContractFixture;

const STAFF_A = { uid: 'face-repo-staff-a', email: 'face-repo-staff-a@example.test', displayName: '合成操作員甲', active: true };
const STAFF_B = { uid: 'face-repo-staff-b', email: 'face-repo-staff-b@example.test', displayName: '合成操作員乙', active: true };
const DEVICE_A = { uid: 'demo-face-device-01', email: 'face-device-01@example.test', active: true, label: 'faceorder-01' };

const EPOCH = 1;
const DATASET_ID = 'demo-face-repo-dataset-v1';
const STUDENT_ACTIVE_1 = '11111111-1111-4111-8111-111111111111';
const STUDENT_ACTIVE_2 = '22222222-2222-4222-8222-222222222222';
const STUDENT_INACTIVE = '44444444-4444-4444-8444-444444444444';
const STUDENT_MISSING = '33333333-3333-4333-8333-333333333333';
const ENROLLMENT_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ENROLLMENT_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const SYNTHETIC_TS = Timestamp.fromDate(new Date('2026-12-03T01:00:00.000Z'));

function makeEnrollmentUuid(index: number): string {
  return `a0000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function fakeGoogleUser(staff: typeof STAFF_A, overrides: Partial<FaceBridgeCurrentUser> = {}): FaceBridgeCurrentUser {
  return {
    uid: staff.uid,
    email: staff.email,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }] as FaceBridgeCurrentUser['providerData'],
    ...overrides,
  };
}

function materializeSample(sample: Record<string, unknown>, ts: Timestamp): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sample)) {
    if (value === '__SERVER_TIMESTAMP__' || value === '__PRESERVED_TIMESTAMP__') {
      out[key] = ts;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = materializeSample(value as Record<string, unknown>, ts);
    } else {
      out[key] = value;
    }
  }
  return out;
}

describe('FaceOrder bridge domain strict decoders (contract-v3 fixture)', () => {
  it('accepts every valid sample in contract-v3.json and rejects unknown fields or invalid values', () => {
    const device = decodeFaceDevice(DEVICE_A.uid, fixture.samples.faceDevice);
    expect(device).toEqual({
      uid: DEVICE_A.uid,
      email: DEVICE_A.email,
      active: true,
      label: 'faceorder-01',
    });
    expect(() => decodeFaceDevice(DEVICE_A.uid, { ...fixture.samples.faceDevice, extra: true })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceDevice('other-uid', fixture.samples.faceDevice)).toThrow(FaceBridgeDecodeError);

    const station = decodeFaceStation(materializeSample(fixture.samples.faceStation, SYNTHETIC_TS));
    expect(station).toEqual({
      schemaVersion: 1,
      heartbeatAtIso: SYNTHETIC_TS.toDate().toISOString(),
      heartbeatAtMs: SYNTHETIC_TS.toMillis(),
      leaseEpoch: 1,
    });
    expect(() => decodeFaceStation({ ...materializeSample(fixture.samples.faceStation, SYNTHETIC_TS), extra: 1 })).toThrow(FaceBridgeDecodeError);

    for (const key of ['pending', 'bound', 'boundWithoutStudentCode', 'unboundByStaff', 'removedByStaff', 'removedByDevice'] as const) {
      const sample = materializeSample(fixture.samples.faceBinding[key]!, SYNTHETIC_TS);
      const decoded = decodeFaceBinding(ENROLLMENT_A, sample);
      expect(decoded.enrollmentId).toBe(ENROLLMENT_A);
      expect(() => decodeFaceBinding(ENROLLMENT_A, { ...sample, extraField: 'nope' })).toThrow(FaceBridgeDecodeError);
    }
    // v1 legacy `revoked` rows stay decodable (read-only); a half-decided pending row (epoch without decidedAt) does not
    const unbound = materializeSample(fixture.samples.faceBinding.unboundByStaff!, SYNTHETIC_TS);
    expect(decodeFaceBinding(ENROLLMENT_A, unbound)).toMatchObject({ state: 'pending', studentId: null, decisionLeaseEpoch: 1 });
    expect(decodeFaceBinding(ENROLLMENT_A, { ...unbound, state: 'revoked' })).toMatchObject({ state: 'revoked', studentId: null });
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...unbound, decidedAt: null })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...unbound, studentId: STUDENT_ACTIVE_1 })).toThrow(FaceBridgeDecodeError);
    // Invalid binding invariants fail closed
    const v3 = materializeSample(fixture.samples.faceBinding.bound!, SYNTHETIC_TS);
    const legacy = materializeSample(fixture.samples.faceBinding.boundWithoutStudentCode!, SYNTHETIC_TS);
    expect(decodeFaceBinding(ENROLLMENT_A, v3)).toMatchObject({ studentCode: '012' });
    expect(decodeFaceBinding(ENROLLMENT_A, legacy)).toMatchObject({ studentCode: null });
    for (const studentCode of ['1', '', null, 12, '0001']) {
      expect(() => decodeFaceBinding(ENROLLMENT_A, { ...v3, studentCode })).toThrow(FaceBridgeDecodeError);
    }
    for (const key of ['pending', 'unboundByStaff', 'removedByStaff', 'removedByDevice'] as const) {
      const sample = materializeSample(fixture.samples.faceBinding[key]!, SYNTHETIC_TS);
      expect(() => decodeFaceBinding(ENROLLMENT_A, { ...sample, studentCode: '012' })).toThrow(FaceBridgeDecodeError);
    }
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...unbound, state: 'revoked', studentCode: '012' })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...v3, unexpected: true })).toThrow(FaceBridgeDecodeError);

    const badBound = materializeSample(fixture.samples.faceBinding.bound!, SYNTHETIC_TS);
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...badBound, studentId: null })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceBinding(ENROLLMENT_A, { ...badBound, state: 'unknown' })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceBinding(ENROLLMENT_A.toUpperCase(), badBound)).toThrow(FaceBridgeDecodeError);

    const pendingEvent = materializeSample(fixture.samples.faceOrderEvent.pending!, SYNTHETIC_TS);
    const claim = materializeSample(fixture.samples.faceOrderEvent.claim!, SYNTHETIC_TS);
    const resultAccepted = materializeSample(fixture.samples.faceOrderEvent.resultAccepted!, SYNTHETIC_TS);
    const resultUncertain = materializeSample(fixture.samples.faceOrderEvent.resultUncertain!, SYNTHETIC_TS);
    const resultRejected = materializeSample(fixture.samples.faceOrderEvent.resultRejected!, SYNTHETIC_TS);
    const eventId = String(pendingEvent.eventId);

    expect(decodeFaceOrderEvent(eventId, pendingEvent).state).toBe('pending');
    expect(decodeFaceOrderEvent(eventId, { ...pendingEvent, state: 'accepted', claim, result: resultAccepted }).state).toBe('accepted');
    expect(decodeFaceOrderEvent(eventId, { ...pendingEvent, state: 'uncertain', claim, result: resultUncertain }).state).toBe('uncertain');
    expect(decodeFaceOrderEvent(eventId, { ...pendingEvent, state: 'rejected', claim: null, result: resultRejected }).state).toBe('rejected');

    // Mismatched state/result or unknown fields fail closed
    expect(() => decodeFaceOrderEvent(eventId, { ...pendingEvent, state: 'accepted', claim: null, result: resultAccepted })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceOrderEvent(eventId, { ...pendingEvent, state: 'rejected', claim, result: resultRejected })).toThrow(FaceBridgeDecodeError);
    expect(() => decodeFaceOrderEvent(eventId, { ...pendingEvent, extra: 1 })).toThrow(FaceBridgeDecodeError);
  });
});

let env: RulesTestEnvironment;

function staffDb(staff: typeof STAFF_A): Firestore {
  return env.authenticatedContext(staff.uid, {
    email: staff.email,
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore() as unknown as Firestore;
}

function deviceDb(device: typeof DEVICE_A): Firestore {
  return env.authenticatedContext(device.uid, {
    email: device.email,
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  }).firestore() as unknown as Firestore;
}

async function admin<T>(run: (db: Firestore) => Promise<T>): Promise<T> {
  let result!: T;
  await env.withSecurityRulesDisabled(async context => {
    result = await run(context.firestore() as unknown as Firestore);
  });
  return result;
}

function makeStudentDoc(studentId: string, studentCode: string, displayName: string, status: 'active' | 'inactive' = 'active') {
  return {
    studentId,
    studentCode,
    displayName,
    aliases: [],
    status,
    openingBalance: { amount: 0, asOfDate: '2026-12-01', note: '', createdAt: SYNTHETIC_TS },
    currentBalance: 0,
    createdAt: SYNTHETIC_TS,
    revision: 1,
    lastCommandId: '00000000-0000-4000-8000-000000000001',
    updatedAt: SYNTHETIC_TS,
  };
}

function makeBindingDoc(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    enrollmentId: ENROLLMENT_A,
    deviceUid: DEVICE_A.uid,
    label: '合成學員甲',
    codeHint: '001',
    requestedAt: SYNTHETIC_TS,
    faceRevision: 1,
    bindingRevision: 1,
    state: 'pending',
    decisionLeaseEpoch: null,
    studentId: null,
    decidedAt: null,
    ...overrides,
  };
}

async function expectRepoError(promise: Promise<unknown>, code: FaceBridgeRepositoryError['code']): Promise<FaceBridgeRepositoryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FaceBridgeRepositoryError);
    expect((error as FaceBridgeRepositoryError).code).toBe(code);
    return error as FaceBridgeRepositoryError;
  }
  throw new Error(`Expected FaceBridgeRepositoryError(${code}) but promise resolved`);
}

describeWithEmulator('P2 faceBridgeRepository (demo-easyorder Firestore Emulator + real Rules)', () => {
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
    await env?.cleanup();
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await admin(async db => {
      await setDoc(doc(db, `operators/${STAFF_A.uid}`), STAFF_A);
      await setDoc(doc(db, `operators/${STAFF_B.uid}`), STAFF_B);
      await setDoc(doc(db, 'system/accessLease'), {
        holderUid: STAFF_A.uid,
        epoch: EPOCH,
        updatedAt: Timestamp.now(),
      });
      await setDoc(doc(db, 'system/dataHead'), {
        schemaVersion: 1,
        datasetId: DATASET_ID,
        seq: 1,
        lastCommandId: '00000000-0000-4000-8000-000000000001',
        maintenance: false,
        goLiveDate: '2026-12-01',
        updatedAt: Timestamp.now(),
      });
      await setDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), DEVICE_A);
      await setDoc(doc(db, `students/${STUDENT_ACTIVE_1}`), makeStudentDoc(STUDENT_ACTIVE_1, '001', '合成學生甲', 'active'));
      await setDoc(doc(db, `students/${STUDENT_ACTIVE_2}`), makeStudentDoc(STUDENT_ACTIVE_2, '002', '合成學生乙', 'active'));
      await setDoc(doc(db, `students/${STUDENT_INACTIVE}`), makeStudentDoc(STUDENT_INACTIVE, '003', '合成停用學生', 'inactive'));
    });
  });

  it('reads mixed bindings, refreshes a stale snapshot and clears it on remove', async () => {
    const first = `faceBindings/${ENROLLMENT_A}`;
    const second = `faceBindings/${ENROLLMENT_B}`;
    const bound = { state: 'bound', studentId: STUDENT_ACTIVE_1, bindingRevision: 2,
      decisionLeaseEpoch: EPOCH, decidedAt: SYNTHETIC_TS };
    await admin(async db => {
      await setDoc(doc(db, first), makeBindingDoc(bound));
      await setDoc(doc(db, second), makeBindingDoc({ ...bound, enrollmentId: ENROLLMENT_B, studentCode: '001' }));
      await updateDoc(doc(db, `students/${STUDENT_ACTIVE_1}`), { studentCode: '012' });
    });
    const db = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A) };
    const repo = createFaceBridgeRepository(db, opts);
    expect(await repo.listBindings()).toHaveLength(2);
    expect(await repo.readBinding(ENROLLMENT_A)).toMatchObject({ studentCode: null });
    expect(await repo.readBinding(ENROLLMENT_B)).toMatchObject({ studentCode: '001' });
    const siblings = await readStudentBindings(db, STUDENT_ACTIVE_1, opts);
    expect(siblings.overflow).toBe(false);
    expect(siblings.bindings).toHaveLength(2);
    expect(siblings.bindings.map(binding => binding.studentCode)).toEqual(expect.arrayContaining([null, '001']));
    await repo.bindEnrollment({ enrollmentId: ENROLLMENT_B, studentId: STUDENT_ACTIVE_1,
      expectedBindingRevision: 2, leaseEpoch: EPOCH });
    expect(await repo.readBinding(ENROLLMENT_B)).toMatchObject({ studentCode: '012' });
    await repo.removeBinding({ enrollmentId: ENROLLMENT_B, expectedBindingRevision: 3, leaseEpoch: EPOCH });
    expect(await admin(async db => (await getDoc(doc(db, second))).data())).not.toHaveProperty('studentCode');
  });

  it('lists device-created pending bindings and completes bind, rebind, unbind, and remove lifecycle under real Rules', async () => {
    // Device creates a pending binding under real Rules
    const dDb = deviceDb(DEVICE_A);
    await setDoc(doc(dDb, `faceBindings/${ENROLLMENT_A}`), {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_A,
      deviceUid: DEVICE_A.uid,
      label: '平板甲',
      codeHint: '001',
      requestedAt: serverTimestamp(),
      faceRevision: 1,
      bindingRevision: 1,
      state: 'pending',
      decisionLeaseEpoch: null,
      studentId: null,
      decidedAt: null,
    });

    const repo = createFaceBridgeRepository(staffDb(STAFF_A), { currentUser: () => fakeGoogleUser(STAFF_A) });
    const initial = await repo.listBindings();
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({
      enrollmentId: ENROLLMENT_A,
      deviceUid: DEVICE_A.uid,
      label: '平板甲',
      codeHint: '001',
      faceRevision: 1,
      bindingRevision: 1,
      state: 'pending',
      studentId: null,
      decisionLeaseEpoch: null,
      decidedAtIso: null,
    });

    // Confirm binding (rev 1 -> 2)
    const bound = await repo.bindEnrollment({
      enrollmentId: ENROLLMENT_A,
      studentId: STUDENT_ACTIVE_1,
      expectedBindingRevision: 1,
      leaseEpoch: EPOCH,
    });
    expect(bound).toEqual({
      enrollmentId: ENROLLMENT_A,
      state: 'bound',
      studentId: STUDENT_ACTIVE_1,
      bindingRevision: 2,
    });
    const afterBind = await repo.readBinding(ENROLLMENT_A);
    expect(afterBind).toMatchObject({
      state: 'bound',
      studentId: STUDENT_ACTIVE_1,
      bindingRevision: 2,
      decisionLeaseEpoch: EPOCH,
      label: '平板甲',
      codeHint: '001',
    });
    expect(await admin(async db => (await getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`))).data()?.studentCode)).toBe('001');
    expect(afterBind?.decidedAtIso).not.toBeNull();

    // Rebind to another active student (rev 2 -> 3)
    await repo.bindEnrollment({
      enrollmentId: ENROLLMENT_A,
      studentId: STUDENT_ACTIVE_2,
      expectedBindingRevision: 2,
      leaseEpoch: EPOCH,
    });
    expect(await repo.readBinding(ENROLLMENT_A)).toMatchObject({ studentId: STUDENT_ACTIVE_2, studentCode: '002' });

    // Unbind (rev 3 -> 4): back to pending, studentId cleared, staff decision recorded
    const unbound = await repo.unbindBinding({
      enrollmentId: ENROLLMENT_A,
      expectedBindingRevision: 3,
      leaseEpoch: EPOCH,
    });
    expect(unbound).toEqual({
      enrollmentId: ENROLLMENT_A,
      state: 'pending',
      studentId: null,
      bindingRevision: 4,
    });
    expect(await repo.listBindings()).toEqual([
      expect.objectContaining({
        enrollmentId: ENROLLMENT_A, state: 'pending', bindingRevision: 4, studentId: null,
        label: '平板甲', codeHint: '001', decisionLeaseEpoch: EPOCH,
      }),
    ]);

    expect(await admin(async db => (await getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`))).data())).not.toHaveProperty('studentCode');

    // Remove writes tombstone (rev 4 -> 5) and disappears from listBindings
    const removed = await repo.removeBinding({
      enrollmentId: ENROLLMENT_A,
      expectedBindingRevision: 4,
      leaseEpoch: EPOCH,
    });
    expect(removed).toEqual({
      enrollmentId: ENROLLMENT_A,
      state: 'removed',
      studentId: null,
      bindingRevision: 5,
    });
    expect(await repo.listBindings()).toEqual([]);

    const tombstone = await repo.readBinding(ENROLLMENT_A);
    expect(tombstone).toMatchObject({
      state: 'removed',
      label: '',
      codeHint: '',
      studentId: null,
      bindingRevision: 5,
      decisionLeaseEpoch: EPOCH,
    });
  });

  it('allows binding to an inactive student account and rejects binding to a missing student without partial state', async () => {
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc()));
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A) };

    // Missing student rejected
    await expectRepoError(
      bindEnrollment(sDb, {
        enrollmentId: ENROLLMENT_A,
        studentId: STUDENT_MISSING,
        expectedBindingRevision: 1,
        leaseEpoch: EPOCH,
      }, opts),
      'STUDENT_NOT_FOUND',
    );
    expect((await readBinding(sDb, ENROLLMENT_A, opts))?.state).toBe('pending');
    expect((await readBinding(sDb, ENROLLMENT_A, opts))?.bindingRevision).toBe(1);

    // Inactive student allowed
    await bindEnrollment(sDb, {
      enrollmentId: ENROLLMENT_A,
      studentId: STUDENT_INACTIVE,
      expectedBindingRevision: 1,
      leaseEpoch: EPOCH,
    }, opts);
    expect(await readBinding(sDb, ENROLLMENT_A, opts)).toMatchObject({
      state: 'bound',
      studentId: STUDENT_INACTIVE,
      bindingRevision: 2,
    });
  });

  it('Spec §3.7: excludes removed tombstones from the 100-item business limit and fails closed at 101 non-removed bindings', async () => {
    // Seed 100 non-removed bindings + 15 removed tombstones -> must succeed with 100 items and 0 tombstones
    await admin(async db => {
      for (let i = 1; i <= FACE_STAFF_BINDING_BUSINESS_LIMIT; i += 1) {
        const id = makeEnrollmentUuid(i);
        const state = i % 3 === 0 ? 'revoked' : i % 2 === 0 ? 'bound' : 'pending';
        await setDoc(doc(db, `faceBindings/${id}`), makeBindingDoc({
          enrollmentId: id,
          label: `合成人員${i}`,
          codeHint: String(i).padStart(3, '0'),
          state,
          studentId: state === 'bound' ? STUDENT_ACTIVE_1 : null,
          decisionLeaseEpoch: state === 'pending' ? null : EPOCH,
          decidedAt: state === 'pending' ? null : SYNTHETIC_TS,
        }));
      }
      for (let j = 1001; j <= 1015; j += 1) {
        const id = makeEnrollmentUuid(j);
        await setDoc(doc(db, `faceBindings/${id}`), makeBindingDoc({
          enrollmentId: id,
          label: '',
          codeHint: '',
          state: 'removed',
          bindingRevision: 2,
          decisionLeaseEpoch: EPOCH,
          decidedAt: SYNTHETIC_TS,
        }));
      }
    });

    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A) };
    const listed = await listBindings(sDb, opts);
    expect(listed).toHaveLength(FACE_STAFF_BINDING_BUSINESS_LIMIT);
    expect(listed.some(item => item.state === 'removed')).toBe(false);

    // Add 101st non-removed binding -> must fail closed with LIMIT_EXCEEDED
    const extraId = makeEnrollmentUuid(FACE_STAFF_BINDING_BUSINESS_LIMIT + 1);
    await admin(db => setDoc(doc(db, `faceBindings/${extraId}`), makeBindingDoc({
      enrollmentId: extraId,
      label: '超限人員',
      codeHint: '101',
    })));
    await expectRepoError(listBindings(sDb, opts), 'LIMIT_EXCEEDED');
  }, 30_000);

  it('rejects stale bindingRevision after device updates label/faceRevision or another staff modifies/removes the binding (never auto-retries)', async () => {
    const dDb = deviceDb(DEVICE_A);
    await setDoc(doc(dDb, `faceBindings/${ENROLLMENT_A}`), {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_A,
      deviceUid: DEVICE_A.uid,
      label: '舊名稱',
      codeHint: '001',
      requestedAt: serverTimestamp(),
      faceRevision: 1,
      bindingRevision: 1,
      state: 'pending',
      decisionLeaseEpoch: null,
      studentId: null,
      decidedAt: null,
    });

    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A) };

    // Device updates label & faceRevision while staff dialog still holds bindingRevision 1
    await updateDoc(doc(dDb, `faceBindings/${ENROLLMENT_A}`), {
      label: '新名稱',
      faceRevision: 2,
      bindingRevision: 2,
      requestedAt: serverTimestamp(),
      state: 'pending',
      decisionLeaseEpoch: null,
      studentId: null,
      decidedAt: null,
    });

    await expectRepoError(
      bindEnrollment(sDb, {
        enrollmentId: ENROLLMENT_A,
        studentId: STUDENT_ACTIVE_1,
        expectedBindingRevision: 1,
        leaseEpoch: EPOCH,
      }, opts),
      'REVISION_CONFLICT',
    );
    // Server doc must remain pending at revision 2 (never auto-retried!)
    const afterDeviceRace = await readBinding(sDb, ENROLLMENT_A, opts);
    expect(afterDeviceRace).toMatchObject({
      label: '新名稱',
      faceRevision: 2,
      bindingRevision: 2,
      state: 'pending',
      studentId: null,
    });

    // Staff binds at revision 2 -> 3; a stale dialog holding revision 2 trying to unbind or remove must fail
    await bindEnrollment(sDb, {
      enrollmentId: ENROLLMENT_A,
      studentId: STUDENT_ACTIVE_1,
      expectedBindingRevision: 2,
      leaseEpoch: EPOCH,
    }, opts);
    await expectRepoError(
      unbindBinding(sDb, { enrollmentId: ENROLLMENT_A, expectedBindingRevision: 2, leaseEpoch: EPOCH }, opts),
      'REVISION_CONFLICT',
    );
    await expectRepoError(
      removeBinding(sDb, { enrollmentId: ENROLLMENT_A, expectedBindingRevision: 2, leaseEpoch: EPOCH }, opts),
      'REVISION_CONFLICT',
    );
    expect((await readBinding(sDb, ENROLLMENT_A, opts))?.state).toBe('bound');

    // Another staff removes it (3 -> 4); stale bind at revision 3 must fail and tombstone stays removed
    await removeBinding(sDb, { enrollmentId: ENROLLMENT_A, expectedBindingRevision: 3, leaseEpoch: EPOCH }, opts);
    await expectRepoError(
      bindEnrollment(sDb, {
        enrollmentId: ENROLLMENT_A,
        studentId: STUDENT_ACTIVE_2,
        expectedBindingRevision: 3,
        leaseEpoch: EPOCH,
      }, opts),
      'REVISION_CONFLICT',
    );
    await expectRepoError(
      bindEnrollment(sDb, {
        enrollmentId: ENROLLMENT_A,
        studentId: STUDENT_ACTIVE_2,
        expectedBindingRevision: 4,
        leaseEpoch: EPOCH,
      }, opts),
      'REVISION_CONFLICT',
    );
    const rawTombstone = (await admin(db => getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`)))).data();
    expect(rawTombstone?.state).toBe('removed');
    expect(rawTombstone?.bindingRevision).toBe(4);
  });

  it('rejects non-holder, expired lease, same-UID stale epoch, and unauthenticated callers with no partial state', async () => {
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc()));

    // 1. Non-holder (STAFF_B)
    const dbB = staffDb(STAFF_B);
    const optsB = { currentUser: () => fakeGoogleUser(STAFF_B) };
    await expectRepoError(listBindings(dbB, optsB), 'LEASE_LOST');
    await expectRepoError(
      bindEnrollment(dbB, { enrollmentId: ENROLLMENT_A, studentId: STUDENT_ACTIVE_1, expectedBindingRevision: 1, leaseEpoch: EPOCH }, optsB),
      'LEASE_LOST',
    );
    await expectRepoError(
      unbindBinding(dbB, { enrollmentId: ENROLLMENT_A, expectedBindingRevision: 1, leaseEpoch: EPOCH }, optsB),
      'LEASE_LOST',
    );
    await expectRepoError(
      removeBinding(dbB, { enrollmentId: ENROLLMENT_A, expectedBindingRevision: 1, leaseEpoch: EPOCH }, optsB),
      'LEASE_LOST',
    );

    // 2. Unauthenticated caller
    await expectRepoError(
      bindEnrollment(staffDb(STAFF_A), { enrollmentId: ENROLLMENT_A, studentId: STUDENT_ACTIVE_1, expectedBindingRevision: 1, leaseEpoch: EPOCH }, { currentUser: () => null }),
      'UNAUTHORIZED',
    );

    // 3. Same UID with stale leaseEpoch (server advanced to EPOCH + 1)
    await admin(db => updateDoc(doc(db, 'system/accessLease'), { epoch: EPOCH + 1, updatedAt: Timestamp.now() }));
    const dbA = staffDb(STAFF_A);
    const optsA = { currentUser: () => fakeGoogleUser(STAFF_A) };
    await expectRepoError(
      bindEnrollment(dbA, { enrollmentId: ENROLLMENT_A, studentId: STUDENT_ACTIVE_1, expectedBindingRevision: 1, leaseEpoch: EPOCH }, optsA),
      'LEASE_LOST',
    );

    // 4. Expired lease (10 minutes old)
    await admin(db => updateDoc(doc(db, 'system/accessLease'), {
      epoch: EPOCH,
      updatedAt: Timestamp.fromMillis(Date.now() - 10 * 60 * 1000),
    }));
    await expectRepoError(listBindings(dbA, optsA), 'LEASE_LOST');
    await expectRepoError(
      bindEnrollment(dbA, { enrollmentId: ENROLLMENT_A, studentId: STUDENT_ACTIVE_1, expectedBindingRevision: 1, leaseEpoch: EPOCH }, optsA),
      'LEASE_LOST',
    );

    // Server document completely untouched throughout all rejected calls
    const untouched = (await admin(db => getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`)))).data();
    expect(untouched).toMatchObject({ state: 'pending', bindingRevision: 1, studentId: null, decisionLeaseEpoch: null });
  });

  it('fails closed with UNSUPPORTED_SCHEMA when a stored faceBinding has unknown or corrupted fields', async () => {
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), {
      ...makeBindingDoc({ enrollmentId: ENROLLMENT_B }),
      unexpectedExtraField: 'corrupted',
    }));
    await expectRepoError(
      listBindings(staffDb(STAFF_A), { currentUser: () => fakeGoogleUser(STAFF_A) }),
      'UNSUPPORTED_SCHEMA',
    );
  });

  it('rejects bindEnrollment, unbindBinding, and removeBinding immediately as OFFLINE when network is disabled and never queues writes for reconnect', async () => {
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), makeBindingDoc()));
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A) };

    const expectOfflineImmediately = async (fn: () => Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          expectRepoError(fn(), 'OFFLINE'),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Write hung/queued while offline instead of failing immediately as OFFLINE')), 3000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    await disableNetwork(sDb);
    try {
      await expectOfflineImmediately(() => bindEnrollment(sDb, {
        enrollmentId: ENROLLMENT_A,
        studentId: STUDENT_ACTIVE_1,
        expectedBindingRevision: 1,
        leaseEpoch: EPOCH,
      }, opts));
      await expectOfflineImmediately(() => unbindBinding(sDb, {
        enrollmentId: ENROLLMENT_A,
        expectedBindingRevision: 1,
        leaseEpoch: EPOCH,
      }, opts));
      await expectOfflineImmediately(() => removeBinding(sDb, {
        enrollmentId: ENROLLMENT_A,
        expectedBindingRevision: 1,
        leaseEpoch: EPOCH,
      }, opts));
    } finally {
      await enableNetwork(sDb);
    }

    // Re-enabled network must not flush any queued offline write to the server
    await new Promise(resolve => setTimeout(resolve, 500));
    const afterReconnect = (await admin(db => getDoc(doc(db, `faceBindings/${ENROLLMENT_A}`)))).data();
    expect(afterReconnect).toMatchObject({
      state: 'pending',
      bindingRevision: 1,
      studentId: null,
      decisionLeaseEpoch: null,
    });
  }, 20_000);

  it('listTodayRecentEvents returns at most 20 Taipei-today events newest first and excludes other days under real Rules', async () => {
    const taipeiDate = '2026-12-06';
    const dayStartMs = Date.parse(`${taipeiDate}T00:00:00+08:00`);
    const makeEventId = (n: number) => `3f2b8c1e-5d47-4a9b-8e21-${String(n).padStart(12, '0')}`;

    await admin(async db => {
      await setDoc(doc(db, `faceOrderEvents/${makeEventId(0)}`), {
        schemaVersion: 1,
        eventId: makeEventId(0),
        deviceUid: DEVICE_A.uid,
        enrollmentId: ENROLLMENT_A,
        faceRevision: 1,
        bindingRevision: 2,
        action: 'order',
        createdAt: Timestamp.fromMillis(dayStartMs - 1_000),
        state: 'pending',
        claim: null,
        result: null,
      });
      for (let i = 1; i <= 22; i += 1) {
        const id = makeEventId(i);
        await setDoc(doc(db, `faceOrderEvents/${id}`), {
          schemaVersion: 1,
          eventId: id,
          deviceUid: DEVICE_A.uid,
          enrollmentId: ENROLLMENT_A,
          faceRevision: 1,
          bindingRevision: 2,
          action: 'order',
          createdAt: Timestamp.fromMillis(dayStartMs + i * 60_000),
          state: 'pending',
          claim: null,
          result: null,
        });
      }
      await setDoc(doc(db, `faceOrderEvents/${makeEventId(99)}`), {
        schemaVersion: 1,
        eventId: makeEventId(99),
        deviceUid: DEVICE_A.uid,
        enrollmentId: ENROLLMENT_A,
        faceRevision: 1,
        bindingRevision: 2,
        action: 'order',
        createdAt: Timestamp.fromMillis(dayStartMs + 24 * 60 * 60 * 1000),
        state: 'pending',
        claim: null,
        result: null,
      });
    });

    const events = await listTodayRecentEvents(staffDb(STAFF_A), taipeiDate, 20, {
      currentUser: () => fakeGoogleUser(STAFF_A),
    });
    expect(events).toHaveLength(20);
    expect(events[0]?.eventId).toBe(makeEventId(22));
    expect(events[19]?.eventId).toBe(makeEventId(3));
    expect(events.some(ev => ev.eventId === makeEventId(0) || ev.eventId === makeEventId(99))).toBe(false);
  });
});
