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
  collection,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from 'firebase/auth';
import {
  FACE_EVENT_SETTLE_MS,
  FACE_LIVE_PENDING_LIMIT,
  FACE_ORDER_NOTE,
  FACE_SWEEP_PAGE_LIMIT,
  computeFaceStudentFingerprint,
  decodeFaceOrderEvent,
  faceCommandIds,
  type FaceOrderEventRecord,
} from '../../domain/faceBridge';
import { createCloudBackupRepository } from '../cloudBackupRepository';
import { decryptBackup, encryptBackup, recalculateBackupTotals, replayBackupProjections } from '../cloudBackup';
import { createCloudCommandRepository } from '../cloudCommandRepository';
import { createCloudOrderRepository, type CreateCloudOrderInput } from '../cloudOrderRepository';
import {
  createCloudPendingJournal,
  type PendingJournalAdapter,
} from '../cloudPendingJournal';
import {
  FaceBridgeRepositoryError,
  claimOrderEvent,
  subscribePendingEvents,
  writeEventResult,
  writeHeartbeat,
  type FaceBridgeCurrentUser,
} from '../faceBridgeRepository';
import { createFaceOrderConsumer, type FaceOrderConsumerOptions } from '../faceOrderConsumer';
import { meter } from './helpers/firestoreMeter';

type ServerGetDoc = typeof import('firebase/firestore').getDocFromServer;
type ServerGetDocs = typeof import('firebase/firestore').getDocsFromServer;
type RunTx = typeof import('firebase/firestore').runTransaction;

const firestoreHooks = vi.hoisted(() => ({
  getDocFromServer: vi.fn(),
  realGetDocFromServer: undefined as unknown as ServerGetDoc,
  getDocsFromServer: vi.fn(),
  realGetDocsFromServer: undefined as unknown as ServerGetDocs,
  runTransaction: vi.fn(),
  realRunTransaction: undefined as unknown as RunTx,
}));

vi.mock('firebase/firestore', async importOriginal => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  const { wrapFirestoreMeterModule } = await import('./helpers/firestoreMeter');
  const metered = wrapFirestoreMeterModule(actual);
  firestoreHooks.realGetDocFromServer = metered.getDocFromServer;
  firestoreHooks.realGetDocsFromServer = metered.getDocsFromServer;
  firestoreHooks.realRunTransaction = metered.runTransaction;
  firestoreHooks.getDocFromServer.mockImplementation((...args) => firestoreHooks.realGetDocFromServer(...(args as Parameters<ServerGetDoc>)));
  firestoreHooks.getDocsFromServer.mockImplementation((...args) => firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>)));
  firestoreHooks.runTransaction.mockImplementation((...args) => firestoreHooks.realRunTransaction(...(args as Parameters<RunTx>)));
  return {
    ...metered,
    getDocFromServer: firestoreHooks.getDocFromServer,
    getDocsFromServer: firestoreHooks.getDocsFromServer,
    runTransaction: firestoreHooks.runTransaction,
  };
});

function isFaceBindingsQuery(target: unknown): boolean {
  const path = (target as { _query?: { path?: { canonicalString?: () => string; segments?: string[] } } } | null)?._query?.path;
  return path?.canonicalString?.() === 'faceBindings' || path?.segments?.join('/') === 'faceBindings';
}

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_FACE_BRIDGE === 'true';
if (required && !emulatorHost) {
  throw new Error('FaceOrder consumer Emulator suite requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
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
  uuidV5TestVector: {
    eventId: string;
    commandId: string;
    transactionId: string;
    studentId: string;
    studentFingerprint: string;
  };
}

const fixture = JSON.parse(readFileSync(fixturePath, 'utf8') as string) as ContractFixture;

const STAFF_A = { uid: 'face-consumer-staff-a', email: 'face-consumer-a@example.test', displayName: '合成操作員甲', active: true };
const STAFF_B = { uid: 'face-consumer-staff-b', email: 'face-consumer-b@example.test', displayName: '合成操作員乙', active: true };
const DEVICE_A = { uid: 'demo-face-device-01', email: 'face-device-01@example.test', active: true, label: 'faceorder-01' };

const EPOCH = 1;
const DATASET_ID = 'demo-face-consumer-dataset-v1';
const STUDENT_ACTIVE_1 = fixture.uuidV5TestVector.studentId; // 11111111-1111-4111-8111-111111111111
const STUDENT_ACTIVE_2 = '22222222-2222-4222-8222-222222222222';
const STUDENT_INACTIVE = '44444444-4444-4444-8444-444444444444';
const STUDENT_FUTURE_OPENING = '55555555-5555-4555-8555-555555555555';
const STUDENT_MISSING = '33333333-3333-4333-8333-333333333333';

const ENROLLMENT_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const ENROLLMENT_B = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const FIXTURE_EVENT_ID = fixture.uuidV5TestVector.eventId;

const taipeiToday = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

const taipeiDateOffset = (daysOffset: number) => {
  const date = new Date(Date.now() + daysOffset * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
};

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  return `c0000000-0000-4000-8000-${eventCounter.toString(16).padStart(12, '0')}`;
}

function nextUuid(prefix: string): string {
  eventCounter += 1;
  return `${prefix}-0000-4000-8000-${eventCounter.toString(16).padStart(12, '0')}`;
}

function fakeGoogleUser(staff: typeof STAFF_A): FaceBridgeCurrentUser & User {
  return {
    uid: staff.uid,
    email: staff.email,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
  } as unknown as FaceBridgeCurrentUser & User;
}

const directStorageWithTestLock: PendingJournalAdapter = {
  getStorage: () => window.localStorage,
  getLocks: () => ({ request: async (_name, _options, callback) => callback() }),
};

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

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function seedStandardEnvironment(options: {
  today?: string;
  goLiveDate?: string;
  dayStatus?: 'open' | 'closed' | 'reopened';
  includeDay?: boolean;
  includeMenu?: boolean;
  menuPrice?: number;
  student1Balance?: number;
  datasetId?: string;
  epoch?: number;
  holderUid?: string;
} = {}) {
  const today = options.today ?? taipeiToday();
  const goLiveDate = options.goLiveDate ?? taipeiDateOffset(-5);
  const datasetId = options.datasetId ?? DATASET_ID;
  const epoch = options.epoch ?? EPOCH;
  const holderUid = options.holderUid ?? STAFF_A.uid;
  const now = Timestamp.now();

  await admin(async db => {
    await setDoc(doc(db, `operators/${STAFF_A.uid}`), STAFF_A);
    await setDoc(doc(db, `operators/${STAFF_B.uid}`), STAFF_B);
    await setDoc(doc(db, 'system/accessLease'), {
      holderUid,
      epoch,
      updatedAt: now,
    });
    await setDoc(doc(db, 'system/dataHead'), {
      schemaVersion: 1,
      datasetId,
      seq: 0,
      lastCommandId: null,
      maintenance: false,
      goLiveDate,
      updatedAt: now,
    });
    await setDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), DEVICE_A);
    await setDoc(doc(db, `students/${STUDENT_ACTIVE_1}`), {
      studentId: STUDENT_ACTIVE_1,
      studentCode: '001',
      displayName: '合成學生甲',
      aliases: [],
      status: 'active',
      openingBalance: { amount: options.student1Balance ?? 200, asOfDate: goLiveDate, note: '', createdAt: now },
      currentBalance: options.student1Balance ?? 200,
      createdAt: now,
      revision: 1,
      lastCommandId: '00000000-0000-4000-8000-000000000001',
      updatedAt: now,
    });
    await setDoc(doc(db, 'studentCodes/001'), {
      studentId: STUDENT_ACTIVE_1,
      lastCommandId: '00000000-0000-4000-8000-000000000001',
      updatedAt: now,
    });
    await setDoc(doc(db, `students/${STUDENT_ACTIVE_2}`), {
      studentId: STUDENT_ACTIVE_2,
      studentCode: '002',
      displayName: '合成學生乙',
      aliases: [],
      status: 'active',
      openingBalance: { amount: 300, asOfDate: goLiveDate, note: '', createdAt: now },
      currentBalance: 300,
      createdAt: now,
      revision: 1,
      lastCommandId: '00000000-0000-4000-8000-000000000002',
      updatedAt: now,
    });
    await setDoc(doc(db, 'studentCodes/002'), {
      studentId: STUDENT_ACTIVE_2,
      lastCommandId: '00000000-0000-4000-8000-000000000002',
      updatedAt: now,
    });
    await setDoc(doc(db, `students/${STUDENT_INACTIVE}`), {
      studentId: STUDENT_INACTIVE,
      studentCode: '003',
      displayName: '合成停用學生',
      aliases: [],
      status: 'inactive',
      openingBalance: { amount: 100, asOfDate: goLiveDate, note: '', createdAt: now },
      currentBalance: 100,
      createdAt: now,
      revision: 1,
      lastCommandId: '00000000-0000-4000-8000-000000000003',
      updatedAt: now,
    });
    await setDoc(doc(db, `students/${STUDENT_FUTURE_OPENING}`), {
      studentId: STUDENT_FUTURE_OPENING,
      studentCode: '004',
      displayName: '合成未來期初學生',
      aliases: [],
      status: 'active',
      openingBalance: { amount: 0, asOfDate: taipeiDateOffset(2), note: '', createdAt: now },
      currentBalance: 0,
      createdAt: now,
      revision: 1,
      lastCommandId: '00000000-0000-4000-8000-000000000004',
      updatedAt: now,
    });

    if (options.includeDay !== false) {
      await setDoc(doc(db, `days/${today}`), {
        status: options.dayStatus ?? 'open',
        revision: 1,
        menu: options.includeMenu === false
          ? null
          : {
            businessDate: today,
            itemName: '合成排骨便當',
            price: options.menuPrice ?? 100,
            vendorId: 'demo-vendor-01',
            vendorNameSnapshot: '合成便當店',
            updatedAt: now,
            revision: 1,
            inheritedFromDate: null,
          },
        openingCash: 1000,
        openedBy: holderUid,
        openedAt: now,
        totals: {
          activeTransactionCount: 0,
          bentoCount: 0,
          otherMealCount: 0,
          mealTotal: 0,
          retainedReceipts: 0,
          cashierIncome: 0,
          cashierExpense: 0,
          accountRefunds: 0,
        },
        lastSettlementRevision: 0,
        lastCommandId: '00000000-0000-4000-8000-000000000005',
        updatedAt: now,
      });
    }

    await setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_A,
      deviceUid: DEVICE_A.uid,
      label: '合成學員甲',
      codeHint: '001',
      requestedAt: now,
      faceRevision: 1,
      bindingRevision: 2,
      state: 'bound',
      decisionLeaseEpoch: epoch,
      studentId: STUDENT_ACTIVE_1,
      decidedAt: now,
    });
  });

  return { today, datasetId, epoch };
}

async function createDeviceEvent(
  eventId: string,
  overrides: { enrollmentId?: string; faceRevision?: number; bindingRevision?: number } = {},
): Promise<FaceOrderEventRecord> {
  const dDb = deviceDb(DEVICE_A);
  await setDoc(doc(dDb, `faceOrderEvents/${eventId}`), {
    schemaVersion: 1,
    eventId,
    deviceUid: DEVICE_A.uid,
    enrollmentId: overrides.enrollmentId ?? ENROLLMENT_A,
    faceRevision: overrides.faceRevision ?? 1,
    bindingRevision: overrides.bindingRevision ?? 2,
    action: 'order',
    createdAt: serverTimestamp(),
    state: 'pending',
    claim: null,
    result: null,
  });
  const snap = await admin(db => getDoc(doc(db, `faceOrderEvents/${eventId}`)));
  return decodeFaceOrderEvent(snap.id, snap.data());
}

