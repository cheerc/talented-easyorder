// @ts-expect-error Node-only path utility used by the emulator test.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path utility used by the emulator test.
import path from 'node:path';
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import type { User } from 'firebase/auth';
import {
  Timestamp,
  deleteDoc,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCloudOrderRepository } from '../cloudOrderRepository';
import { createCloudStudentRepository, listCloudStudents } from '../cloudStudentRepository';
import { plainMessage } from './helpers/plainMessage';

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_CLOUD_STUDENTS === 'true';
if (required && !emulatorHost) throw new Error('P06 student-list Emulator gate requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
const describeWithEmulator = emulatorHost ? describe : describe.skip;
const defaultRulesPath = path.resolve(process.cwd(), process.cwd().endsWith('frontend') ? '../firestore.rules' : 'firestore.rules');
const rulesPath = path.resolve(process.env.EASYORDER_TEST_RULES_PATH ?? defaultRulesPath);
const today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

const operatorA = { uid: 'p06-list-operator-a', email: 'p06-list-a@example.test', displayName: 'Synthetic List A', active: true };
const operatorB = { uid: 'p06-list-operator-b', email: 'p06-list-b@example.test', displayName: 'Synthetic List B', active: true };
const syntheticTimestamp = Timestamp.fromDate(new Date('2026-10-13T00:00:00.000Z'));

function shiftDate(date: string, offset: number): string {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + offset);
  return shifted.toISOString().slice(0, 10);
}

let env: RulesTestEnvironment;

function makeUuid(index: number): string {
  return `10000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

async function withAdmin<T>(callback: (db: Firestore) => Promise<T>): Promise<T> {
  let result!: T;
  await env.withSecurityRulesDisabled(async context => {
    result = await callback(context.firestore() as unknown as Firestore);
  });
  return result;
}

function fakeCurrentUser(operator: typeof operatorA, overrides: Partial<User> = {}) {
  return {
    uid: operator.uid,
    email: operator.email,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
    ...overrides,
  } as unknown as User;
}

function authedDb(operator: typeof operatorA): Firestore {
  return env.authenticatedContext(operator.uid, {
    email: operator.email,
    email_verified: true,
    firebase: { sign_in_provider: 'google.com' },
  }).firestore() as unknown as Firestore;
}

function studentDocument(id: string, index: number) {
  const commandId = `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
  const studentCode = index < 1000 ? index.toString().padStart(3, '0') : index.toString();
  return {
    studentId: id,
    studentCode,
    displayName: `Synthetic Student ${index}`,
    aliases: [],
    status: 'active',
    openingBalance: { amount: 0, asOfDate: today, note: '', createdAt: syntheticTimestamp },
    currentBalance: 0,
    createdAt: syntheticTimestamp,
    revision: 1,
    lastCommandId: commandId,
    updatedAt: syntheticTimestamp,
  };
}

async function seedHolder() {
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, `operators/${operatorA.uid}`), {
      ...operatorA, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, `operators/${operatorB.uid}`), {
      ...operatorB, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'system/accessLease'), {
      holderUid: operatorA.uid, epoch: 1, updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'system/dataHead'), {
      schemaVersion: 1,
      datasetId: 'p06-synthetic-list-dataset',
      seq: 0,
      lastCommandId: null,
      maintenance: false,
      goLiveDate: today,
      updatedAt: serverTimestamp(),
    });
  });
}

async function seedStudents(count: number): Promise<void> {
  await withAdmin(async db => {
    for (let offset = 0; offset < count; offset += 450) {
      const batch = writeBatch(db);
      const end = Math.min(offset + 450, count);
      for (let index = offset; index < end; index += 1) {
        const id = makeUuid(index);
        batch.set(doc(db, `students/${id}`), studentDocument(id, index + 1));
      }
      await batch.commit();
    }
  });
}

