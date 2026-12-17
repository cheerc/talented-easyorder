// @ts-expect-error Node-only path utility used by the Emulator test.
import { readFileSync } from 'node:fs';
// @ts-expect-error Node-only path utility used by the Emulator test.
import path from 'node:path';
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import type { User } from 'firebase/auth';
import {
  Timestamp,
  disableNetwork,
  doc,
  enableNetwork,
  getDoc,
  serverTimestamp,
  setDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createCloudDayVendorRepository,
} from '../cloudDayVendorRepository';
import { plainMessage } from './helpers/plainMessage';

declare const process: { env: Record<string, string | undefined>; cwd: () => string };

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? process.env.FIREBASE_FIRESTORE_EMULATOR_ADDRESS;
const required = process.env.EASYORDER_REQUIRE_CLOUD_DAY_VENDORS === 'true';
if (required && !emulatorHost) throw new Error('P07 day/vendor read Emulator gate requires FIRESTORE_EMULATOR_HOST; refusing to skip.');
const describeWithEmulator = emulatorHost ? describe : describe.skip;
const defaultRulesPath = path.resolve(process.cwd(), '../firestore.rules');
const rulesPath = path.resolve(process.env.EASYORDER_TEST_RULES_PATH ?? defaultRulesPath);

const operatorA = { uid: 'p07-read-operator-a', email: 'p07-read-a@example.test', displayName: 'Synthetic Read A', active: true };
const operatorB = { uid: 'p07-read-operator-b', email: 'p07-read-b@example.test', displayName: 'Synthetic Read B', active: true };
const syntheticTimestamp = Timestamp.fromDate(new Date('2026-10-13T00:00:00.000Z'));

let env: RulesTestEnvironment;
let selectionDate = '';
let targetDate = '';

function taipeiDate(value: Timestamp): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(value.toDate());
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function shiftDate(date: string, offset: number): string {
  const shifted = new Date(`${date}T00:00:00.000Z`);
  shifted.setUTCDate(shifted.getUTCDate() + offset);
  return shifted.toISOString().slice(0, 10);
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

function repository(operator: typeof operatorA, pageSize?: number) {
  return createCloudDayVendorRepository(authedDb(operator), {
    currentUser: () => fakeCurrentUser(operator),
    ...(pageSize === undefined ? {} : { pageSize }),
  });
}

function vendorDocument(id: string, index: number, options: { deleted?: boolean; status?: 'active' | 'inactive'; name?: string } = {}) {
  return {
    vendorId: id,
    name: options.name ?? `Synthetic Vendor ${index}`,
    phone: '',
    note: '',
    status: options.status ?? 'active',
    deleted: options.deleted ?? false,
    createdAt: syntheticTimestamp,
    revision: 1,
    lastCommandId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    updatedAt: syntheticTimestamp,
  };
}

function dayDocument(index: number, menu: Record<string, unknown> | null = null) {
  return {
    status: 'open',
    revision: 1,
    menu,
    openingCash: null,
    openedBy: null,
    openedAt: null,
    totals: {
      activeTransactionCount: 0, bentoCount: 0, otherMealCount: 0,
      mealTotal: 0, retainedReceipts: 0, cashierIncome: 0, cashierExpense: 0, accountRefunds: 0,
    },
    lastSettlementRevision: 0,
    lastCommandId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    updatedAt: syntheticTimestamp,
  };
}

function menuDocument(dayId: string, options: {
  vendorId: string; vendorNameSnapshot: string; itemName?: string; price?: number;
}) {
  return {
    businessDate: dayId,
    itemName: options.itemName ?? `Menu ${dayId}`,
    price: options.price ?? 100,
    vendorId: options.vendorId,
    vendorNameSnapshot: options.vendorNameSnapshot,
    updatedAt: syntheticTimestamp,
    revision: 1,
    inheritedFromDate: null,
  };
}

async function seedHolder(options: { leaseUpdatedAt?: Timestamp } = {}) {
  const leaseUpdatedAt = options.leaseUpdatedAt ?? Timestamp.now();
  selectionDate = taipeiDate(leaseUpdatedAt);
  targetDate = shiftDate(selectionDate, 1);
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, `operators/${operatorA.uid}`), {
      ...operatorA, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, `operators/${operatorB.uid}`), {
      ...operatorB, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'system/accessLease'), {
      holderUid: operatorA.uid, epoch: 1, updatedAt: leaseUpdatedAt,
    });
    await setDoc(doc(db, 'system/dataHead'), {
      schemaVersion: 1,
      datasetId: 'p07-synthetic-day-vendor-dataset',
      seq: 0,
      lastCommandId: null,
      maintenance: false,
      goLiveDate: shiftDate(selectionDate, -30),
      updatedAt: serverTimestamp(),
    });
  });
}