async function seedRawEvent(eventId: string, overrides: Record<string, unknown> = {}): Promise<FaceOrderEventRecord> {
  const now = Timestamp.now();
  await admin(db => setDoc(doc(db, `faceOrderEvents/${eventId}`), {
    schemaVersion: 1,
    eventId,
    deviceUid: DEVICE_A.uid,
    enrollmentId: ENROLLMENT_A,
    faceRevision: 1,
    bindingRevision: 2,
    action: 'order',
    createdAt: now,
    state: 'pending',
    claim: null,
    result: null,
    ...overrides,
  }));
  const snap = await admin(db => getDoc(doc(db, `faceOrderEvents/${eventId}`)));
  return decodeFaceOrderEvent(snap.id, snap.data());
}

function createActiveConsumer(
  db: Firestore,
  options: FaceOrderConsumerOptions,
) {
  return createFaceOrderConsumer(db, {
    holdsWebLock: () => true,
    hasBlockingRecovery: () => false,
    ...options,
  });
}

async function readAdminEvent(eventId: string): Promise<FaceOrderEventRecord> {
  const snap = await admin(db => getDoc(doc(db, `faceOrderEvents/${eventId}`)));
  expect(snap.exists()).toBe(true);
  return decodeFaceOrderEvent(snap.id, snap.data());
}