describeWithEmulator('P06 server-only student-list repository and production Rules', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: 'demo-easyorder',
      firestore: {
        rules: readFileSync(rulesPath, 'utf8'),
        host: emulatorHost!.split(':')[0],
        port: Number(emulatorHost!.split(':')[1] || '8080'),
      },
    });
  });

  beforeEach(async () => {
    await env.clearFirestore();
    await seedHolder();
  });

  afterAll(async () => {
    await env?.cleanup();
  });

  it('returns an authorized, confirmed empty dataset with current metadata', async () => {
    const result = await listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
    expect(result).toEqual({
      students: [],
      seq: 0,
      datasetId: 'p06-synthetic-list-dataset',
      goLiveDate: today,
    });
  });

  it('loads all 500 records across server pages and preserves sorted string IDs and codes', async () => {
    await seedStudents(500);
    const result = await listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
    expect(result.students).toHaveLength(500);
    expect(result.students[0]?.studentId).toBe(makeUuid(0));
    expect(result.students[499]?.studentId).toBe(makeUuid(499));
    expect(result.students[0]?.studentCode).toBe('001');
    expect(result.students[499]?.studentCode).toBe('500');
    expect(result.students[0]?.createdAt).toBe('2026-10-13T00:00:00.000Z');
  });

  it('rejects 501 records instead of publishing an incomplete first-page list', async () => {
    await seedStudents(501);
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ name: 'CloudStudentRepositoryError', code: 'INCOMPLETE_SNAPSHOT' });
  });

  it('rejects a malformed student in any page without returning a partial list', async () => {
    await seedStudents(201);
    await withAdmin(async db => setDoc(doc(db, `students/${makeUuid(200)}`), {
      ...studentDocument(makeUuid(200), 201), currentBalance: 1.25,
    }));
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ name: 'CloudStudentRepositoryError', code: 'UNSUPPORTED_SCHEMA', message: plainMessage() });
  });

  it.each([
    ['mismatched studentId', makeUuid(1), studentDocument(makeUuid(2), 1)],
    ['invalid studentId format', 'not-a-uuid', studentDocument('not-a-uuid', 1)],
    ['invalid studentCode format', makeUuid(1), { ...studentDocument(makeUuid(1), 1), studentCode: '000' }],
    ['empty aliases', makeUuid(1), { ...studentDocument(makeUuid(1), 1), aliases: [''] }],
    ['malformed server timestamp', makeUuid(1), { ...studentDocument(makeUuid(1), 1), updatedAt: null }],
  ])('fails closed on %s', async (_label, id, data) => {
    await withAdmin(async db => setDoc(doc(db, `students/${id}`), data));
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ name: 'CloudStudentRepositoryError', code: 'UNSUPPORTED_SCHEMA', message: plainMessage() });
  });

  it('distinguishes missing, malformed, and maintenance dataHead states', async () => {
    await withAdmin(db => deleteDoc(doc(db, 'system/dataHead')));
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA', message: plainMessage() });

    await seedHolder();
    await withAdmin(db => updateDoc(doc(db, 'system/dataHead'), { schemaVersion: 2 }));
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA', message: plainMessage() });

    await seedHolder();
    await withAdmin(db => updateDoc(doc(db, 'system/dataHead'), { maintenance: true }));
    await expect(listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
      .rejects.toMatchObject({ code: 'MAINTENANCE' });
  });

  it('rejects a nonholder, an unverified user, and an offline server read with distinct errors', async () => {
    await expect(listCloudStudents(authedDb(operatorB), { currentUser: () => fakeCurrentUser(operatorB) }))
      .rejects.toMatchObject({ code: 'LEASE_LOST' });
    await expect(listCloudStudents(authedDb(operatorA), {
      currentUser: () => fakeCurrentUser(operatorA, { emailVerified: false }),
    })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const db = authedDb(operatorA);
    await disableNetwork(db);
    try {
      await expect(listCloudStudents(db, { currentUser: () => fakeCurrentUser(operatorA) }))
        .rejects.toMatchObject({ name: 'CloudStudentRepositoryError', code: 'OFFLINE' });
    } finally {
      await enableNetwork(db);
    }
  });

  it('denies raw nonholder reads at the production Rules boundary', async () => {
    await seedStudents(1);
    const db = authedDb(operatorB);
    await assertFails(getDoc(doc(db, `students/${makeUuid(0)}`)));
  });

  describe('P06/P3 a new account starts at 0 on the go-live date (opening fields removed from the page)', () => {
    const goLive = shiftDate(today, -10);
    const backfilled = shiftDate(today, -3);
    const newcomerId = makeUuid(0x9301);
    const seedCommandId = '00000000-0000-4000-8000-000000009300';
    const commandOf = (index: number) => `00000000-0000-4000-8000-${(0x9310 + index).toString(16).padStart(12, '0')}`;

    async function seedBackfilledDay() {
      await withAdmin(async db => {
        await updateDoc(doc(db, 'system/dataHead'), { goLiveDate: goLive });
        await setDoc(doc(db, `days/${backfilled}`), {
          status: 'open', revision: 3, menu: null, openingCash: 800, openedBy: operatorA.uid, openedAt: serverTimestamp(),
          totals: {
            activeTransactionCount: 0, bentoCount: 0, otherMealCount: 0, mealTotal: 0,
            retainedReceipts: 0, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
          },
          lastSettlementRevision: 0, lastCommandId: seedCommandId, updatedAt: serverTimestamp(),
        });
        await setDoc(doc(db, `backfillDays/${backfilled}`), {
          dayId: backfilled, reason: 'Synthetic offline day', startedBy: operatorA.uid, startedAt: serverTimestamp(), commandId: seedCommandId,
        });
      });
    }

    it('P06/P3.1: creates an opening of 0 dated the go-live date, then a backfilled other meal after go-live records the debt and leaves cash untouched', async () => {
      await seedBackfilledDay();
      const students = createCloudStudentRepository(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
      const created = await students.createStudent({
        commandId: commandOf(1), leaseEpoch: 1, studentId: newcomerId, studentCode: '043', displayName: 'Synthetic Newcomer',
        aliases: [], openingBalance: { amount: 0, asOfDate: goLive, note: '' },
      });
      expect(created).toMatchObject({ ok: true, receipt: { kind: 'CreateStudent' } });
      const newcomer = (await listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) }))
        .students.find(student => student.studentId === newcomerId)!;
      expect(newcomer).toMatchObject({
        status: 'active', currentBalance: 0, openingBalance: { amount: 0, asOfDate: goLive, note: '' },
      });

      // The opening date (go-live) is before the backfilled day, so it does not block recording on it.
      const orders = createCloudOrderRepository(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
      const snapshot = await orders.loadSnapshot({ dayId: backfilled });
      const target = snapshot.students.find(student => student.studentId === newcomerId)!;
      const ordered = await orders.createOrder({
        commandId: commandOf(2), transactionId: commandOf(3), leaseEpoch: 1, studentId: newcomerId, dayId: backfilled,
        expectedStudentRevision: target.revision, expectedDayRevision: snapshot.day!.revision,
        mealKind: 'other', mealPrice: 60, paidAmount: 0, menuRevision: null, otherItemName: 'Synthetic Snack', note: '',
      });
      expect(ordered).toMatchObject({ ok: true, receipt: { kind: 'CreateOrder' } });

      const [student, day] = await withAdmin(async db => Promise.all([
        getDoc(doc(db, `students/${newcomerId}`)), getDoc(doc(db, `days/${backfilled}`)),
      ]));
      expect(student.data()).toMatchObject({ currentBalance: -60, openingBalance: { amount: 0, asOfDate: goLive } });
      expect(day.data()?.totals).toMatchObject({
        otherMealCount: 1, mealTotal: 60, retainedReceipts: 0, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
      });
      expect(day.data()?.openingCash).toBe(800);
    });
  });

  describe('P06/P1 deleteStudent through the student repository', () => {
    const goneId = makeUuid(0x9001);
    const freshId = makeUuid(0x9002);
    const commandOf = (index: number) => `00000000-0000-4000-8000-${(0x9100 + index).toString(16).padStart(12, '0')}`;
    const repository = () => createCloudStudentRepository(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
    const createZero = async (studentId: string, commandId: string, displayName: string) => {
      const created = await repository().createStudent({ commandId, leaseEpoch: 1, studentId, studentCode: '042', displayName,
        aliases: [], openingBalance: { amount: 0, asOfDate: today, note: '' } });
      expect(created, displayName).toMatchObject({ ok: true });
    };

    it('P06/P1.1: deletes a zero-balance student, replays the same command id, frees the code for a new account, and still lists the tombstone', async () => {
      await createZero(goneId, commandOf(1), 'Synthetic Gone');
      const before = (await withAdmin(async db => (await getDoc(doc(db, `students/${goneId}`))).data()))!;
      const input = { commandId: commandOf(2), leaseEpoch: 1, studentId: goneId, expectedRevision: before.revision as number, reason: 'Synthetic left school' };
      const deleted = await repository().deleteStudent(input);
      expect(deleted).toMatchObject({ ok: true, receipt: { commandId: commandOf(2), kind: 'DeleteStudent', seq: 2 } });
      const replayed = await repository().deleteStudent(input);
      expect(replayed).toMatchObject({ ok: true, receipt: { commandId: commandOf(2), kind: 'DeleteStudent', seq: 2 } });

      const [gone, index, head] = await withAdmin(async db => Promise.all([
        getDoc(doc(db, `students/${goneId}`)), getDoc(doc(db, 'studentCodes/042')), getDoc(doc(db, 'system/dataHead')),
      ]));
      expect(gone.data()).toMatchObject({ status: 'deleted', studentCode: '042', displayName: 'Synthetic Gone', currentBalance: 0,
        revision: (before.revision as number) + 1, lastCommandId: commandOf(2) });
      expect(index.exists()).toBe(false);
      expect(head.data()).toMatchObject({ seq: 2, lastCommandId: commandOf(2) });

      // The code is free again: a new account takes it with the ordinary CreateStudent.
      await createZero(freshId, commandOf(3), 'Synthetic Fresh');
      const newIndex = await withAdmin(async db => getDoc(doc(db, 'studentCodes/042')));
      expect(newIndex.data()?.studentId).toBe(freshId);

      const list = await listCloudStudents(authedDb(operatorA), { currentUser: () => fakeCurrentUser(operatorA) });
      expect(list.seq).toBe(3);
      expect(list.students.map(student => [student.studentId, student.studentCode, student.status]).sort()).toEqual([
        [goneId, '042', 'deleted'], [freshId, '042', 'active'],
      ].sort());
    });

    it('P06/P1.2: refuses a nonzero balance, an account already deleted, and a blank reason before anything is written', async () => {
      await createZero(goneId, commandOf(11), 'Synthetic Balance');
      await withAdmin(async db => updateDoc(doc(db, `students/${goneId}`), { currentBalance: 30 }));
      const revision = 1;
      expect(await repository().deleteStudent({ commandId: commandOf(12), leaseEpoch: 1, studentId: goneId, expectedRevision: revision, reason: 'Synthetic' }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      await withAdmin(async db => updateDoc(doc(db, `students/${goneId}`), { currentBalance: -30 }));
      expect(await repository().deleteStudent({ commandId: commandOf(13), leaseEpoch: 1, studentId: goneId, expectedRevision: revision, reason: 'Synthetic' }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      await withAdmin(async db => updateDoc(doc(db, `students/${goneId}`), { currentBalance: 0 }));
      await expect(Promise.resolve().then(() => repository().deleteStudent({ commandId: commandOf(14), leaseEpoch: 1, studentId: goneId, expectedRevision: revision, reason: '' })))
        .rejects.toThrow();
      expect(await repository().deleteStudent({ commandId: commandOf(15), leaseEpoch: 1, studentId: goneId, expectedRevision: revision, reason: 'Synthetic' }))
        .toMatchObject({ ok: true });
      expect(await repository().deleteStudent({ commandId: commandOf(16), leaseEpoch: 1, studentId: goneId, expectedRevision: revision + 1, reason: 'Synthetic again' }))
        .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      const head = await withAdmin(async db => getDoc(doc(db, 'system/dataHead')));
      expect(head.data()).toMatchObject({ seq: 2, lastCommandId: commandOf(15) });
    });
  });
});