async function seedVendors(count: number, options: { tombstones?: boolean } = {}) {
  await withAdmin(async db => {
    for (let offset = 0; offset < count; offset += 450) {
      const batch = writeBatch(db);
      const end = Math.min(offset + 450, count);
      for (let index = offset; index < end; index += 1) {
        const id = `synthetic-vendor-${index.toString().padStart(4, '0')}`;
        batch.set(doc(db, `vendors/${id}`), vendorDocument(id, index + 1, {
          deleted: options.tombstones === true || index % 2 === 1,
        }));
      }
      await batch.commit();
    }
  });
}

describeWithEmulator('P07 server-only day/vendor repository reads and production Rules', () => {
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

  it('loads an authorized empty snapshot from the server and defaults its day from the server lease date', async () => {
    const result = await repository(operatorA).loadSnapshot();
    expect(result).toEqual({
      dayId: selectionDate,
      selectionDate,
      day: null,
      vendors: [],
      seq: 0,
      datasetId: 'p07-synthetic-day-vendor-dataset',
      goLiveDate: shiftDate(selectionDate, -30),
    });
  });

  it('loads an explicit target day and hides tombstones after decoding all physical vendors', async () => {
    await withAdmin(async db => {
      await setDoc(doc(db, `days/${targetDate}`), dayDocument(1));
      await setDoc(doc(db, 'vendors/visible-vendor'), vendorDocument('visible-vendor', 1));
      await setDoc(doc(db, 'vendors/tombstone-vendor'), vendorDocument('tombstone-vendor', 2, { deleted: true }));
    });
    const result = await repository(operatorA).loadSnapshot(targetDate);
    expect(result.dayId).toBe(targetDate);
    expect(result.day).toMatchObject({ dayId: targetDate, status: 'open', openingCash: null });
    expect(result.vendors.map(item => item.vendorId)).toEqual(['visible-vendor']);
  });

  it('P1: removeVendor deletes a vendor in use without a reason, the snapshot stops listing it, and the same commandId is confirmed read-only', async () => {
    const subject = repository(operatorA);
    const created = await subject.saveVendor({
      commandId: '0f000000-0000-4000-8000-000000000001', leaseEpoch: 1, vendorId: 'p1-direct-delete',
      expectedRevision: 0, name: 'Synthetic Direct Delete', phone: '', note: '', status: 'active', menuItems: [],
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    expect((await subject.loadSnapshot()).vendors.map(item => item.vendorId)).toEqual(['p1-direct-delete']);
    const input = { commandId: '0f000000-0000-4000-8000-000000000002', leaseEpoch: 1, vendorId: 'p1-direct-delete', expectedRevision: 1 };
    const removed = await subject.removeVendor(input);
    expect(removed.ok, JSON.stringify(removed)).toBe(true);
    const snapshot = await subject.loadSnapshot();
    expect(snapshot.vendors).toEqual([]);
    const tomb = await withAdmin(async db => (await getDoc(doc(db, 'vendors/p1-direct-delete'))).data());
    expect(tomb).toMatchObject({ deleted: true, status: 'active', revision: 2, name: 'Synthetic Direct Delete' });
    const check = await subject.confirmPendingIntent({ kind: 'remove-vendor', input }, snapshot.datasetId, operatorA.uid);
    expect(check).toMatchObject({ status: 'matched', receipt: { commandId: input.commandId, kind: 'RemoveVendor' } });
  });

  it('P2: saveVendor stores a bento list, the snapshot reads it back, and an older 10-field vendor reads as []', async () => {
    await withAdmin(async db => {
      await setDoc(doc(db, 'vendors/p2-legacy-vendor'), vendorDocument('p2-legacy-vendor', 7));
    });
    const subject = repository(operatorA);
    const menuItems = [{ name: 'Synthetic Chicken Bento', price: 90 }, { name: 'Synthetic Pork Bento', price: 85 }];
    const created = await subject.saveVendor({
      commandId: '0f000000-0000-4000-8000-000000000021', leaseEpoch: 1, vendorId: 'p2-bento-vendor',
      expectedRevision: 0, name: 'Synthetic Bento Vendor', phone: '', note: '', status: 'active', menuItems,
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const snapshot = await subject.loadSnapshot();
    expect(snapshot.vendors.map(item => [item.vendorId, item.menuItems])).toEqual([
      ['p2-bento-vendor', menuItems],
      ['p2-legacy-vendor', []],
    ]);
    const stored = await withAdmin(async db => (await getDoc(doc(db, 'vendors/p2-bento-vendor'))).data());
    expect(stored?.menuItems).toEqual(menuItems);
    expect(Object.keys(stored ?? {})).toHaveLength(11);
  });

  it('fails closed when a physical tombstone is missing its deleted field', async () => {
    await withAdmin(async db => {
      const malformed = vendorDocument('malformed-vendor', 1, { deleted: true }) as Record<string, unknown>;
      delete malformed.deleted;
      await setDoc(doc(db, 'vendors/malformed-vendor'), malformed);
    });
    await expect(repository(operatorA).loadSnapshot()).rejects.toMatchObject({
      name: 'CloudDayVendorRepositoryError', code: 'UNSUPPORTED_SCHEMA', message: plainMessage(),
    });
  });

  it('returns all 500 physical vendor rows across pages and filters tombstones only after complete decoding', async () => {
    await seedVendors(500);
    const result = await repository(operatorA).loadSnapshot();
    expect(result.vendors).toHaveLength(250);
    expect(result.vendors[0]?.vendorId).toBe('synthetic-vendor-0000');
    expect(result.vendors[249]?.vendorId).toBe('synthetic-vendor-0498');
  });

  it('probes past 500 physical vendor records and rejects 501 tombstones as incomplete', async () => {
    await seedVendors(501, { tombstones: true });
    await expect(repository(operatorA).loadSnapshot()).rejects.toMatchObject({
      name: 'CloudDayVendorRepositoryError', code: 'INCOMPLETE_SNAPSHOT',
    });
  });

  describe('#686 last-week menu read under production Rules', () => {
    const week = {
      target: '2026-11-12',
      mon: '2026-11-02', tue: '2026-11-03', wed: '2026-11-04', thu: '2026-11-05',
    };
    const vendorRows = () => [
      { vendorId: 'week-vendor', name: 'Week Vendor', status: 'active', deleted: false },
      { vendorId: 'off-vendor', name: 'Off Vendor', status: 'inactive', deleted: false },
    ] as Parameters<ReturnType<typeof repository>['readLastWeekMenus']>[1];

    async function seedWeek() {
      await withAdmin(async db => {
        await setDoc(doc(db, 'vendors/week-vendor'), vendorDocument('week-vendor', 1, { name: 'Week Vendor' }));
        await setDoc(doc(db, 'vendors/off-vendor'), vendorDocument('off-vendor', 2, { name: 'Off Vendor', status: 'inactive' }));
        const menu = (dayId: string, vendorId: string, vendorNameSnapshot: string) => menuDocument(dayId, {
          vendorId, vendorNameSnapshot, itemName: 'Same Bento', price: 90,
        });
        await setDoc(doc(db, `days/${week.mon}`), dayDocument(1, menu(week.mon, 'week-vendor', 'Week Vendor')));
        await setDoc(doc(db, `days/${week.tue}`), dayDocument(2, menu(week.tue, 'week-vendor', 'Week Vendor')));
        await setDoc(doc(db, `days/${week.wed}`), dayDocument(3, menu(week.wed, 'off-vendor', 'Off Vendor')));
        await setDoc(doc(db, `days/${week.thu}`), dayDocument(4, null));
        // Outside the previous calendar week: a week earlier and the target's own week.
        await setDoc(doc(db, 'days/2026-10-29'), dayDocument(5, menu('2026-10-29', 'week-vendor', 'Week Vendor')));
        await setDoc(doc(db, 'days/2026-11-10'), dayDocument(6, menu('2026-11-10', 'week-vendor', 'Week Vendor')));
      });
    }

    it('lets the current holder read the previous Monday-to-Friday range with limit 5 and lists each day separately', async () => {
      await seedWeek();
      const items = await repository(operatorA).readLastWeekMenus(week.target, vendorRows());
      expect(items).toEqual([
        { dayId: week.mon, itemName: 'Same Bento', price: 90, vendorId: 'week-vendor', vendorName: 'Week Vendor' },
        { dayId: week.tue, itemName: 'Same Bento', price: 90, vendorId: 'week-vendor', vendorName: 'Week Vendor' },
      ]);
    });

    it('returns an empty list for a week with no menu', async () => {
      await withAdmin(db => setDoc(doc(db, 'days/2026-10-29'), dayDocument(1, null)));
      expect(await repository(operatorA).readLastWeekMenus(week.target, vendorRows())).toEqual([]);
    });

    it('is refused by Rules for an approved operator who does not hold the lease', async () => {
      await seedWeek();
      await expect(repository(operatorB).readLastWeekMenus(week.target, vendorRows())).rejects.toMatchObject({
        name: 'CloudDayVendorRepositoryError',
      });
    });

    it('does not make the day snapshot read any earlier day documents', async () => {
      await seedWeek();
      await withAdmin(db => setDoc(doc(db, `days/${targetDate}`), dayDocument(9)));
      const result = await repository(operatorA).loadSnapshot(targetDate);
      expect(result).not.toHaveProperty('latestEarlierMenu');
      expect(result.day?.dayId).toBe(targetDate);
    });
  });

  it('uses server reads and distinguishes an offline state from a successful empty result', async () => {
    const db = authedDb(operatorA);
    await disableNetwork(db);
    try {
      await expect(createCloudDayVendorRepository(db, { currentUser: () => fakeCurrentUser(operatorA) }).loadSnapshot())
        .rejects.toMatchObject({ name: 'CloudDayVendorRepositoryError', code: 'OFFLINE' });
    } finally {
      await enableNetwork(db);
    }
  });

  it('rejects a nonholder repository read and denies raw vendor/day reads under production Rules', async () => {
    await withAdmin(async db => {
      await setDoc(doc(db, 'vendors/private-vendor'), vendorDocument('private-vendor', 1));
      await setDoc(doc(db, `days/${selectionDate}`), dayDocument(2));
    });
    await expect(repository(operatorB).loadSnapshot()).rejects.toMatchObject({
      name: 'CloudDayVendorRepositoryError', code: 'LEASE_LOST',
    });
    const db = authedDb(operatorB);
    await assertFails(getDoc(doc(db, 'vendors/private-vendor')));
    await assertFails(getDoc(doc(db, `days/${selectionDate}`)));
  });
});