describeWithEmulator('P3 faceOrderConsumer (demo-easyorder Firestore Emulator + real Rules)', () => {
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
    window.localStorage.clear();
    firestoreHooks.getDocFromServer.mockReset();
    firestoreHooks.getDocFromServer.mockImplementation((...args) => firestoreHooks.realGetDocFromServer(...(args as Parameters<ServerGetDoc>)));
    firestoreHooks.getDocsFromServer.mockReset();
    firestoreHooks.getDocsFromServer.mockImplementation((...args) => firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>)));
    firestoreHooks.runTransaction.mockReset();
    firestoreHooks.runTransaction.mockImplementation((...args) => firestoreHooks.realRunTransaction(...(args as Parameters<RunTx>)));
  });

  it('Case 1: processes a valid event via existing CreateOrder with exact fixture UUIDv5 IDs and ledger projection updates', async () => {
    const { today } = await seedStandardEnvironment({ student1Balance: 200, menuPrice: 100 });
    const sDb = staffDb(STAFF_A);
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock),
    });

    const station = await consumer.sendHeartbeat();
    expect(station.leaseEpoch).toBe(EPOCH);

    const event = await createDeviceEvent(FIXTURE_EVENT_ID);
    const outcome = await consumer.processEvent(event);

    expect(outcome).toEqual({
      status: 'accepted',
      eventId: FIXTURE_EVENT_ID,
      commandId: fixture.uuidV5TestVector.commandId,
      transactionId: fixture.uuidV5TestVector.transactionId,
      wroteResult: true,
    });

    // Verify ledger projections
    const txSnap = await admin(db => getDoc(doc(db, `transactions/${fixture.uuidV5TestVector.transactionId}`)));
    expect(txSnap.exists()).toBe(true);
    expect(txSnap.data()).toMatchObject({
      transactionId: fixture.uuidV5TestVector.transactionId,
      studentId: STUDENT_ACTIVE_1,
      businessDate: today,
      type: 'order',
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      amount: -100,
      status: 'active',
      sourceDevice: 'pc',
      operatorUid: STAFF_A.uid,
      note: FACE_ORDER_NOTE,
      lastCommandId: fixture.uuidV5TestVector.commandId,
    });

    const studentSnap = await admin(db => getDoc(doc(db, `students/${STUDENT_ACTIVE_1}`)));
    expect(studentSnap.data()).toMatchObject({ currentBalance: 100, revision: 2 });

    const daySnap = await admin(db => getDoc(doc(db, `days/${today}`)));
    expect(daySnap.data()?.totals).toMatchObject({
      activeTransactionCount: 1,
      bentoCount: 1,
      mealTotal: 100,
      retainedReceipts: 0,
    });

    const cmdSnap = await admin(db => getDoc(doc(db, `commands/${fixture.uuidV5TestVector.commandId}`)));
    expect(cmdSnap.exists()).toBe(true);
    expect(cmdSnap.data()?.kind).toBe('CreateOrder');

    const finalEvent = await readAdminEvent(FIXTURE_EVENT_ID);
    expect(finalEvent.state).toBe('accepted');
    expect(finalEvent.claim).toMatchObject({
      commandId: fixture.uuidV5TestVector.commandId,
      transactionId: fixture.uuidV5TestVector.transactionId,
      studentFingerprint: fixture.uuidV5TestVector.studentFingerprint,
      bindingRevision: 2,
      datasetId: DATASET_ID,
      leaseEpoch: EPOCH,
    });
    expect(finalEvent.result).toMatchObject({
      code: 'ORDERED',
      commandId: fixture.uuidV5TestVector.commandId,
      transactionId: fixture.uuidV5TestVector.transactionId,
      leaseEpoch: EPOCH,
    });
  });

  it('Case 2: same-epoch claim race dispatches at most once; restart after durable claim (before or after createOrder) never re-dispatches', async () => {
    const { today } = await seedStandardEnvironment();
    const db1 = staffDb(STAFF_A);
    const db2 = staffDb(STAFF_A);
    let createOrderCalls = 0;

    // Part A: Same UID/epoch two consumers race on the same event while the winner pauses in createOrder
    const eventIdRace = nextEventId();
    const orderStarted = createDeferred<void>();
    const releaseOrder = createDeferred<void>();

    const consumer1 = createActiveConsumer(db1, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(db1, directStorageWithTestLock),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          createOrderCalls += 1;
          orderStarted.resolve();
          await releaseOrder.promise;
          return call(input);
        },
      },
    });
    const consumer2 = createActiveConsumer(db2, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(db2, directStorageWithTestLock),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          createOrderCalls += 1;
          return call(input);
        },
      },
    });

    await consumer1.sendHeartbeat();
    await consumer2.sendHeartbeat();

    const raceEvent = await createDeviceEvent(eventIdRace);
    const p1 = consumer1.processEvent(raceEvent);
    await orderStarted.promise;

    // consumer2 races with stale unclaimed snapshot while consumer1 holds the durable claim and paused commit
    const p2 = consumer2.processEvent(raceEvent);
    const outcome2 = await p2;
    expect(outcome2.status).not.toBe('rejected');
    expect(createOrderCalls).toBe(1);

    releaseOrder.resolve();
    const outcome1 = await p1;
    expect(outcome1.status).toBe('accepted');
    expect(createOrderCalls).toBe(1);

    const txList = await admin(db => getDocs(query(
      collection(db, 'transactions'),
      where('studentId', '==', STUDENT_ACTIVE_1),
      where('businessDate', '==', today),
    )));
    expect(txList.size).toBe(1);

    // Part A2 (Finding 3): True concurrent pre-claim transaction-read overlap via deterministic rendezvous (0 sleeps).
    // Both same-UID/same-epoch consumers pass prechecks together and BOTH observe `claim === null` inside their
    // claim `runTransaction` `tx.get` before either commits; Firestore OCC/Rules allows only one claim to commit.
    await env.clearFirestore();
    await seedStandardEnvironment();
    const overlapDb1 = staffDb(STAFF_A);
    const overlapDb2 = staffDb(STAFF_A);
    const overlapEventId = nextEventId();
    const overlapEventPath = `faceOrderEvents/${overlapEventId}`;
    let overlapCreateOrderCalls = 0;

    let precheckArrivals = 0;
    const bothPrechecksDone = createDeferred<void>();
    const waitBothPrechecks = async () => {
      precheckArrivals += 1;
      if (precheckArrivals === 2) bothPrechecksDone.resolve();
      await bothPrechecksDone.promise;
    };

    let observedUnclaimedTxGets = 0;
    const bothTxReadsDone = createDeferred<void>();
    firestoreHooks.runTransaction.mockImplementation((
      dbArg: Parameters<RunTx>[0],
      updateFn: Parameters<RunTx>[1],
      txOptions: Parameters<RunTx>[2],
    ) => {
      const wrappedUpdate: Parameters<RunTx>[1] = async tx => {
        const origGet = tx.get.bind(tx);
        const proxyTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === 'get') {
              return async (ref: Parameters<typeof origGet>[0]) => {
                const snap = await origGet(ref);
                if ((ref as { path?: string }).path === overlapEventPath
                  && snap.exists()
                  && (snap.data() as { claim?: unknown }).claim === null) {
                  observedUnclaimedTxGets += 1;
                  if (observedUnclaimedTxGets === 2) bothTxReadsDone.resolve();
                  await bothTxReadsDone.promise;
                }
                return snap;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return updateFn(proxyTx);
      };
      return firestoreHooks.realRunTransaction(dbArg, wrappedUpdate, txOptions);
    });

    const overlapConsumer1 = createActiveConsumer(overlapDb1, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(overlapDb1, directStorageWithTestLock),
      hooks: {
        afterPrechecksBeforeClaim: waitBothPrechecks,
        wrapCreateOrder: async (call, input) => {
          overlapCreateOrderCalls += 1;
          return call(input);
        },
      },
    });
    const overlapConsumer2 = createActiveConsumer(overlapDb2, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(overlapDb2, directStorageWithTestLock),
      hooks: {
        afterPrechecksBeforeClaim: waitBothPrechecks,
        wrapCreateOrder: async (call, input) => {
          overlapCreateOrderCalls += 1;
          return call(input);
        },
      },
    });

    await overlapConsumer1.sendHeartbeat();
    await overlapConsumer2.sendHeartbeat();
    const overlapEvent = await createDeviceEvent(overlapEventId);
    const [overlapOut1, overlapOut2] = await Promise.all([
      overlapConsumer1.processEvent(overlapEvent),
      overlapConsumer2.processEvent(overlapEvent),
    ]);
    firestoreHooks.runTransaction.mockImplementation((...args) => firestoreHooks.realRunTransaction(...(args as Parameters<RunTx>)));

    expect(observedUnclaimedTxGets).toBe(2);
    expect(overlapCreateOrderCalls).toBe(1);
    expect([overlapOut1.status, overlapOut2.status]).toContain('accepted');
    expect([overlapOut1.status, overlapOut2.status]).not.toContain('rejected');
    expect((await readAdminEvent(overlapEventId)).state).toBe('accepted');
    const overlapTxList = await admin(db => getDocs(query(
      collection(db, 'transactions'),
      where('studentId', '==', STUDENT_ACTIVE_1),
      where('businessDate', '==', today),
    )));
    expect(overlapTxList.size).toBe(1);

    // Part B: Durable claim persisted, crashed BEFORE createOrder -> restart must NEVER dispatch
    await env.clearFirestore();
    await seedStandardEnvironment();
    let nowMono = 1_000;
    const eventIdCrashBefore = nextEventId();
    let crashCalls = 0;

    const crashConsumer = createActiveConsumer(staffDb(STAFF_A), {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      monotonicNow: () => nowMono,
      pendingJournal: createCloudPendingJournal(staffDb(STAFF_A), directStorageWithTestLock),
      hooks: {
        afterClaimBeforeFinalCheck: () => {
          crashConsumer.stop();
        },
        wrapCreateOrder: async (call, input) => {
          crashCalls += 1;
          return call(input);
        },
      },
    });
    await crashConsumer.sendHeartbeat();
    const crashEvent = await createDeviceEvent(eventIdCrashBefore);
    const crashOutcome = await crashConsumer.processEvent(crashEvent);
    expect(crashOutcome.status).toBe('skipped-guard');
    expect(crashCalls).toBe(0);

    const claimedSnap = await readAdminEvent(eventIdCrashBefore);
    expect(claimedSnap.claim).not.toBeNull();
    expect(claimedSnap.state).toBe('pending');

    // Restarted consumer after settle window sees durable claim, does NOT dispatch, writes uncertain
    nowMono += FACE_EVENT_SETTLE_MS + 1_000;
    const restarted = createActiveConsumer(staffDb(STAFF_A), {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      monotonicNow: () => nowMono,
      initialClockAnchor: {
        serverHeartbeatAtMs: claimedSnap.claim!.claimedAtMs,
        monotonicBeforeRequestMs: 1_000,
        leaseEpoch: EPOCH,
      },
      pendingJournal: createCloudPendingJournal(staffDb(STAFF_A), directStorageWithTestLock),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          crashCalls += 1;
          return call(input);
        },
      },
    });
    const afterRestart = await restarted.processEvent(claimedSnap);
    expect(crashCalls).toBe(0);
    expect(afterRestart).toEqual({ status: 'uncertain', eventId: eventIdCrashBefore, wroteResult: true });
    expect((await readAdminEvent(eventIdCrashBefore)).state).toBe('uncertain');
  });

  it('Case 3: reconciles existing receipt even after rebind/deactivation, and rejects mismatched CreateOrder receipts (wrong commandId, txId, studentId)', async () => {
    const { today } = await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };

    // Part A: Receipt exists for event, then binding is rebound to STUDENT_ACTIVE_2 & device deactivated -> must still reconcile to accepted
    const eventIdReconcile = nextEventId();
    const ids = await faceCommandIds(eventIdReconcile);
    const fp1 = await computeFaceStudentFingerprint(eventIdReconcile, STUDENT_ACTIVE_1);

    const orderRepo = createCloudOrderRepository(sDb, opts);
    const committed = await orderRepo.createOrder({
      commandId: ids.commandId,
      transactionId: ids.transactionId,
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_1,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 1,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    });
    expect(committed.ok).toBe(true);

    const claimedEvent = await seedRawEvent(eventIdReconcile, {
      claim: {
        commandId: ids.commandId,
        transactionId: ids.transactionId,
        studentFingerprint: fp1,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
        claimedAt: Timestamp.now(),
      },
    });

    // Mutate binding to STUDENT_ACTIVE_2 and deactivate device
    await admin(async db => {
      await updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
        studentId: STUDENT_ACTIVE_2,
        bindingRevision: 3,
      });
      await updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: false });
    });

    let createOrderCalls = 0;
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          createOrderCalls += 1;
          return call(input);
        },
      },
    });
    await consumer.sendHeartbeat();

    const recOutcome = await consumer.processEvent(claimedEvent);
    expect(createOrderCalls).toBe(0);
    expect(recOutcome).toEqual({
      status: 'accepted',
      eventId: eventIdReconcile,
      commandId: ids.commandId,
      transactionId: ids.transactionId,
      wroteResult: true,
    });
    expect((await readAdminEvent(eventIdReconcile)).state).toBe('accepted');

    // Part B: Mismatched valid CreateOrder receipts (wrong commandId, same-commandId wrong txId, real wrong-student receipt)
    await admin(db => updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: true }));

    // B1: Real CreateOrder with WRONG commandId (stored under another commandId)
    const eventWrongCmd = nextEventId();
    const idsWrongCmd = await faceCommandIds(eventWrongCmd);
    const fpWrongCmd = await computeFaceStudentFingerprint(eventWrongCmd, STUDENT_ACTIVE_1);
    const claimedWrongCmd = await seedRawEvent(eventWrongCmd, {
      claim: {
        commandId: idsWrongCmd.commandId,
        transactionId: idsWrongCmd.transactionId,
        studentFingerprint: fpWrongCmd,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
        claimedAt: Timestamp.now(),
      },
    });
    const wrongCmdOutcome = await consumer.processEvent(claimedWrongCmd);
    expect(wrongCmdOutcome.status).toBe('waiting-settle');
    expect((await readAdminEvent(eventWrongCmd)).state).toBe('pending');

    // B2: Synthetic receipt with MATCHING commandId but WRONG transactionId (tests consumer verifier, not just query path!)
    const consumerWrongTx = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        wrapReadCommand: async () => ({
          commandId: idsWrongCmd.commandId,
          seq: 99,
          committedAt: new Date().toISOString(),
          kind: 'CreateOrder',
          targets: {
            transactionId: nextUuid('99999999'),
            studentId: STUDENT_ACTIVE_1,
            dayId: today,
          },
          result: { head: { datasetId: DATASET_ID, seq: 99 } },
        }),
      },
    });
    const wrongTxOutcome = await consumerWrongTx.processEvent(claimedWrongCmd);
    expect(wrongTxOutcome).toEqual({
      status: 'receipt-mismatch',
      eventId: eventWrongCmd,
      reason: 'RECEIPT_TRANSACTION_ID_MISMATCH',
    });
    expect((await readAdminEvent(eventWrongCmd)).state).toBe('pending');

    // B3: Real CreateOrder with MATCHING commandId & MATCHING transactionId, but WRONG studentId (STUDENT_ACTIVE_2 vs claim for STUDENT_ACTIVE_1)
    // Rules validFaceEventAcceptedReceipt cannot verify SHA-256 fingerprint — ONLY consumer blocks this!
    const eventWrongStudent = nextEventId();
    const idsWrongStudent = await faceCommandIds(eventWrongStudent);
    const fpForStudent1 = await computeFaceStudentFingerprint(eventWrongStudent, STUDENT_ACTIVE_1);
    const wrongStudentCmd = await orderRepo.createOrder({
      commandId: idsWrongStudent.commandId,
      transactionId: idsWrongStudent.transactionId,
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_2, // Mismatched student!
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 2,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    });
    expect(wrongStudentCmd.ok).toBe(true);

    const claimedWrongStudent = await seedRawEvent(eventWrongStudent, {
      claim: {
        commandId: idsWrongStudent.commandId,
        transactionId: idsWrongStudent.transactionId,
        studentFingerprint: fpForStudent1, // Expected STUDENT_ACTIVE_1!
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
        claimedAt: Timestamp.now(),
      },
    });
    const wrongStudentOutcome = await consumer.processEvent(claimedWrongStudent);
    expect(wrongStudentOutcome).toEqual({
      status: 'receipt-mismatch',
      eventId: eventWrongStudent,
      reason: 'RECEIPT_STUDENT_FINGERPRINT_MISMATCH',
    });
    expect((await readAdminEvent(eventWrongStudent)).state).toBe('pending');
  });

  it('Case 4: same-UID new epoch and different-UID takeover reject old-epoch writes and allow new epoch to reconcile without re-dispatching', async () => {
    const { today } = await seedStandardEnvironment();
    const sDbA = staffDb(STAFF_A);
    const optsA = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDbA, directStorageWithTestLock) };

    // Seed a claimed + committed event under epoch 1 (no result yet)
    const eventId = nextEventId();
    const ids = await faceCommandIds(eventId);
    const fp = await computeFaceStudentFingerprint(eventId, STUDENT_ACTIVE_1);
    const orderRepoA = createCloudOrderRepository(sDbA, optsA);
    const committed = await orderRepoA.createOrder({
      commandId: ids.commandId,
      transactionId: ids.transactionId,
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_1,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 1,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    });
    expect(committed.ok).toBe(true);
    const committedEvent = await seedRawEvent(eventId, {
      claim: {
        commandId: ids.commandId,
        transactionId: ids.transactionId,
        studentFingerprint: fp,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
        claimedAt: Timestamp.now(),
      },
    });
    const freshUnclaimedId = nextEventId();
    await createDeviceEvent(freshUnclaimedId);

    // Part A: Same UID (STAFF_A) advances to epoch 2! Old epoch 1 writes MUST all fail under real Rules!
    await admin(db => updateDoc(doc(db, 'system/accessLease'), {
      holderUid: STAFF_A.uid,
      epoch: EPOCH + 1,
      updatedAt: Timestamp.now(),
    }));

    await expect(writeHeartbeat(sDbA, EPOCH, { currentUser: () => fakeGoogleUser(STAFF_A) }))
      .rejects.toMatchObject({ code: 'LEASE_LOST' });

    const unclaimedIds = await faceCommandIds(freshUnclaimedId);
    const unclaimedFp = await computeFaceStudentFingerprint(freshUnclaimedId, STUDENT_ACTIVE_1);
    await expect(claimOrderEvent(sDbA, {
      eventId: freshUnclaimedId,
      commandId: unclaimedIds.commandId,
      transactionId: unclaimedIds.transactionId,
      studentFingerprint: unclaimedFp,
      bindingRevision: 2,
      datasetId: DATASET_ID,
      leaseEpoch: EPOCH,
    }, { currentUser: () => fakeGoogleUser(STAFF_A) })).rejects.toBeInstanceOf(FaceBridgeRepositoryError);

    await expect(writeEventResult(sDbA, {
      eventId,
      leaseEpoch: EPOCH,
      state: 'accepted',
      code: 'ORDERED',
      commandId: ids.commandId,
      transactionId: ids.transactionId,
    }, { currentUser: () => fakeGoogleUser(STAFF_A) })).rejects.toBeInstanceOf(FaceBridgeRepositoryError);

    const staleOrder = await orderRepoA.createOrder({
      commandId: unclaimedIds.commandId,
      transactionId: unclaimedIds.transactionId,
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_2,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 2,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    });
    expect(staleOrder.ok).toBe(false);

    // Same UID new epoch 2 consumer reconciles epoch-1 committed event without calling createOrder
    let newEpochCreateOrderCalls = 0;
    const consumerSameUidNewEpoch = createActiveConsumer(sDbA, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH + 1, datasetId: DATASET_ID },
      ...optsA,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          newEpochCreateOrderCalls += 1;
          return call(input);
        },
      },
    });
    await consumerSameUidNewEpoch.sendHeartbeat();
    const sameUidOutcome = await consumerSameUidNewEpoch.processEvent(committedEvent);
    expect(newEpochCreateOrderCalls).toBe(0);
    expect(sameUidOutcome.status).toBe('accepted');
    expect((await readAdminEvent(eventId)).result?.leaseEpoch).toBe(EPOCH + 1);

    // Part B: Different UID (STAFF_B) takes over at epoch 3 and reconciles an event committed by STAFF_A!
    const eventIdB = nextEventId();
    const idsB = await faceCommandIds(eventIdB);
    const fpB = await computeFaceStudentFingerprint(eventIdB, STUDENT_ACTIVE_2);
    const committedB = await orderRepoA.createOrder({
      commandId: idsB.commandId,
      transactionId: idsB.transactionId,
      leaseEpoch: EPOCH + 1,
      studentId: STUDENT_ACTIVE_2,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 2,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    });
    expect(committedB.ok).toBe(true);
    const committedEventB = await seedRawEvent(eventIdB, {
      claim: {
        commandId: idsB.commandId,
        transactionId: idsB.transactionId,
        studentFingerprint: fpB,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH + 1,
        claimedAt: Timestamp.now(),
      },
    });

    await admin(db => updateDoc(doc(db, 'system/accessLease'), {
      holderUid: STAFF_B.uid,
      epoch: EPOCH + 2,
      updatedAt: Timestamp.now(),
    }));

    const sDbB = staffDb(STAFF_B);
    let staffBCreateOrderCalls = 0;
    const consumerStaffB = createActiveConsumer(sDbB, {
      scope: { uid: STAFF_B.uid, leaseEpoch: EPOCH + 2, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_B),
      pendingJournal: createCloudPendingJournal(sDbB, directStorageWithTestLock),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          staffBCreateOrderCalls += 1;
          return call(input);
        },
      },
    });
    await consumerStaffB.sendHeartbeat();
    const staffBOutcome = await consumerStaffB.processEvent(committedEventB);
    expect(staffBCreateOrderCalls).toBe(0);
    expect(staffBOutcome.status).toBe('accepted');
    expect((await readAdminEvent(eventIdB)).result?.leaseEpoch).toBe(EPOCH + 2);
  });

  it('Case 5: enforces full precondition rejections under real Rules and blocks createOrder on revoke/rebind/faceUpdate/deactivate before final reread', async () => {
    const runPreconditionReject = async (
      setup: (today: string) => Promise<FaceOrderEventRecord>,
      expectedCode: string,
    ) => {
      await env.clearFirestore();
      const { today } = await seedStandardEnvironment();
      const sDb = staffDb(STAFF_A);
      let createCalls = 0;
      const consumer = createActiveConsumer(sDb, {
        scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
        currentUser: () => fakeGoogleUser(STAFF_A),
        pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock),
        hooks: {
          wrapCreateOrder: async (call, input) => {
            createCalls += 1;
            return call(input);
          },
        },
      });
      await consumer.sendHeartbeat();
      const ev = await setup(today);
      const outcome = await consumer.processEvent(ev);
      expect(createCalls).toBe(0);
      expect(outcome).toEqual({ status: 'rejected', eventId: ev.eventId, code: expectedCode, wroteResult: true });
      const stored = await readAdminEvent(ev.eventId);
      expect(stored.state).toBe('rejected');
      expect(stored.claim).toBeNull();
      expect(stored.result?.code).toBe(expectedCode);
    };

    // 1. Missing binding
    await runPreconditionReject(async () => seedRawEvent(nextEventId(), { enrollmentId: ENROLLMENT_B }), 'BINDING_NOT_BOUND');
    // 2. Pending binding
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'pending', studentId: null, decisionLeaseEpoch: null, decidedAt: null }));
      return seedRawEvent(nextEventId());
    }, 'BINDING_NOT_BOUND');
    // 3. Revoked binding
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'revoked', studentId: null }));
      return seedRawEvent(nextEventId());
    }, 'BINDING_NOT_BOUND');
    // 4. Removed binding
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'removed', label: '', codeHint: '', studentId: null }));
      return seedRawEvent(nextEventId());
    }, 'BINDING_NOT_BOUND');
    // 5. Device mismatch on binding
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { deviceUid: 'other-device-uid' }));
      return seedRawEvent(nextEventId());
    }, 'BINDING_NOT_BOUND');
    // 6. Device inactive
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: false }));
      return seedRawEvent(nextEventId());
    }, 'DEVICE_INACTIVE');
    // 7. Stale faceRevision
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { faceRevision: 2 }));
      return seedRawEvent(nextEventId(), { faceRevision: 1 });
    }, 'BINDING_NOT_BOUND');
    // 8. Missing student account
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { studentId: STUDENT_MISSING }));
      return seedRawEvent(nextEventId());
    }, 'REJECTED_OTHER');
    // 9. Inactive student account
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { studentId: STUDENT_INACTIVE }));
      return seedRawEvent(nextEventId());
    }, 'ACCOUNT_INACTIVE');
    // 10. Day missing
    await runPreconditionReject(async today => {
      await admin(db => deleteDoc(doc(db, `days/${today}`)));
      return seedRawEvent(nextEventId());
    }, 'DAY_NOT_READY');
    // 11. Day without menu
    await runPreconditionReject(async today => {
      await admin(db => updateDoc(doc(db, `days/${today}`), { menu: null }));
      return seedRawEvent(nextEventId());
    }, 'DAY_NOT_READY');
    // 12. Day closed
    await runPreconditionReject(async today => {
      await admin(db => updateDoc(doc(db, `days/${today}`), { status: 'closed' }));
      return seedRawEvent(nextEventId());
    }, 'DAY_CLOSED');
    // 13. Student opening date in the future
    await runPreconditionReject(async () => {
      await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { studentId: STUDENT_FUTURE_OPENING }));
      return seedRawEvent(nextEventId());
    }, 'DAY_NOT_READY');

    // Pause-point tests: mutate binding/device AFTER claim and BEFORE final reread -> MUST NOT call createOrder, never rejected!
    const postClaimMutations: Array<{ name: string; mutate: () => Promise<void> }> = [
      {
        name: 'revoke binding',
        mutate: () => admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'revoked', studentId: null, bindingRevision: 3 })),
      },
      {
        name: 'rebind to another student',
        mutate: () => admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { studentId: STUDENT_ACTIVE_2, bindingRevision: 3 })),
      },
      {
        name: 'update face revision',
        mutate: () => admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { faceRevision: 2, bindingRevision: 3, state: 'pending', studentId: null, decisionLeaseEpoch: null, decidedAt: null })),
      },
      {
        name: 'deactivate device',
        mutate: () => admin(db => updateDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), { active: false })),
      },
    ];

    for (const scenario of postClaimMutations) {
      await env.clearFirestore();
      await seedStandardEnvironment();
      const sDb = staffDb(STAFF_A);
      let createCalls = 0;
      const consumer = createActiveConsumer(sDb, {
        scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
        currentUser: () => fakeGoogleUser(STAFF_A),
        pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock),
        hooks: {
          afterClaimBeforeFinalCheck: async () => {
            await scenario.mutate();
          },
          wrapCreateOrder: async (call, input) => {
            createCalls += 1;
            return call(input);
          },
        },
      });
      await consumer.sendHeartbeat();
      const ev = await createDeviceEvent(nextEventId());
      const outcome = await consumer.processEvent(ev);
      expect(createCalls, scenario.name).toBe(0);
      expect(outcome.status, scenario.name).toBe('uncertain');
      const stored = await readAdminEvent(ev.eventId);
      expect(stored.state, scenario.name).toBe('uncertain');
      expect(stored.claim, scenario.name).not.toBeNull();
    }

    // Pause-point BEFORE claim: mutate after prechecks -> Rules rejects claim, createOrder never called
    await env.clearFirestore();
    await seedStandardEnvironment();
    const sDbPre = staffDb(STAFF_A);
    let preClaimCalls = 0;
    const preClaimConsumer = createActiveConsumer(sDbPre, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDbPre, directStorageWithTestLock),
      hooks: {
        afterPrechecksBeforeClaim: async () => {
          await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), { state: 'revoked', studentId: null, bindingRevision: 3 }));
        },
        wrapCreateOrder: async (call, input) => {
          preClaimCalls += 1;
          return call(input);
        },
      },
    });
    await preClaimConsumer.sendHeartbeat();
    const preEv = await createDeviceEvent(nextEventId());
    const preOutcome = await preClaimConsumer.processEvent(preEv);
    expect(preClaimCalls).toBe(0);
    expect(preOutcome.status).toBe('deferred');
    expect((await readAdminEvent(preEv.eventId)).claim).toBeNull();

    // Residual window (Spec §3.5 step 5): mutation happens AFTER createOrder is already in-flight ->
    // non-atomic revocation residual window may still commit and reconcile to accepted via claim fingerprint.
    await env.clearFirestore();
    await seedStandardEnvironment();
    const sDbInFlight = staffDb(STAFF_A);
    const inFlightConsumer = createActiveConsumer(sDbInFlight, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDbInFlight, directStorageWithTestLock),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          const orderPromise = call(input);
          await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
            state: 'revoked',
            studentId: null,
            bindingRevision: 3,
          }));
          return orderPromise;
        },
      },
    });
    await inFlightConsumer.sendHeartbeat();
    const inFlightEv = await createDeviceEvent(nextEventId());
    const inFlightOutcome = await inFlightConsumer.processEvent(inFlightEv);
    expect(inFlightOutcome.status).toBe('accepted');
    expect((await readAdminEvent(inFlightEv.eventId)).state).toBe('accepted');
  }, 60_000);

  it('Case 6: Spec v3 D1 allows one active bento per bound face on a shared account, counts counter bentos, allows after void/cancel, and ignores other meals or payments', async () => {
    const { today } = await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };
    const orderRepo = createCloudOrderRepository(sDb, opts);
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
    });
    await consumer.sendHeartbeat();

    // Bind ENROLLMENT_B also to STUDENT_ACTIVE_1 (shared account: 2 bound faces)
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_B,
      deviceUid: DEVICE_A.uid,
      label: '合成共用臉乙',
      codeHint: '001-B',
      studentCode: '999',
      requestedAt: Timestamp.now(),
      faceRevision: 1,
      bindingRevision: 2,
      state: 'bound',
      decisionLeaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_1,
      decidedAt: Timestamp.now(),
    }));

    // 1. ENROLLMENT_A orders (0 < 2 bound faces) -> accepted
    const ev1 = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    const out1 = await consumer.processEvent(ev1);
    expect(out1.status).toBe('accepted');
    const firstTxId = out1.status === 'accepted' ? out1.transactionId : '';

    // 2. Shared account ENROLLMENT_B orders (1 < 2 bound faces) -> accepted
    const ev2 = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_B });
    const out2 = await consumer.processEvent(ev2);
    expect(out2.status).toBe('accepted');

    // 3. Third bento attempt on shared account (2 >= 2 bound faces) -> ALREADY_ORDERED (no claim)
    const ev3 = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    const out3 = await consumer.processEvent(ev3);
    expect(out3).toEqual({ status: 'rejected', eventId: ev3.eventId, code: 'ALREADY_ORDERED', wroteResult: true });
    expect((await readAdminEvent(ev3.eventId)).claim).toBeNull();

    // 4. Counter voids/cancels first bento order (active bentos 2 -> 1 < 2) -> face can order again!
    const voidRes = await orderRepo.mutateTransaction({
      commandId: nextUuid('d1111111'),
      leaseEpoch: EPOCH,
      transactionId: firstTxId,
      studentId: STUDENT_ACTIVE_1,
      dayId: today,
      expectedTransactionRevision: 1,
      expectedStudentRevision: 3,
      expectedDayRevision: 3,
      kind: 'VoidTransaction',
      payload: { reason: '合成取消測試' },
    });
    expect(voidRes.ok).toBe(true);

    const ev4 = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    expect((await consumer.processEvent(ev4)).status).toBe('accepted');

    // 5. Other meal + payment on STUDENT_ACTIVE_2 do NOT count as bentos, while a counter bento DOES count
    const otherRes = await orderRepo.createOrder({
      commandId: nextUuid('d2222222'),
      transactionId: nextUuid('d3333333'),
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_2,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 5,
      mealKind: 'other',
      mealPrice: 60,
      paidAmount: 0,
      menuRevision: null,
      otherItemName: '合成湯品',
      note: '',
    });
    expect(otherRes.ok).toBe(true);

    const payRes = await orderRepo.createPayment({
      commandId: nextUuid('d4444444'),
      transactionId: nextUuid('d5555555'),
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_2,
      dayId: today,
      expectedStudentRevision: 2,
      expectedDayRevision: 6,
      paidAmount: 100,
      note: '',
    });
    expect(payRes.ok).toBe(true);

    const counterBentoRes = await orderRepo.createOrder({
      commandId: nextUuid('d6666666'),
      transactionId: nextUuid('d7777777'),
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_2,
      dayId: today,
      expectedStudentRevision: 3,
      expectedDayRevision: 7,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: '櫃台先點一份',
    });
    expect(counterBentoRes.ok).toBe(true);

    const enrollmentS2A = nextUuid('e2222222');
    const enrollmentS2B = nextUuid('e2222223');
    await admin(async db => {
      for (const [id, label] of [[enrollmentS2A, '合成學生乙臉甲'], [enrollmentS2B, '合成學生乙臉乙']] as const) {
        await setDoc(doc(db, `faceBindings/${id}`), {
          schemaVersion: 1,
          enrollmentId: id,
          deviceUid: DEVICE_A.uid,
          label,
          codeHint: '002',
          requestedAt: Timestamp.now(),
          faceRevision: 1,
          bindingRevision: 2,
          state: 'bound',
          decisionLeaseEpoch: EPOCH,
          studentId: STUDENT_ACTIVE_2,
          decidedAt: Timestamp.now(),
        });
      }
    });

    // 1 counter bento + 2 bound faces -> 1 face order accepted (1 < 2), next face order rejected (2 >= 2)
    const ev5 = await createDeviceEvent(nextEventId(), { enrollmentId: enrollmentS2A });
    expect((await consumer.processEvent(ev5)).status).toBe('accepted');

    const ev6 = await createDeviceEvent(nextEventId(), { enrollmentId: enrollmentS2B });
    expect(await consumer.processEvent(ev6)).toEqual({
      status: 'rejected',
      eventId: ev6.eventId,
      code: 'ALREADY_ORDERED',
      wroteResult: true,
    });
  });

  it('Case 7: counter vs consumer race leaves exactly one order (ALREADY_ORDERED before claim; uncertain after claim conflict without retry)', async () => {
    const { today } = await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };
    const orderRepo = createCloudOrderRepository(sDb, opts);

    // Part A: Counter orders AFTER consumer claims and BEFORE consumer calls createOrder -> REVISION_CONFLICT -> uncertain, NO retry!
    let createOrderCalls = 0;
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        afterClaimBeforeFinalCheck: async () => {
          const counterRes = await orderRepo.createOrder({
            commandId: nextUuid('e3333333'),
            transactionId: nextUuid('e4444444'),
            leaseEpoch: EPOCH,
            studentId: STUDENT_ACTIVE_1,
            dayId: today,
            expectedStudentRevision: 1,
            expectedDayRevision: 1,
            mealKind: 'bento',
            mealPrice: 100,
            paidAmount: 0,
            menuRevision: 1,
            otherItemName: null,
            note: '櫃台搶先訂餐',
          });
          expect(counterRes.ok).toBe(true);
        },
        wrapCreateOrder: async (call, input) => {
          createOrderCalls += 1;
          return call(input);
        },
      },
    });
    await consumer.sendHeartbeat();

    const evRace = await createDeviceEvent(nextEventId());
    const raceOutcome = await consumer.processEvent(evRace);
    expect(createOrderCalls).toBe(1);
    expect(raceOutcome).toEqual({ status: 'uncertain', eventId: evRace.eventId, wroteResult: true });
    expect((await readAdminEvent(evRace.eventId)).state).toBe('uncertain');

    // Only ONE bento transaction exists (the counter's order)
    const txSnap = await admin(db => getDocs(query(
      collection(db, 'transactions'),
      where('studentId', '==', STUDENT_ACTIVE_1),
      where('businessDate', '==', today),
    )));
    expect(txSnap.size).toBe(1);
    expect(txSnap.docs[0]!.data().note).toBe('櫃台搶先訂餐');

    // Part B: Subsequent event sees the counter order in precheck -> ALREADY_ORDERED (no claim!)
    const plainConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
    });
    await plainConsumer.sendHeartbeat();
    const evAfter = await createDeviceEvent(nextEventId());
    const afterOutcome = await plainConsumer.processEvent(evAfter);
    expect(afterOutcome).toEqual({ status: 'rejected', eventId: evAfter.eventId, code: 'ALREADY_ORDERED', wroteResult: true });
    expect((await readAdminEvent(evAfter.eventId)).claim).toBeNull();
  });

  it('Case 8: >15s cannot claim, EXPIRED vs claim are mutually exclusive in both orders, and paused commit -> uncertain -> accepted never produces EXPIRED + charge', async () => {
    await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };

    const mono = 10_000;
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      monotonicNow: () => mono,
    });
    await consumer.sendHeartbeat();

    // 1. Event >15s old cannot claim; writes EXPIRED
    const oldEventId = nextEventId();
    const oldEvent = await seedRawEvent(oldEventId, {
      createdAt: Timestamp.fromMillis(Date.now() - 20_000),
    });
    const oldIds = await faceCommandIds(oldEventId);
    const oldFp = await computeFaceStudentFingerprint(oldEventId, STUDENT_ACTIVE_1);
    await expect(claimOrderEvent(sDb, {
      eventId: oldEventId,
      commandId: oldIds.commandId,
      transactionId: oldIds.transactionId,
      studentFingerprint: oldFp,
      bindingRevision: 2,
      datasetId: DATASET_ID,
      leaseEpoch: EPOCH,
    }, { currentUser: () => fakeGoogleUser(STAFF_A) })).rejects.toBeInstanceOf(FaceBridgeRepositoryError);

    expect(await consumer.processEvent(oldEvent)).toEqual({
      status: 'rejected',
      eventId: oldEventId,
      code: 'EXPIRED',
      wroteResult: true,
    });
    expect((await readAdminEvent(oldEventId)).state).toBe('rejected');

    // 2a. Order 1: EXPIRED wins first -> stale consumer trying to claim gets already-final
    const staleClaimResult = await claimOrderEvent(sDb, {
      eventId: oldEventId,
      commandId: oldIds.commandId,
      transactionId: oldIds.transactionId,
      studentFingerprint: oldFp,
      bindingRevision: 2,
      datasetId: DATASET_ID,
      leaseEpoch: EPOCH,
    }, { currentUser: () => fakeGoogleUser(STAFF_A) });
    expect(staleClaimResult.status).toBe('already-final');

    // 2b. Order 2: Claim wins first -> EXPIRED write is blocked (conflict-claimed) and event is NEVER rejected!
    const claimedEventId = nextEventId();
    const freshEv = await createDeviceEvent(claimedEventId);
    const pausedOrderStarted = createDeferred<void>();
    const releasePausedOrder = createDeferred<void>();

    const runner1 = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      monotonicNow: () => mono,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          pausedOrderStarted.resolve();
          await releasePausedOrder.promise;
          return call(input);
        },
      },
    });
    await runner1.sendHeartbeat();
    const p1 = runner1.processEvent(freshEv);
    await pausedOrderStarted.promise;

    // Attempt to write EXPIRED on the claimed event -> blocked!
    const expWrite = await writeEventResult(sDb, {
      eventId: claimedEventId,
      leaseEpoch: EPOCH,
      state: 'rejected',
      code: 'EXPIRED',
      commandId: null,
      transactionId: null,
    }, { currentUser: () => fakeGoogleUser(STAFF_A) });
    expect(expWrite.status).toBe('conflict-claimed');

    // 3. Another same-UID/epoch runner past settle window (25s) sees claim with no receipt -> writes uncertain (NOT EXPIRED!)
    const claimedNow = await readAdminEvent(claimedEventId);
    const settleMono = mono + FACE_EVENT_SETTLE_MS + 1_000;
    const runner2 = createActiveConsumer(staffDb(STAFF_A), {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(staffDb(STAFF_A), directStorageWithTestLock),
      monotonicNow: () => settleMono,
      initialClockAnchor: {
        serverHeartbeatAtMs: claimedNow.claim!.claimedAtMs,
        monotonicBeforeRequestMs: mono,
        leaseEpoch: EPOCH,
      },
    });
    const runner2Uncertain = await runner2.processEvent(claimedNow);
    expect(runner2Uncertain).toEqual({ status: 'uncertain', eventId: claimedEventId, wroteResult: true });
    expect((await readAdminEvent(claimedEventId)).state).toBe('uncertain');

    // 4. Release paused commit -> lands on server -> next pass upgrades uncertain -> accepted!
    releasePausedOrder.resolve();
    const runner1Finished = await p1;
    expect(runner1Finished.status).toBe('accepted');

    const finalEv = await readAdminEvent(claimedEventId);
    expect(finalEv.state).toBe('accepted');
    expect(finalEv.result?.code).toBe('ORDERED');
  });

  it('Case 9: failure injection — committed with lost response reconciles to accepted; failed with no receipt stays uncertain across restart; core never clears journal', async () => {
    await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const journal = createCloudPendingJournal(sDb, directStorageWithTestLock);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: journal };

    // Part A: Commit succeeds on server, then receipt confirmation read fails (lost response -> UNKNOWN_RESULT)
    const eventIdLostResp = nextEventId();
    const lostIds = await faceCommandIds(eventIdLostResp);
    let lostRespFailRemaining = 2; // fail commitCommand's post-commit confirmation AND consumer's immediate readCommand
    firestoreHooks.getDocFromServer.mockImplementation(async (...args) => {
      const ref = args[0] as { path?: string };
      if (ref?.path === `commands/${lostIds.commandId}` && lostRespFailRemaining > 0) {
        // Only fail AFTER the command doc actually exists (i.e., after transaction committed!)
        const actualSnap = await firestoreHooks.realGetDocFromServer(...(args as Parameters<ServerGetDoc>));
        if (actualSnap.exists()) {
          lostRespFailRemaining -= 1;
          throw Object.assign(new Error('synthetic lost response after commit'), { code: 'unavailable' });
        }
        return actualSnap;
      }
      return firestoreHooks.realGetDocFromServer(...(args as Parameters<ServerGetDoc>));
    });

    const consumer1 = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
    });
    await consumer1.sendHeartbeat();
    const ev1 = await createDeviceEvent(eventIdLostResp);
    const out1 = await consumer1.processEvent(ev1);
    expect(out1.status).toBe('deferred');

    // Journal record must still exist (consumer core does NOT clear journal!)
    const journalAfterLost = await journal.readPage(0);
    expect(journalAfterLost.records.some(r => r.commandId === lostIds.commandId)).toBe(true);

    // Restore normal reads and restart consumer -> promotes to accepted WITHOUT calling createOrder again, still doesn't clear journal
    firestoreHooks.getDocFromServer.mockImplementation((...args) => firestoreHooks.realGetDocFromServer(...(args as Parameters<ServerGetDoc>)));
    let replayCreateOrderCalls = 0;
    const consumer1Restart = createActiveConsumer(staffDb(STAFF_A), {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          replayCreateOrderCalls += 1;
          return call(input);
        },
      },
    });
    await consumer1Restart.sendHeartbeat();
    const reconciled = await consumer1Restart.processEvent(await readAdminEvent(eventIdLostResp));
    expect(replayCreateOrderCalls).toBe(0);
    expect(reconciled.status).toBe('accepted');
    const journalAfterReconcile = await journal.readPage(0);
    expect(journalAfterReconcile.records.some(r => r.commandId === lostIds.commandId)).toBe(true);

    // Part B: createOrder transaction fails with unavailable (no receipt on server) -> uncertain past settle window, restart never re-dispatches
    await env.clearFirestore();
    window.localStorage.clear();
    await seedStandardEnvironment();
    const sDb2 = staffDb(STAFF_A);
    const journal2 = createCloudPendingJournal(sDb2, directStorageWithTestLock);
    const eventIdNoReceipt = nextEventId();
    const noReceiptIds = await faceCommandIds(eventIdNoReceipt);

    let failCreateOrderTx = false;
    firestoreHooks.runTransaction.mockImplementation(async (...args) => {
      if (failCreateOrderTx) {
        failCreateOrderTx = false;
        throw Object.assign(new Error('synthetic network failure during commitCommand'), { code: 'unavailable' });
      }
      return firestoreHooks.realRunTransaction(...(args as Parameters<RunTx>));
    });

    let mono = 5_000;
    const consumer2 = createActiveConsumer(sDb2, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal2,
      monotonicNow: () => mono,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          failCreateOrderTx = true;
          return call(input);
        },
      },
    });
    await consumer2.sendHeartbeat();
    const ev2 = await createDeviceEvent(eventIdNoReceipt);
    const out2 = await consumer2.processEvent(ev2);
    expect(out2.status).toBe('waiting-settle');

    // Journal record kept intact by core
    const journal2After = await journal2.readPage(0);
    expect(journal2After.records.some(r => r.commandId === noReceiptIds.commandId)).toBe(true);

    // Past settle window -> uncertain; restart never re-dispatches
    const claimedEv2 = await readAdminEvent(eventIdNoReceipt);
    mono += FACE_EVENT_SETTLE_MS + 1_000;
    let restart2Calls = 0;
    const consumer2Restart = createActiveConsumer(staffDb(STAFF_A), {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal2,
      monotonicNow: () => mono,
      initialClockAnchor: {
        serverHeartbeatAtMs: claimedEv2.claim!.claimedAtMs,
        monotonicBeforeRequestMs: 5_000,
        leaseEpoch: EPOCH,
      },
      hooks: {
        wrapCreateOrder: async (call, input) => {
          restart2Calls += 1;
          return call(input);
        },
      },
    });
    expect(await consumer2Restart.processEvent(claimedEv2)).toEqual({
      status: 'uncertain',
      eventId: eventIdNoReceipt,
      wroteResult: true,
    });
    expect(restart2Calls).toBe(0);
    // Second call on uncertain still does not re-dispatch
    expect(await consumer2Restart.processEvent(await readAdminEvent(eventIdNoReceipt))).toEqual({
      status: 'uncertain',
      eventId: eventIdNoReceipt,
      wroteResult: false,
    });
    expect(restart2Calls).toBe(0);
  });

  it('Case 10: stop, lease loss, dataset switch, read failure, and offline non-queueing never dispatch or falsely mark rejected', async () => {
    await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };

    // 1. Stopped consumer never dispatches or writes
    let calls = 0;
    const stoppedConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: { wrapCreateOrder: async (c, i) => { calls += 1; return c(i); } },
    });
    await stoppedConsumer.sendHeartbeat();
    stoppedConsumer.stop();
    const evStopped = await createDeviceEvent(nextEventId());
    expect((await stoppedConsumer.processEvent(evStopped)).status).toBe('skipped-guard');
    expect(calls).toBe(0);
    expect((await readAdminEvent(evStopped.eventId)).claim).toBeNull();

    // 2. Failed readCommand is never treated as "not charged" (no dispatch, no rejected/uncertain)
    const failingReadConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        wrapReadCommand: async () => {
          throw Object.assign(new Error('synthetic readCommand outage'), { code: 'unavailable' });
        },
        wrapCreateOrder: async (c, i) => { calls += 1; return c(i); },
      },
    });
    await failingReadConsumer.sendHeartbeat();
    const failReadOut = await failingReadConsumer.processEvent(evStopped);
    expect(failReadOut.status).toBe('deferred');
    expect(calls).toBe(0);
    expect((await readAdminEvent(evStopped.eventId)).state).toBe('pending');

    // 3. Dataset switch before final check blocks createOrder and blocks cross-dataset reconciliation
    const evDataset = await createDeviceEvent(nextEventId());
    const datasetConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        afterClaimBeforeFinalCheck: async () => {
          await admin(db => updateDoc(doc(db, 'system/dataHead'), { datasetId: 'dataset-B' }));
        },
        wrapCreateOrder: async (c, i) => { calls += 1; return c(i); },
      },
    });
    await datasetConsumer.sendHeartbeat();
    const dsOutcome = await datasetConsumer.processEvent(evDataset);
    expect(calls).toBe(0);
    expect(dsOutcome.status).toBe('deferred');
    await admin(db => updateDoc(doc(db, 'system/dataHead'), { datasetId: DATASET_ID }));

    // 3b. In-flight lease loss through real processEvent at afterClaimBeforeFinalCheck:
    // (a) Same UID (STAFF_A) advances to newer epoch -> no createOrder, no new ledger tx, no terminal rejected!
    const evLeaseSameUid = await createDeviceEvent(nextEventId());
    const leaseSameUidConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        afterClaimBeforeFinalCheck: async () => {
          await admin(db => updateDoc(doc(db, 'system/accessLease'), {
            holderUid: STAFF_A.uid,
            epoch: EPOCH + 1,
            updatedAt: Timestamp.now(),
          }));
        },
        wrapCreateOrder: async (c, i) => { calls += 1; return c(i); },
      },
    });
    await leaseSameUidConsumer.sendHeartbeat();
    const leaseSameUidOutcome = await leaseSameUidConsumer.processEvent(evLeaseSameUid);
    expect(leaseSameUidOutcome).toEqual({
      status: 'deferred',
      eventId: evLeaseSameUid.eventId,
      reason: 'FINAL_CHECK_READ_FAILED',
      errorCode: 'LEASE_LOST',
    });
    expect(calls).toBe(0);
    const sameUidStored = await readAdminEvent(evLeaseSameUid.eventId);
    expect(sameUidStored.claim).not.toBeNull();
    expect(sameUidStored.state).toBe('pending');
    expect((await admin(db => getDocs(collection(db, 'transactions')))).size).toBe(0);

    // (b) Different holder (STAFF_B) takes over at epoch + 2 -> no createOrder, no new ledger tx, no terminal rejected!
    const evLeaseDiffHolder = await createDeviceEvent(nextEventId());
    const leaseDiffHolderConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH + 1, datasetId: DATASET_ID },
      ...opts,
      hooks: {
        afterClaimBeforeFinalCheck: async () => {
          await admin(db => updateDoc(doc(db, 'system/accessLease'), {
            holderUid: STAFF_B.uid,
            epoch: EPOCH + 2,
            updatedAt: Timestamp.now(),
          }));
        },
        wrapCreateOrder: async (c, i) => { calls += 1; return c(i); },
      },
    });
    await leaseDiffHolderConsumer.sendHeartbeat();
    const leaseDiffHolderOutcome = await leaseDiffHolderConsumer.processEvent(evLeaseDiffHolder);
    expect(leaseDiffHolderOutcome).toEqual({
      status: 'deferred',
      eventId: evLeaseDiffHolder.eventId,
      reason: 'FINAL_CHECK_READ_FAILED',
      errorCode: 'LEASE_LOST',
    });
    expect(calls).toBe(0);
    const diffHolderStored = await readAdminEvent(evLeaseDiffHolder.eventId);
    expect(diffHolderStored.claim).not.toBeNull();
    expect(diffHolderStored.state).toBe('pending');
    expect((await admin(db => getDocs(collection(db, 'transactions')))).size).toBe(0);

    // Restore STAFF_A lease at EPOCH for the offline non-queueing check below
    await admin(db => updateDoc(doc(db, 'system/accessLease'), {
      holderUid: STAFF_A.uid,
      epoch: EPOCH,
      updatedAt: Timestamp.now(),
    }));
    await writeHeartbeat(sDb, EPOCH, { currentUser: () => fakeGoogleUser(STAFF_A) });

    // 4. Online-only / no offline queueing on writeHeartbeat, claimOrderEvent, writeEventResult
    const stationBeforeOffline = (await admin(db => getDoc(doc(db, 'faceStation/current')))).data();
    const heartbeatBeforeOfflineMs = (stationBeforeOffline?.heartbeatAt as Timestamp).toMillis();
    const evOffline = await createDeviceEvent(nextEventId());
    const offlineIds = await faceCommandIds(evOffline.eventId);
    const offlineFp = await computeFaceStudentFingerprint(evOffline.eventId, STUDENT_ACTIVE_1);

    const expectOfflineImmediately = async (fn: () => Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          expect(fn()).rejects.toMatchObject({ code: 'OFFLINE' }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Bridge write hung/queued while offline')), 3_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    await disableNetwork(sDb);
    try {
      await expectOfflineImmediately(() => writeHeartbeat(sDb, EPOCH, { currentUser: () => fakeGoogleUser(STAFF_A) }));
      await expectOfflineImmediately(() => claimOrderEvent(sDb, {
        eventId: evOffline.eventId,
        commandId: offlineIds.commandId,
        transactionId: offlineIds.transactionId,
        studentFingerprint: offlineFp,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
      }, { currentUser: () => fakeGoogleUser(STAFF_A) }));
      await expectOfflineImmediately(() => writeEventResult(sDb, {
        eventId: evOffline.eventId,
        leaseEpoch: EPOCH,
        state: 'rejected',
        code: 'BINDING_NOT_BOUND',
        commandId: null,
        transactionId: null,
      }, { currentUser: () => fakeGoogleUser(STAFF_A) }));
    } finally {
      await enableNetwork(sDb);
    }

    await new Promise(resolve => setTimeout(resolve, 400));
    const afterReconnect = await readAdminEvent(evOffline.eventId);
    expect(afterReconnect.claim).toBeNull();
    expect(afterReconnect.state).toBe('pending');
    const stationAfterReconnect = (await admin(db => getDoc(doc(db, 'faceStation/current')))).data();
    expect((stationAfterReconnect?.heartbeatAt as Timestamp).toMillis()).toBe(heartbeatBeforeOfflineMs);
  }, 30_000);

  it('Case 11: measures read/write bounds via firestoreMeter and proves bounded pending pagination, alternating sweep cursors, and server-only subscription', async () => {
    await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock),
    });

    // 1. Measure sendHeartbeat: 2 billed reads (online-only getDocFromServer preflight + post-write server read-back),
    // 1 billed write (single-attempt tx.set); dependent Rules reads accounted separately (2 reads: commandHolder).
    const hbMeasured = await meter.measure(() => consumer.sendHeartbeat(), sDb);
    expect(hbMeasured.report.billedWrites).toBe(1);
    expect(hbMeasured.report.billedReads).toBe(2);

    // 2. Measure happy-path processEvent (total & consumer-only reads/writes)
    const happyEvent = await createDeviceEvent(nextEventId());
    let createOrderReads = 0;
    let createOrderWrites = 0;
    const meteredConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock),
      initialClockAnchor: consumer.getClockAnchor(),
      hooks: {
        wrapCreateOrder: async (call, input) => {
          // Track reads/writes attributable to createOrder separately via sub-measurement delta
          const beforeReport = meter.stop();
          const orderSub = await meter.measure(() => call(input), sDb);
          createOrderReads = orderSub.report.billedReads;
          createOrderWrites = orderSub.report.billedWrites;
          meter.start(sDb);
          // Carry prior counts via closure variables below
          priorReads = beforeReport.billedReads;
          priorWrites = beforeReport.billedWrites;
          return orderSub.result;
        },
      },
    });
    let priorReads = 0;
    let priorWrites = 0;
    const postMeasured = await meter.measure(() => meteredConsumer.processEvent(happyEvent), sDb);
    expect(postMeasured.result.status).toBe('accepted');

    const consumerOverheadReads = priorReads + postMeasured.report.billedReads;
    const consumerOverheadWrites = priorWrites + postMeasured.report.billedWrites;
    // Calibrated regression bounds from firestoreMeter on 0 matching student daily orders and 1 bound face (Plan §P3 Case 11 / Spec §3.10 v3):
    // - Consumer overhead (excluding createOrder):
    //   * Pre-createOrder = 15 billed reads (readCommand[1] + binding[1] + device[1] + dataHead[1] + day[1] + student[1]
    //     + readStudentDayOrders query[max(1, matchedDocs), cap 51; 1 at 0 prior orders]
    //     + readStudentBindings query[max(1, matchedDocs), cap 101; 1 at 1 bound face] + claimOrderEvent preflight+tx.get[2]
    //     + final parallel device[1]+binding[1]+getPendingRecoveryContext[3]) and 1 bridge write (claim).
    //   * Post-createOrder = 6 billed reads (readCommand[1] + reconcile getPendingRecoveryContext[3]
    //     + writeEventResult preflight+tx.get[2]) and 1 bridge write (accepted result).
    //   * Total consumer overhead at 0 prior orders & 1 bound face = 21 reads, 2 bridge writes (with +0..+50 additional
    //     order query reads and +0..+100 additional binding query reads up to probe caps 51 / 101).
    // - Ledger createOrder (existing commitCommand path, measured separately): 17 billed reads
    //   (preflight recoveryCtx[3] + tx.get[7] + post-commit confirmPendingBatch[7]), 5 billed writes.
    // - Dependent Rules reads (accounted separately per Spec §3.4, not metered by client SDK):
    //   heartbeat 2 + claim 6 + result 3 (+ existing CreateOrder 19/20 budget untouched).
    expect(priorReads).toBe(15);
    expect(postMeasured.report.billedReads).toBe(6);
    expect(consumerOverheadReads).toBe(21);
    expect(consumerOverheadWrites).toBe(2);
    expect(createOrderWrites).toBe(5);
    expect(createOrderReads).toBe(17);

    // 3. Bounded pending pagination (>20 events -> page 1 of 20, page 2 of 5, no starvation!)
    await env.clearFirestore();
    await seedStandardEnvironment();
    const sDbPage = staffDb(STAFF_A);
    const pageConsumer = createActiveConsumer(sDbPage, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDbPage, directStorageWithTestLock),
    });
    await pageConsumer.sendHeartbeat();

    const baseCreatedMs = Date.now() - 30_000; // All expired so drainPendingPage rejects cleanly without needing 25 students
    const totalPending = FACE_LIVE_PENDING_LIMIT + 5; // 25
    const seededIds: string[] = [];
    await admin(async db => {
      for (let i = 0; i < totalPending; i += 1) {
        const eid = nextEventId();
        seededIds.push(eid);
        await setDoc(doc(db, `faceOrderEvents/${eid}`), {
          schemaVersion: 1,
          eventId: eid,
          deviceUid: DEVICE_A.uid,
          enrollmentId: ENROLLMENT_A,
          faceRevision: 1,
          bindingRevision: 2,
          action: 'order',
          createdAt: Timestamp.fromMillis(baseCreatedMs + i * 10),
          state: 'pending',
          claim: null,
          result: null,
        });
      }
    });

    const page1 = await pageConsumer.drainPendingPage({ createdAfterMs: baseCreatedMs - 1000 });
    expect(page1.processed).toHaveLength(FACE_LIVE_PENDING_LIMIT);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await pageConsumer.drainPendingPage({
      createdAfterMs: baseCreatedMs - 1000,
      cursor: page1.nextCursor,
    });
    expect(page2.processed).toHaveLength(5);
    expect(page2.hasMore).toBe(false);

    // 4. Bounded alternating historical sweep (limit 5 per step, alternating pending <-> uncertain, cursor wraps around)
    await env.clearFirestore();
    await seedStandardEnvironment();
    const sDbSweep = staffDb(STAFF_A);
    const sweepConsumer = createActiveConsumer(sDbSweep, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDbSweep, directStorageWithTestLock),
    });
    await sweepConsumer.sendHeartbeat();

    const sweepBaseMs = Date.now() - 30_000;
    await admin(async db => {
      // Seed 7 old pending events (missing binding -> rejected, or keep 7 uncertain + 7 pending)
      for (let i = 0; i < FACE_SWEEP_PAGE_LIMIT + 2; i += 1) {
        const pId = nextEventId();
        await setDoc(doc(db, `faceOrderEvents/${pId}`), {
          schemaVersion: 1,
          eventId: pId,
          deviceUid: DEVICE_A.uid,
          enrollmentId: ENROLLMENT_A,
          faceRevision: 1,
          bindingRevision: 2,
          action: 'order',
          createdAt: Timestamp.fromMillis(sweepBaseMs + i * 10),
          state: 'pending',
          claim: null,
          result: null,
        });

        const uId = nextEventId();
        const uIds = await faceCommandIds(uId);
        const uFp = await computeFaceStudentFingerprint(uId, STUDENT_ACTIVE_1);
        await setDoc(doc(db, `faceOrderEvents/${uId}`), {
          schemaVersion: 1,
          eventId: uId,
          deviceUid: DEVICE_A.uid,
          enrollmentId: ENROLLMENT_A,
          faceRevision: 1,
          bindingRevision: 2,
          action: 'order',
          createdAt: Timestamp.fromMillis(sweepBaseMs + i * 10),
          state: 'uncertain',
          claim: {
            commandId: uIds.commandId,
            transactionId: uIds.transactionId,
            studentFingerprint: uFp,
            bindingRevision: 2,
            datasetId: DATASET_ID,
            leaseEpoch: EPOCH,
            claimedAt: Timestamp.fromMillis(sweepBaseMs + i * 10),
          },
          result: {
            code: 'OUTCOME_UNKNOWN',
            commandId: null,
            transactionId: null,
            leaseEpoch: EPOCH,
            handledAt: Timestamp.fromMillis(sweepBaseMs + i * 10 + 26_000),
          },
        });
      }
    });

    const step1 = await meter.measure(() => sweepConsumer.runSweepStep(), sDbSweep);
    expect(step1.result.status).toBe('completed');
    if (step1.result.status === 'completed') {
      expect(step1.result.state).toBe('pending');
      expect(step1.result.fetched).toBe(FACE_SWEEP_PAGE_LIMIT);
      expect(step1.result.hasMore).toBe(true);
    }

    const step2 = await meter.measure(() => sweepConsumer.runSweepStep(), sDbSweep);
    expect(step2.result.status).toBe('completed');
    if (step2.result.status === 'completed') {
      expect(step2.result.state).toBe('uncertain');
      expect(step2.result.fetched).toBe(FACE_SWEEP_PAGE_LIMIT);
      expect(step2.result.hasMore).toBe(true);
    }
    // Uncertain sweep page of 5 events: 1 query returning 5 docs (5 reads) + 5 readCommand reads = 10 billed reads, 0 writes.
    expect(step2.report.billedReads).toBe(10);
    expect(step2.report.billedWrites).toBe(0);

    const step3 = await sweepConsumer.runSweepStep();
    expect(step3.status).toBe('completed');
    if (step3.status === 'completed') {
      expect(step3.state).toBe('pending');
      expect(step3.fetched).toBe(2);
      expect(step3.hasMore).toBe(false);
    }

    const step4 = await sweepConsumer.runSweepStep();
    expect(step4.status).toBe('completed');
    if (step4.status === 'completed') {
      expect(step4.state).toBe('uncertain');
      expect(step4.fetched).toBe(2);
      expect(step4.hasMore).toBe(false);
    }

    // 5. subscribePendingEvents delivers server-confirmed snapshots only
    const subEventId = nextEventId();
    const gotSubEvent = createDeferred<FaceOrderEventRecord[]>();
    const unsub = subscribePendingEvents(
      sDbSweep,
      { createdAfterMs: Date.now() - 5_000 },
      page => {
        if (page.events.some(e => e.eventId === subEventId)) {
          gotSubEvent.resolve(page.events);
        }
      },
      err => gotSubEvent.reject(err),
      { currentUser: () => fakeGoogleUser(STAFF_A) },
    );
    try {
      await createDeviceEvent(subEventId);
      const received = await gotSubEvent.promise;
      expect(received.some(e => e.eventId === subEventId)).toBe(true);
    } finally {
      unsub();
    }

    // 6. Sweep concurrency guard (at most one sweep running) and QUOTA_EXCEEDED halt
    const sweepPause = createDeferred<void>();
    const sweepEntered = createDeferred<void>();
    const quotaConsumer = createActiveConsumer(sDbSweep, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: createCloudPendingJournal(sDbSweep, directStorageWithTestLock),
      initialClockAnchor: sweepConsumer.getClockAnchor(),
      hooks: {
        wrapReadCommand: async () => {
          sweepEntered.resolve();
          await sweepPause.promise;
          throw Object.assign(new Error('synthetic quota exceeded'), { code: 'resource-exhausted' });
        },
      },
    });
    const firstSweepPromise = quotaConsumer.runSweepStep();
    await sweepEntered.promise;
    expect(await quotaConsumer.runSweepStep()).toEqual({ status: 'already-running' });
    sweepPause.resolve();
    expect(await firstSweepPromise).toEqual({ status: 'quota-halted' });
    expect(quotaConsumer.isQuotaHalted()).toBe(true);
    expect(await quotaConsumer.runSweepStep()).toEqual({ status: 'quota-halted' });
  }, 60_000);

  it('Case 12: cloudBackup export and replay preserve face CreateOrder projections accurately and exclude bridge collections', async () => {
    const today = taipeiToday();
    const now = Timestamp.now();
    await admin(async db => {
      await setDoc(doc(db, `operators/${STAFF_A.uid}`), STAFF_A);
      await setDoc(doc(db, 'system/accessLease'), { holderUid: STAFF_A.uid, epoch: EPOCH, updatedAt: now });
      await setDoc(doc(db, 'system/dataHead'), {
        schemaVersion: 1,
        datasetId: DATASET_ID,
        seq: 0,
        lastCommandId: null,
        maintenance: false,
        goLiveDate: today,
        updatedAt: now,
      });
      await setDoc(doc(db, `faceDevices/${DEVICE_A.uid}`), DEVICE_A);
    });

    const sDb = staffDb(STAFF_A);
    const journal = createCloudPendingJournal(sDb, directStorageWithTestLock);
    const cmdRepo = createCloudCommandRepository(sDb, {
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal,
    });

    // Build genuine ledger history from seq=0 via real commands (CreateStudent, SaveVendor, EnsureDay, SetDayMenu)
    expect((await cmdRepo.commitCommand({
      commandId: nextUuid('f1111111'),
      kind: 'CreateStudent',
      leaseEpoch: EPOCH,
      targets: { studentId: STUDENT_ACTIVE_1 },
      expectedRevisions: { student: 0 },
      payload: {
        studentCode: '001',
        displayName: '合成學生甲',
        aliases: [],
        openingBalance: { amount: 250, asOfDate: today, note: '' },
      },
    })).ok).toBe(true);
    expect((await cmdRepo.commitCommand({
      commandId: nextUuid('f2222222'),
      kind: 'SaveVendor',
      leaseEpoch: EPOCH,
      targets: { vendorId: 'demo-vendor-01' },
      expectedRevisions: { vendor: 0 },
      payload: { vendorId: 'demo-vendor-01', name: '合成便當店', phone: '', note: '', status: 'active', menuItems: [] },
    })).ok).toBe(true);
    expect((await cmdRepo.commitCommand({
      commandId: nextUuid('f3333333'),
      kind: 'EnsureDay',
      leaseEpoch: EPOCH,
      targets: { dayId: today },
      expectedRevisions: { day: 0 },
      payload: { businessDate: today },
    })).ok).toBe(true);
    expect((await cmdRepo.commitCommand({
      commandId: nextUuid('f4444444'),
      kind: 'SetDayMenu',
      leaseEpoch: EPOCH,
      targets: { dayId: today },
      expectedRevisions: { day: 1, headSeq: 3 },
      payload: {
        selectionDate: today,
        itemName: '合成排骨便當',
        price: 100,
        vendorId: 'demo-vendor-01',
        vendorNameSnapshot: '合成便當店',
        inheritedFromDate: null,
      },
    })).ok).toBe(true);

    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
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
      studentId: STUDENT_ACTIVE_1,
      decidedAt: now,
    }));

    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal,
    });
    await consumer.sendHeartbeat();

    const ev = await createDeviceEvent(FIXTURE_EVENT_ID);
    const outcome = await consumer.processEvent(ev);
    expect(outcome.status).toBe('accepted');

    // Run real P14 backup export + encrypt/decrypt + replay on the dataset containing the face CreateOrder
    const backupRepo = createCloudBackupRepository(sDb, { currentUid: () => STAFF_A.uid });
    const exported = await backupRepo.exportRange({
      fromSeq: 0,
      generatedAt: new Date().toISOString(),
    });

    expect(exported.toSeq).toBe(5);
    expect(exported.manifest.records).toHaveLength(5);
    expect(exported.manifest.records[4]).toMatchObject({
      commandId: fixture.uuidV5TestVector.commandId,
      kind: 'CreateOrder',
      seq: 5,
      payload: {
        mealKind: 'bento',
        mealPrice: 100,
        paidAmount: 0,
        note: FACE_ORDER_NOTE,
      },
    });

    const opened = await decryptBackup(
      await encryptBackup(exported.manifest, 'p3-face-backup-roundtrip'),
      'p3-face-backup-roundtrip',
    );
    const replayed = replayBackupProjections(opened.records);
    expect(replayed).toEqual(opened.projectionState);
    expect(replayed[`students/${STUDENT_ACTIVE_1}`]).toMatchObject({ currentBalance: 150 });
    expect(replayed[`transactions/${fixture.uuidV5TestVector.transactionId}`]).toMatchObject({
      note: FACE_ORDER_NOTE,
      sourceDevice: 'pc',
      paidAmount: 0,
      mealPrice: 100,
    });
    // Bridge collections are never included in the ledger backup projection state
    expect(Object.keys(replayed).some(key => key.startsWith('face'))).toBe(false);

    const expectedTotals = {
      activeTransactionCount: 1,
      bentoCount: 1,
      otherMealCount: 0,
      mealTotal: 100,
      retainedReceipts: 0,
      cashierIncome: 0,
      cashierExpense: 0,
      accountRefunds: 0,
    };
    expect(recalculateBackupTotals(replayed)[today]).toEqual(expectedTotals);
  });

  it('Case 13: omitted holdsWebLock and hasBlockingRecovery callbacks fail closed on heartbeat/dispatch while preserving authorized receipt-only reconciliation', async () => {
    const { today } = await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const journal = createCloudPendingJournal(sDb, directStorageWithTestLock);
    const baseOpts = {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal,
    };

    // 1. Omitted holdsWebLock fails closed: refuses sendHeartbeat, refuses processEvent dispatch, refuses runSweepStep
    let omittedLockCalls = 0;
    const consumerNoLock = createFaceOrderConsumer(sDb, {
      ...baseOpts,
      hasBlockingRecovery: () => false,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          omittedLockCalls += 1;
          return call(input);
        },
      },
    });
    await expect(consumerNoLock.sendHeartbeat()).rejects.toMatchObject({ code: 'LEASE_LOST' });
    expect((await admin(db => getDoc(doc(db, 'faceStation/current')))).exists()).toBe(false);

    const evNoLock = await createDeviceEvent(nextEventId());
    expect(await consumerNoLock.processEvent(evNoLock)).toEqual({
      status: 'skipped-guard',
      eventId: evNoLock.eventId,
      reason: 'NO_WEB_LOCK',
    });
    expect(omittedLockCalls).toBe(0);
    expect((await readAdminEvent(evNoLock.eventId)).claim).toBeNull();
    expect(await consumerNoLock.runSweepStep()).toEqual({
      status: 'skipped-guard',
      reason: 'NO_WEB_LOCK',
    });

    // 2. Omitted hasBlockingRecovery (with explicit holdsWebLock: () => true) fails closed on new claim/dispatch,
    //    yet preserves authorized receipt-only reconciliation for already-claimed events.
    let omittedRecoveryCalls = 0;
    const consumerNoRecoveryCallback = createFaceOrderConsumer(sDb, {
      ...baseOpts,
      holdsWebLock: () => true,
      hooks: {
        wrapCreateOrder: async (call, input) => {
          omittedRecoveryCalls += 1;
          return call(input);
        },
      },
    });
    await consumerNoRecoveryCallback.sendHeartbeat();

    const evBlocked = await createDeviceEvent(nextEventId());
    expect(await consumerNoRecoveryCallback.processEvent(evBlocked)).toEqual({
      status: 'skipped-guard',
      eventId: evBlocked.eventId,
      reason: 'BLOCKING_RECOVERY',
    });
    expect(omittedRecoveryCalls).toBe(0);
    expect((await readAdminEvent(evBlocked.eventId)).claim).toBeNull();

    // Seed an already-claimed event whose CreateOrder receipt already exists -> receipt-only reconciliation succeeds!
    const evReconcileId = nextEventId();
    const recIds = await faceCommandIds(evReconcileId);
    const recFp = await computeFaceStudentFingerprint(evReconcileId, STUDENT_ACTIVE_1);
    const orderRepo = createCloudOrderRepository(sDb, {
      currentUser: () => fakeGoogleUser(STAFF_A),
      pendingJournal: journal,
    });
    expect((await orderRepo.createOrder({
      commandId: recIds.commandId,
      transactionId: recIds.transactionId,
      leaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_1,
      dayId: today,
      expectedStudentRevision: 1,
      expectedDayRevision: 1,
      mealKind: 'bento',
      mealPrice: 100,
      paidAmount: 0,
      menuRevision: 1,
      otherItemName: null,
      note: FACE_ORDER_NOTE,
    })).ok).toBe(true);
    const claimedWithReceipt = await seedRawEvent(evReconcileId, {
      claim: {
        commandId: recIds.commandId,
        transactionId: recIds.transactionId,
        studentFingerprint: recFp,
        bindingRevision: 2,
        datasetId: DATASET_ID,
        leaseEpoch: EPOCH,
        claimedAt: Timestamp.now(),
      },
    });

    const reconcileOutcome = await consumerNoRecoveryCallback.processEvent(claimedWithReceipt);
    expect(omittedRecoveryCalls).toBe(0);
    expect(reconcileOutcome).toEqual({
      status: 'accepted',
      eventId: evReconcileId,
      commandId: recIds.commandId,
      transactionId: recIds.transactionId,
      wroteResult: true,
    });
    expect((await readAdminEvent(evReconcileId)).state).toBe('accepted');
  });

  it('Case 14: Spec v3 step 3 & step 5 per-bound-face boundaries (unloaded waits, absent own binding rejects BINDING_NOT_BOUND, 101 overflow fails closed REJECTED_OTHER, step 5 does not re-read count)', async () => {
    const { today } = await seedStandardEnvironment();
    const sDb = staffDb(STAFF_A);
    const opts = { currentUser: () => fakeGoogleUser(STAFF_A), pendingJournal: createCloudPendingJournal(sDb, directStorageWithTestLock) };
    const consumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
    });
    await consumer.sendHeartbeat();

    // 1. Unloaded student bindings (server faceBindings query fails) -> waits (deferred), no claim, no order, no reject
    let unloadedQueryIntercepted = false;
    firestoreHooks.getDocsFromServer.mockImplementation(async (...args) => {
      if (isFaceBindingsQuery(args[0])) {
        unloadedQueryIntercepted = true;
        throw Object.assign(new Error('synthetic faceBindings query unavailable'), { code: 'unavailable' });
      }
      return firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>));
    });
    const evUnloaded = await createDeviceEvent(nextEventId());
    const outUnloaded = await consumer.processEvent(evUnloaded);
    expect(unloadedQueryIntercepted).toBe(true);
    expect(outUnloaded).toEqual({
      status: 'deferred',
      eventId: evUnloaded.eventId,
      reason: 'PRECHECK_READ_FAILED',
      errorCode: 'OFFLINE',
    });
    const storedUnloaded = await readAdminEvent(evUnloaded.eventId);
    expect(storedUnloaded.state).toBe('pending');
    expect(storedUnloaded.claim).toBeNull();
    firestoreHooks.getDocsFromServer.mockImplementation((...args) => firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>)));

    // 2. Own binding unbound between readBinding and faceBindings query (sibling still bound) -> BINDING_NOT_BOUND
    await admin(db => setDoc(doc(db, `faceBindings/${ENROLLMENT_B}`), {
      schemaVersion: 1,
      enrollmentId: ENROLLMENT_B,
      deviceUid: DEVICE_A.uid,
      label: '合成共用臉乙',
      codeHint: '001-B',
      requestedAt: Timestamp.now(),
      faceRevision: 1,
      bindingRevision: 2,
      state: 'bound',
      decisionLeaseEpoch: EPOCH,
      studentId: STUDENT_ACTIVE_1,
      decidedAt: Timestamp.now(),
    }));
    let unboundRaceIntercepted = false;
    firestoreHooks.getDocsFromServer.mockImplementation(async (...args) => {
      if (isFaceBindingsQuery(args[0]) && !unboundRaceIntercepted) {
        unboundRaceIntercepted = true;
        await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
          state: 'pending',
          studentId: null,
          bindingRevision: 3,
          decidedAt: Timestamp.now(),
        }));
      }
      return firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>));
    });
    const evOwnAbsent = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    const outOwnAbsent = await consumer.processEvent(evOwnAbsent);
    expect(unboundRaceIntercepted).toBe(true);
    expect(outOwnAbsent).toEqual({
      status: 'rejected',
      eventId: evOwnAbsent.eventId,
      code: 'BINDING_NOT_BOUND',
      wroteResult: true,
    });
    expect((await readAdminEvent(evOwnAbsent.eventId)).claim).toBeNull();
    firestoreHooks.getDocsFromServer.mockImplementation((...args) => firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>)));

    // Restore ENROLLMENT_A as bound (bindingRevision 2) for step 5 race boundary test
    await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
      state: 'bound',
      studentId: STUDENT_ACTIVE_1,
      bindingRevision: 2,
      decidedAt: Timestamp.now(),
    }));

    // 3. Step 5 race boundary: count is NOT re-read after claim — if sibling is unbound after claim, own binding still dispatches
    const evFirst = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    expect((await consumer.processEvent(evFirst)).status).toBe('accepted');

    let faceBindingsQueriesForEvSecond = 0;
    firestoreHooks.getDocsFromServer.mockImplementation(async (...args) => {
      if (isFaceBindingsQuery(args[0])) {
        faceBindingsQueriesForEvSecond += 1;
      }
      return firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>));
    });
    const raceConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
      initialClockAnchor: consumer.getClockAnchor(),
      hooks: {
        afterClaimBeforeFinalCheck: async () => {
          await admin(db => updateDoc(doc(db, `faceBindings/${ENROLLMENT_A}`), {
            state: 'pending',
            studentId: null,
            bindingRevision: 3,
            decidedAt: Timestamp.now(),
          }));
        },
      },
    });
    const evSecond = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_B });
    const outSecond = await raceConsumer.processEvent(evSecond);
    expect(outSecond.status).toBe('accepted');
    expect(faceBindingsQueriesForEvSecond).toBe(1);
    firestoreHooks.getDocsFromServer.mockImplementation((...args) => firestoreHooks.realGetDocsFromServer(...(args as Parameters<ServerGetDocs>)));

    // 4. 101 bindings for same student (limit(101) overflow) -> fail closed REJECTED_OTHER (no claim, no order)
    await env.clearFirestore();
    await seedStandardEnvironment({ today });
    const now = Timestamp.now();
    await admin(async db => {
      // ENROLLMENT_A is already seeded as #1 bound to STUDENT_ACTIVE_1; add 100 more -> 101 total
      const writes: Promise<void>[] = [];
      for (let i = 2; i <= 101; i += 1) {
        const id = `f0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        writes.push(setDoc(doc(db, `faceBindings/${id}`), {
          schemaVersion: 1,
          enrollmentId: id,
          deviceUid: DEVICE_A.uid,
          label: `合成超限臉${i}`,
          codeHint: '',
          requestedAt: now,
          faceRevision: 1,
          bindingRevision: 2,
          state: 'bound',
          decisionLeaseEpoch: EPOCH,
          studentId: STUDENT_ACTIVE_1,
          decidedAt: now,
        }));
      }
      await Promise.all(writes);
    });

    const overflowConsumer = createActiveConsumer(sDb, {
      scope: { uid: STAFF_A.uid, leaseEpoch: EPOCH, datasetId: DATASET_ID },
      ...opts,
    });
    await overflowConsumer.sendHeartbeat();
    const evOverflow = await createDeviceEvent(nextEventId(), { enrollmentId: ENROLLMENT_A });
    const outOverflow = await overflowConsumer.processEvent(evOverflow);
    expect(outOverflow).toEqual({
      status: 'rejected',
      eventId: evOverflow.eventId,
      code: 'REJECTED_OTHER',
      wroteResult: true,
    });
    expect((await readAdminEvent(evOverflow.eventId)).claim).toBeNull();
  }, 60_000);
});

// Verify type alignment with CreateCloudOrderInput
export type _CheckCreateOrderType = CreateCloudOrderInput;
